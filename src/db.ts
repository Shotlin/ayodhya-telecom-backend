import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';

pg.types.setTypeParser(20, Number); // bigint: our numbers stay far below 2^53
pg.types.setTypeParser(1700, Number); // numeric
pg.types.setTypeParser(1082, (v) => v); // a date stays "2026-12-29"

// Rows are whatever the query selected.
export type Row = any;
export type Tx = {
  q<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  one<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
};
export type Db = Tx & {
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const wrap = (c: pg.Pool | pg.PoolClient): Tx => ({
  async q<T>(sql: string, params: unknown[] = []) {
    return (await c.query(sql, params)).rows as T[];
  },
  async one<T>(sql: string, params: unknown[] = []) {
    return (await c.query(sql, params)).rows[0] as T | undefined;
  },
});

export function makeDb(url: string, max = Number(process.env.DB_POOL) || 20): Db {
  const pool = new pg.Pool({ connectionString: url, max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000, statement_timeout: 20_000, idle_in_transaction_session_timeout: 30_000 });
  pool.on('error', () => {}); // a dropped idle connection is replaced on the next query
  return {
    ...wrap(pool),
    async tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
      for (let attempt = 1; ; attempt++) {
        const c = await pool.connect();
        try {
          await c.query('begin');
          const out = await fn(wrap(c));
          await c.query('commit');
          return out;
        } catch (e) {
          await c.query('rollback').catch(() => {});
          const code = (e as { code?: string }).code;
          // Two writers crossed: the database undid one of them, so it is safe to run it again.
          if ((code === '40001' || code === '40P01') && attempt < 4) continue;
          throw e;
        } finally {
          c.release();
        }
      }
    },
    close: () => pool.end(),
  };
}

const dir = new URL('../migrations/', import.meta.url);
export const migrationNames = async () => (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();

export async function migrate(db: Db): Promise<string[]> {
  const names = await migrationNames();
  const done: string[] = [];
  await db.tx(async (tx) => {
    await tx.q('select pg_advisory_xact_lock(727001)');
    await tx.q('create table if not exists migrations (name text primary key, at timestamptz not null default now())');
    const had = new Set((await tx.q<{ name: string }>('select name from migrations')).map((r) => r.name));
    for (const name of names) {
      if (had.has(name)) continue;
      await tx.q(await readFile(new URL(name, dir), 'utf8'));
      await tx.q('insert into migrations (name) values ($1)', [name]);
      done.push(name);
    }
  });
  return done;
}
