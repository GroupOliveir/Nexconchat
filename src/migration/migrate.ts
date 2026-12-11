/**
 * Cópia dos dados do chat do Consignado para o banco do NextChat.
 * - Só LÊ a origem.
 * - Pode rodar várias vezes: linhas que já existem no destino são ignoradas
 *   (não duplica e não sobrescreve).
 * - Em dry-run não grava nada; apenas conta o que seria inserido.
 */
export type Row = Record<string, unknown>;

export interface Source {
  read(table: SourceTable): Promise<Row[]>;
}

export interface Target {
  /** Linhas já existentes, contendo ao menos as colunas pedidas. */
  keys(table: TargetTable, columns: readonly string[]): Promise<Row[]>;
  insert(table: TargetTable, rows: Row[]): Promise<void>;
}

export type SourceTable =
  | 'offices'
  | 'profiles'
  | 'chat_contacts'
  | 'chat_conversations'
  | 'chat_participants'
  | 'chat_messages';

/** Ordem de inserção respeita as chaves estrangeiras. */
export const TARGET_KEYS = {
  organizations: ['id'],
  members: ['organization_id', 'id'],
  contacts: ['organization_id', 'id'],
  conversations: ['organization_id', 'id'],
  participants: ['organization_id', 'conversation_id', 'member_id'],
  messages: ['organization_id', 'id'],
} as const;

export type TargetTable = keyof typeof TARGET_KEYS;

export type Report = Record<TargetTable, { found: number; toInsert: number }>;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

const object = (value: unknown): Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};

function memberRole(role: unknown): { role: string; active: boolean } {
  if (role === 'OWNER' || role === 'OFFICE_ADMIN') return { role: 'ADMIN', active: true };
  if (role === 'MANAGER') return { role: 'SUPERVISOR', active: true };
  if (role === 'OPERATOR') return { role: 'AGENT', active: true };
  // Demais papéis entram sem acesso até o administrador liberar.
  return { role: 'AGENT', active: false };
}

/** CPF não vai para o NextChat (continua só no Consignado). */
function withoutCpf(metadata: unknown): Row {
  const { clientCpf: _cpf, cpf: _other, ...rest } = object(metadata);
  return rest;
}

export function transform(data: Record<SourceTable, Row[]>): Record<TargetTable, Row[]> {
  const officesWithChat = new Set(data.chat_conversations.map((c) => c.office_id));
  const offices = data.offices.filter(
    (o) => officesWithChat.has(o.id) || object(o.modules).nextchat === true,
  );
  const officeIds = new Set(offices.map((o) => o.id));

  const organizations = offices.map((o) => ({
    id: o.id,
    name: text(o.name) ?? 'Sem nome',
    active: true,
    integration_enabled: true,
  }));

  const members = new Map<string, Row>();
  for (const p of data.profiles) {
    if (!officeIds.has(p.office_id)) continue;
    const { role, active } = memberRole(p.role);
    members.set(`${p.office_id}|${p.id}`, {
      organization_id: p.office_id,
      id: p.id,
      name: text(p.name) ?? text(p.full_name) ?? 'Colaborador',
      role,
      status: active && p.status === 'ATIVO' ? 'ATIVO' : 'INATIVO',
    });
  }

  /** Autor que já não está na equipe vira membro inativo, para o histórico não se perder. */
  const ensureMember = (org: unknown, id: unknown, name?: unknown): void => {
    const key = `${org}|${id}`;
    if (members.has(key)) return;
    members.set(key, {
      organization_id: org,
      id,
      name: text(name) ?? 'Usuário removido',
      role: 'AGENT',
      status: 'INATIVO',
    });
  };

  const contacts = data.chat_contacts
    .filter((c) => officeIds.has(c.office_id))
    .map((c) => ({
      organization_id: c.office_id,
      id: c.id,
      name: c.name,
      phone: c.phone ?? null,
      source_product: c.source_product ?? null,
      external_ref: c.external_ref ?? null,
    }));

  const conversationOrg = new Map<unknown, unknown>();
  const conversations = data.chat_conversations.map((c) => {
    conversationOrg.set(c.id, c.office_id);
    if (c.created_by) ensureMember(c.office_id, c.created_by);

    const metadata = withoutCpf(c.metadata);
    const operation = text(c.operation_ref) ?? text(c.operation_id) ?? text(metadata.operationId);
    const client = text(c.client_ref) ?? text(c.client_id) ?? text(metadata.clientId);
    if (client) metadata.clientId = client;

    return {
      organization_id: c.office_id,
      id: c.id,
      type: c.type,
      title: c.title,
      channel_code: c.channel_code ?? null,
      contact_id: c.contact_id ?? null,
      external_ref_type: operation ? 'OPERATION' : client ? 'CLIENT' : null,
      external_ref_id: operation ?? client,
      created_by: c.created_by ?? null,
      metadata,
      last_message_at: c.last_message_at ?? c.created_at,
      created_at: c.created_at,
    };
  });

  // A organização vem sempre da conversa, nunca da linha filha.
  const orgOf = (conversationId: unknown): unknown => {
    const org = conversationOrg.get(conversationId);
    if (!org) throw new Error(`Conversa ${String(conversationId)} não encontrada na origem.`);
    return org;
  };

  const participants = data.chat_participants.map((p) => {
    const org = orgOf(p.conversation_id);
    ensureMember(org, p.user_id);
    return {
      organization_id: org,
      conversation_id: p.conversation_id,
      member_id: p.user_id,
      role: p.role ?? 'MEMBER',
      last_read_at: p.last_read_at,
    };
  });

  const messages = data.chat_messages.map((m) => {
    const org = orgOf(m.conversation_id);
    ensureMember(org, m.sender_id, m.sender_name);
    return {
      organization_id: org,
      id: m.id,
      conversation_id: m.conversation_id,
      sender_id: m.sender_id,
      sender_name: text(m.sender_name) ?? 'Colaborador',
      content: m.content,
      type: m.type ?? 'TEXT',
      status: m.status ?? 'SENT',
      metadata: withoutCpf(m.metadata),
      created_at: m.created_at,
    };
  });

  return { organizations, members: [...members.values()], contacts, conversations, participants, messages };
}

export async function migrate(source: Source, target: Target, options: { dryRun: boolean }): Promise<Report> {
  const data: Record<SourceTable, Row[]> = {
    offices: await source.read('offices'),
    profiles: await source.read('profiles'),
    chat_contacts: await source.read('chat_contacts'),
    chat_conversations: await source.read('chat_conversations'),
    chat_participants: await source.read('chat_participants'),
    chat_messages: await source.read('chat_messages'),
  };
  const rows = transform(data);
  const report = {} as Report;

  for (const table of Object.keys(TARGET_KEYS) as TargetTable[]) {
    const columns = TARGET_KEYS[table];
    const keyOf = (row: Row) => columns.map((c) => String(row[c])).join('|');
    const existing = new Set((await target.keys(table, columns)).map(keyOf));
    const missing = rows[table].filter((row) => !existing.has(keyOf(row)));

    report[table] = { found: rows[table].length, toInsert: missing.length };
    if (!options.dryRun && missing.length > 0) await target.insert(table, missing);
  }
  return report;
}
