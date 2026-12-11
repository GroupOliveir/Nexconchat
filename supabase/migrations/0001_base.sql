-- NextChat — esquema base (banco PRÓPRIO do NextChat, nunca o do Consignado ou do Sign).
-- Aplicar manualmente no SQL Editor do projeto do NextChat. Roda uma vez, em transação.
BEGIN;

DO $chk$
BEGIN
  IF to_regclass('public.clientes_consignado') IS NOT NULL OR to_regclass('public.sign_documents') IS NOT NULL THEN
    RAISE EXCEPTION 'Este NÃO é o projeto do NextChat. Não aplicar.';
  END IF;
END
$chk$;

-- Organização = cliente da Nexcon. O id é o mesmo do escritório na conta central.
CREATE TABLE public.organizations (
  id                  uuid PRIMARY KEY,
  name                text NOT NULL CHECK (length(trim(name)) > 0),
  active              boolean NOT NULL DEFAULT true,
  integration_enabled boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Membro da organização. O id é o do usuário na conta central; auth_user_id é o login
-- deste banco, preenchido quando a pessoa entra pela primeira vez.
CREATE TABLE public.members (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  auth_user_id    uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  name            text NOT NULL,
  role            text NOT NULL CHECK (role IN ('ADMIN','SUPERVISOR','AGENT')),
  status          text NOT NULL DEFAULT 'ATIVO' CHECK (status IN ('ATIVO','INATIVO')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  UNIQUE (organization_id, auth_user_id)
);

CREATE TABLE public.contacts (
  organization_id uuid NOT NULL REFERENCES public.organizations(id),
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 255),
  phone           text CHECK (phone IS NULL OR phone ~ '^[0-9]{10,15}$'),
  source_product  text,
  external_ref    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id)
);
CREATE UNIQUE INDEX uq_contacts_phone ON public.contacts (organization_id, phone) WHERE phone IS NOT NULL;

CREATE TABLE public.conversations (
  organization_id   uuid NOT NULL REFERENCES public.organizations(id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  type              text NOT NULL CHECK (type IN ('TEAM_CHANNEL','DIRECT','CLIENT','OPERATION')),
  title             text NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 255),
  channel_code      text,
  contact_id        uuid,
  -- Referência opaca a um registro de outro produto (sem chave estrangeira).
  external_ref_type text CHECK (external_ref_type IN ('CLIENT','LEAD','PROPOSAL','OPERATION')),
  external_ref_id   text,
  created_by        uuid,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_message_at   timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, contact_id) REFERENCES public.contacts (organization_id, id),
  FOREIGN KEY (organization_id, created_by) REFERENCES public.members (organization_id, id),
  CHECK ((external_ref_type IS NULL) = (external_ref_id IS NULL))
);
CREATE UNIQUE INDEX uq_conversations_channel ON public.conversations (organization_id, channel_code) WHERE channel_code IS NOT NULL;
CREATE INDEX idx_conversations_recent ON public.conversations (organization_id, last_message_at DESC);
CREATE INDEX idx_conversations_ref ON public.conversations (organization_id, external_ref_type, external_ref_id) WHERE external_ref_id IS NOT NULL;

CREATE TABLE public.participants (
  organization_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  member_id       uuid NOT NULL,
  role            text NOT NULL DEFAULT 'MEMBER' CHECK (role IN ('MEMBER','ADMIN')),
  last_read_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, conversation_id, member_id),
  FOREIGN KEY (organization_id, conversation_id) REFERENCES public.conversations (organization_id, id),
  FOREIGN KEY (organization_id, member_id) REFERENCES public.members (organization_id, id)
);

CREATE TABLE public.messages (
  organization_id uuid NOT NULL,
  id              uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  sender_id       uuid NOT NULL,
  sender_name     text NOT NULL,
  content         text NOT NULL CHECK (length(trim(content)) > 0 AND length(content) <= 5000),
  type            text NOT NULL DEFAULT 'TEXT' CHECK (type IN ('TEXT','SYSTEM','ATTACHMENT')),
  status          text NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENDING','SENT','DELIVERED','READ')),
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, id),
  FOREIGN KEY (organization_id, conversation_id) REFERENCES public.conversations (organization_id, id),
  FOREIGN KEY (organization_id, sender_id) REFERENCES public.members (organization_id, id)
);
CREATE INDEX idx_messages_conversation ON public.messages (organization_id, conversation_id, created_at);

-- ── Acesso ──────────────────────────────────────────────────────────────────
-- Membro ativo, de organização ativa, ligado ao usuário logado.
CREATE FUNCTION public.my_member_id(p_org uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT m.id FROM public.members m JOIN public.organizations o ON o.id = m.organization_id
  WHERE m.organization_id = p_org AND m.auth_user_id = auth.uid() AND m.status = 'ATIVO' AND o.active
$$;

CREATE FUNCTION public.is_supervisor(p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.members m
    WHERE m.organization_id = p_org AND m.id = public.my_member_id(p_org) AND m.role IN ('ADMIN','SUPERVISOR'))
$$;

-- Canais da equipe: todos. Atendimentos (CLIENT/OPERATION): supervisão, criador ou participante.
-- Conversas diretas: só criador e participantes.
CREATE FUNCTION public.can_access_conversation(p_org uuid, p_conv uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.conversations c
    WHERE c.organization_id = p_org AND c.id = p_conv
      AND public.my_member_id(p_org) IS NOT NULL
      AND (
        c.type = 'TEAM_CHANNEL'
        OR c.created_by = public.my_member_id(p_org)
        OR (c.type IN ('CLIENT','OPERATION') AND public.is_supervisor(p_org))
        OR EXISTS (SELECT 1 FROM public.participants p
                   WHERE p.organization_id = p_org AND p.conversation_id = c.id
                     AND p.member_id = public.my_member_id(p_org))
      ))
$$;

CREATE FUNCTION public.trg_messages_touch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.conversations SET last_message_at = greatest(last_message_at, NEW.created_at)
  WHERE organization_id = NEW.organization_id AND id = NEW.conversation_id;
  RETURN NEW;
END
$$;
CREATE TRIGGER messages_touch AFTER INSERT ON public.messages
  FOR EACH ROW EXECUTE FUNCTION public.trg_messages_touch();

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.members       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.contacts      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.participants  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages      ENABLE ROW LEVEL SECURITY;

-- Nada para anônimo. Organizações e membros só são gravados pelo servidor (service_role).
-- Ninguém apaga histórico pela API.
REVOKE ALL ON public.organizations, public.members, public.contacts, public.conversations,
  public.participants, public.messages FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.organizations, public.members TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.contacts TO authenticated;
GRANT SELECT, INSERT ON public.conversations, public.participants, public.messages TO authenticated;
GRANT UPDATE (last_read_at) ON public.participants TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.organizations, public.members, public.contacts,
  public.conversations, public.participants, public.messages TO service_role;

REVOKE EXECUTE ON FUNCTION public.my_member_id(uuid), public.is_supervisor(uuid),
  public.can_access_conversation(uuid, uuid), public.trg_messages_touch() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_member_id(uuid), public.is_supervisor(uuid),
  public.can_access_conversation(uuid, uuid) TO authenticated, service_role;

CREATE POLICY organizations_read ON public.organizations FOR SELECT TO authenticated
  USING (public.my_member_id(id) IS NOT NULL);
CREATE POLICY members_read ON public.members FOR SELECT TO authenticated
  USING (public.my_member_id(organization_id) IS NOT NULL);

CREATE POLICY contacts_read ON public.contacts FOR SELECT TO authenticated
  USING (public.my_member_id(organization_id) IS NOT NULL);
CREATE POLICY contacts_insert ON public.contacts FOR INSERT TO authenticated
  WITH CHECK (public.my_member_id(organization_id) IS NOT NULL);
CREATE POLICY contacts_update ON public.contacts FOR UPDATE TO authenticated
  USING (public.my_member_id(organization_id) IS NOT NULL)
  WITH CHECK (public.my_member_id(organization_id) IS NOT NULL);

-- A condição de criador é repetida aqui para o INSERT ... RETURNING enxergar a linha nova.
CREATE POLICY conversations_read ON public.conversations FOR SELECT TO authenticated
  USING (created_by = public.my_member_id(organization_id)
         OR public.can_access_conversation(organization_id, id));
CREATE POLICY conversations_insert ON public.conversations FOR INSERT TO authenticated
  WITH CHECK (created_by = public.my_member_id(organization_id));

CREATE POLICY participants_read ON public.participants FOR SELECT TO authenticated
  USING (public.can_access_conversation(organization_id, conversation_id));
CREATE POLICY participants_insert ON public.participants FOR INSERT TO authenticated
  WITH CHECK (public.can_access_conversation(organization_id, conversation_id));
CREATE POLICY participants_mark_read ON public.participants FOR UPDATE TO authenticated
  USING (member_id = public.my_member_id(organization_id))
  WITH CHECK (member_id = public.my_member_id(organization_id));

CREATE POLICY messages_read ON public.messages FOR SELECT TO authenticated
  USING (public.can_access_conversation(organization_id, conversation_id));
CREATE POLICY messages_send ON public.messages FOR INSERT TO authenticated
  WITH CHECK (sender_id = public.my_member_id(organization_id)
              AND public.can_access_conversation(organization_id, conversation_id));

DO $rt$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.conversations, public.participants, public.messages;
  END IF;
END
$rt$;

COMMIT;
