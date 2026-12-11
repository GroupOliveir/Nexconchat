/**
 * Uso:  npm run migrate            (simulação: não grava nada)
 *       npm run migrate -- --apply (grava no banco do NextChat)
 *
 * Variáveis (definir só no terminal, nunca em arquivo versionado):
 *   SOURCE_SUPABASE_URL, SOURCE_SERVICE_ROLE_KEY  → Consignado (somente leitura)
 *   TARGET_SUPABASE_URL, TARGET_SERVICE_ROLE_KEY  → NextChat
 */
import { createClient } from '@supabase/supabase-js';
import { migrate, type Row, type Source, type Target } from '../src/migration/migrate.ts';

const PAGE = 1000;

function client(prefix: 'SOURCE' | 'TARGET') {
  const url = process.env[`${prefix}_SUPABASE_URL`];
  const key = process.env[`${prefix}_SERVICE_ROLE_KEY`];
  if (!url || !key) throw new Error(`Defina ${prefix}_SUPABASE_URL e ${prefix}_SERVICE_ROLE_KEY.`);
  return { url, db: createClient(url, key, { auth: { persistSession: false } }) };
}

const from = client('SOURCE');
const to = client('TARGET');
if (new URL(from.url).host === new URL(to.url).host) {
  throw new Error('Origem e destino são o mesmo projeto. Abortado.');
}

async function readAll(db: typeof from.db, table: string, columns: string, order: readonly string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (let start = 0; ; start += PAGE) {
    let query = db.from(table).select(columns);
    for (const column of order) query = query.order(column);
    const { data, error } = await query.range(start, start + PAGE - 1);
    if (error) throw new Error(`Leitura de ${table}: ${error.message}`);
    rows.push(...(data as unknown as Row[]));
    if (data.length < PAGE) return rows;
  }
}

const source: Source = { read: (table) => readAll(from.db, table, '*', ['id']) };

const target: Target = {
  keys: (table, columns) => readAll(to.db, table, columns.join(','), columns),
  async insert(table, rows) {
    for (let i = 0; i < rows.length; i += PAGE) {
      const { error } = await to.db.from(table).insert(rows.slice(i, i + PAGE));
      if (error) throw new Error(`Gravação em ${table}: ${error.message}`);
    }
  },
};

const dryRun = !process.argv.includes('--apply');
console.log(dryRun ? 'SIMULAÇÃO: nada será gravado.' : 'APLICANDO no banco do NextChat.');
console.table(await migrate(source, target, { dryRun }));
