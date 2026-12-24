import pg from "pg";
import { config } from "./config.js";
import { SCHEMA_SQL } from "./schema.js";

export type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

async function pgDb(url: string): Promise<Db> {
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    ssl: /localhost|127\.0\.0\.1/.test(url) ? undefined : { rejectUnauthorized: false },
  });
  return {
    async query(sql, params) {
      return (await pool.query(sql, params as any[])).rows;
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn({ query: async (s, p) => (await client.query(s, p as any[])).rows });
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function pgliteDb(dir: string | undefined): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = dir ? new PGlite(dir) : new PGlite();
  await db.waitReady;
  return {
    async query(sql, params) {
      return (await db.query(sql, params as any[])).rows as any[];
    },
    async tx(fn) {
      return db.transaction(async (t) => fn({ query: async (s, p) => (await t.query(s, p as any[])).rows as any[] }));
    },
    close: () => db.close(),
  };
}

/** Opens Postgres if DATABASE_URL is set, otherwise an embedded PGlite (same SQL dialect). */
export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  const db = config.databaseUrl && !opts.memory ? await pgDb(config.databaseUrl) : await pgliteDb(opts.memory ? undefined : config.pgliteDir);
  for (const stmt of SCHEMA_SQL.split(";").map((s) => s.trim()).filter(Boolean)) await db.query(stmt);
  return db;
}
