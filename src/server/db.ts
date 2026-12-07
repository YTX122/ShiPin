import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { config, assertRuntime } from './config';
export interface DB {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  transaction<T>(fn: (tx: DB) => Promise<T>): Promise<T>;
}
const g = globalThis as unknown as { zomioDB?: Promise<DB> };
export async function db(): Promise<DB> {
  if (!g.zomioDB) g.zomioDB = openDB();
  return g.zomioDB;
}
async function openDB(): Promise<DB> {
  assertRuntime();
  const schema = await readFile(path.resolve('db/001_init.sql'), 'utf8');
  if (config.mode === 'production') {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });
    const migration = await pool.connect();
    try {
      await migration.query('BEGIN');
      await migration.query('SELECT pg_advisory_xact_lock(20261026)');
      await migration.query(schema);
      await migration.query('COMMIT');
    } catch (e) {
      await migration.query('ROLLBACK');
      throw e;
    } finally {
      migration.release();
    }
    const wrap = (client: Pick<import('pg').PoolClient, 'query'>): DB => ({
      query: async <T>(s: string, p?: unknown[]) => (await client.query(s, p)).rows as T[],
      transaction: async <T>(fn: (tx: DB) => Promise<T>) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const result = await fn(wrap(c));
          await c.query('COMMIT');
          return result;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
    });
    return wrap(pool);
  }
  await mkdir(config.dataDir, { recursive: true });
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = new PGlite(path.join(/* turbopackIgnore: true */ config.dataDir, 'postgres'));
  await pg.exec(schema);
  const wrap = (q: Pick<typeof pg, 'query'>): DB => ({
    query: async <T>(s: string, p?: unknown[]) => (await q.query<T>(s, p)).rows,
    transaction: async <T>(fn: (tx: DB) => Promise<T>) => pg.transaction((tx) => fn(wrap(tx))),
  });
  return wrap(pg);
}
export function id() {
  return crypto.randomUUID();
}
export function now() {
  return new Date().toISOString();
}
export async function audit(
  userId: string | null,
  action: string,
  detail: Record<string, unknown> = {},
) {
  await (
    await db()
  ).query('INSERT INTO audit(id,user_id,action,detail,created_at) VALUES($1,$2,$3,$4::jsonb,$5)', [
    id(),
    userId,
    action,
    JSON.stringify(detail),
    now(),
  ]);
}
