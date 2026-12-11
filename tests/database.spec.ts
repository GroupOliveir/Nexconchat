/** Aplica o SQL real num Postgres em memória e confere o isolamento entre organizações. */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { migrate, type Row, type Source, type SourceTable, type Target } from '../src/migration/migrate.ts';

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const ORG_A = id(1);
const ORG_B = id(2);
const ADMIN_A = id(11);
const AGENT_A = id(12);
const ADMIN_B = id(21);
const GONE = id(99);
const TEAM_A = id(101);
const CLIENT_A = id(102);
const DIRECT_A = id(103);
const NOW = '2026-12-01T10:00:00Z';

const data: Record<SourceTable, Row[]> = {
  offices: [
    { id: ORG_A, name: 'Alpha', modules: { nextchat: true } },
    { id: ORG_B, name: 'Beta', modules: { nextchat: true } },
    { id: id(3), name: 'Sem chat', modules: {} },
  ],
  profiles: [
    { id: ADMIN_A, office_id: ORG_A, name: 'Admin A', role: 'OWNER', status: 'ATIVO' },
    { id: AGENT_A, office_id: ORG_A, name: 'Agente A', role: 'OPERATOR', status: 'ATIVO' },
    { id: ADMIN_B, office_id: ORG_B, name: 'Admin B', role: 'OFFICE_ADMIN', status: 'ATIVO' },
  ],
  chat_contacts: [],
  chat_conversations: [
    { id: TEAM_A, office_id: ORG_A, type: 'TEAM_CHANNEL', title: 'Geral', channel_code: 'GERAL', created_by: ADMIN_A, created_at: NOW },
    { id: CLIENT_A, office_id: ORG_A, type: 'CLIENT', title: 'Cliente', client_id: id(500), created_by: ADMIN_A, created_at: NOW, metadata: { clientCpf: '000.000.000-00' } },
    { id: DIRECT_A, office_id: ORG_A, type: 'DIRECT', title: 'Direta', created_by: ADMIN_A, created_at: NOW },
  ],
  chat_participants: [{ id: id(201), conversation_id: DIRECT_A, user_id: ADMIN_A, last_read_at: NOW }],
  chat_messages: [
    { id: id(301), conversation_id: TEAM_A, sender_id: ADMIN_A, sender_name: 'Admin A', content: 'oi', created_at: NOW },
    { id: id(302), conversation_id: CLIENT_A, sender_id: GONE, sender_name: 'Ex-colaborador', content: 'olá', created_at: NOW },
  ],
};

const db = new PGlite();
const source: Source = { read: async (table) => data[table] };
const target: Target = {
  keys: async (table, columns) => (await db.query<Row>(`SELECT ${columns.join(',')} FROM public.${table}`)).rows,
  async insert(table, rows) {
    for (const row of rows) {
      const columns = Object.keys(row);
      await db.query(
        `INSERT INTO public.${table} (${columns.join(',')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(',')})`,
        columns.map((c) => row[c]),
      );
    }
  },
};

/** Executa como o usuário logado indicado, sujeito às políticas. */
async function as<T = Row>(authUser: string, sql: string): Promise<T[]> {
  await db.exec(`SET test.uid = '${authUser}'; SET ROLE authenticated;`);
  try {
    return (await db.query<T>(sql)).rows;
  } finally {
    await db.exec('RESET ROLE;');
  }
}

const count = async (table: string) =>
  (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0]?.n;

beforeAll(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS $$ SELECT nullif(current_setting('test.uid', true), '')::uuid $$;
    GRANT USAGE ON SCHEMA auth, public TO anon, authenticated, service_role;
    INSERT INTO auth.users VALUES ('${ADMIN_A}'), ('${AGENT_A}'), ('${ADMIN_B}');
  `);
  await db.exec(readFileSync(new URL('../supabase/migrations/0001_base.sql', import.meta.url), 'utf8'));
}, 60_000);

describe('migração', () => {
  it('dry-run conta sem gravar', async () => {
    const report = await migrate(source, target, { dryRun: true });
    expect(report.messages).toEqual({ found: 2, toInsert: 2 });
    expect(await count('organizations')).toBe(0);
  });

  it('aplica e, rodando de novo, não duplica', async () => {
    await migrate(source, target, { dryRun: false });
    const again = await migrate(source, target, { dryRun: false });
    expect(Object.values(again).every((t) => t.toInsert === 0)).toBe(true);
    expect(await count('organizations')).toBe(2);
    expect(await count('conversations')).toBe(3);
    expect(await count('messages')).toBe(2);
  });

  it('mantém autor removido como inativo, cria referência externa e descarta CPF', async () => {
    const gone = await db.query<Row>(`SELECT status FROM public.members WHERE id = '${GONE}'`);
    expect(gone.rows[0]?.status).toBe('INATIVO');
    const conv = await db.query<Row>(`SELECT external_ref_type, external_ref_id, metadata FROM public.conversations WHERE id = '${CLIENT_A}'`);
    expect(conv.rows[0]).toMatchObject({ external_ref_type: 'CLIENT', external_ref_id: id(500) });
    expect(JSON.stringify(conv.rows[0]?.metadata)).not.toContain('000.000');
  });
});

describe('acesso', () => {
  beforeAll(async () => {
    await db.exec('UPDATE public.members SET auth_user_id = id WHERE id IN ' + `('${ADMIN_A}','${AGENT_A}','${ADMIN_B}')`);
  });

  it('outra organização não vê nada', async () => {
    expect(await as(ADMIN_B, 'SELECT * FROM public.conversations')).toHaveLength(0);
    expect(await as(ADMIN_B, 'SELECT * FROM public.messages')).toHaveLength(0);
  });

  it('atendente vê o canal da equipe, mas não atendimento nem conversa direta alheios', async () => {
    const seen = await as<{ id: string }>(AGENT_A, 'SELECT id FROM public.conversations');
    expect(seen.map((c) => c.id)).toEqual([TEAM_A]);
  });

  it('administrador vê tudo da própria organização', async () => {
    expect(await as(ADMIN_A, 'SELECT * FROM public.conversations')).toHaveLength(3);
  });

  it('não permite escrever em outra organização nem se passar por outra pessoa', async () => {
    const send = (org: string, sender: string) =>
      `INSERT INTO public.messages (organization_id, conversation_id, sender_id, sender_name, content)
       VALUES ('${org}', '${TEAM_A}', '${sender}', 'x', 'invasão')`;
    await expect(as(ADMIN_B, send(ORG_A, ADMIN_B))).rejects.toThrow();
    await expect(as(AGENT_A, send(ORG_A, ADMIN_A))).rejects.toThrow();
    await expect(as(AGENT_A, send(ORG_A, AGENT_A))).resolves.toBeDefined();
  });

  it('membro inativo perde o acesso e ninguém apaga histórico', async () => {
    await expect(as(ADMIN_A, 'DELETE FROM public.messages')).rejects.toThrow();
    await db.exec(`UPDATE public.members SET status = 'INATIVO' WHERE id = '${AGENT_A}'`);
    expect(await as(AGENT_A, 'SELECT * FROM public.conversations')).toHaveLength(0);
  });
});
