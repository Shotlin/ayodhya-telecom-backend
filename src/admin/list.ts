// Shared by the dashboard's routes: paging, filters, counts, and the audited change.
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { admin, type Staffer } from '../auth.ts';
import type { Ctx } from '../context.ts';
import type { Db, Tx } from '../db.ts';
import { audit, bad, once, parse } from '../lib/http.ts';
import type { J } from '../lib/util.ts';

export const approvers = ['admin', 'approver'];
export const support = ['admin', 'support'];
export const bosses = ['admin'];

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Write the date as YYYY-MM-DD.').or(z.literal('')).default('');
/** `after` is the `next` of the page before: opaque to the dashboard. Dates are Indian days. */
export const listShape = {
  after: z.coerce.number().int().min(0).max(1_000_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  q: z.string().trim().max(80).default(''),
  st: z.string().max(20).default(''),
  from: day,
  to: day,
};
export const listQuery = z.object(listShape);

export const param = (req: FastifyRequest, k = 'id') => (req.params as Record<string, string>)[k];

/** Conditions and their values, numbered as they are added. Each `?` takes the next value. */
export class Filter {
  args: unknown[] = [];
  parts: string[] = [];
  add(sql: string, ...values: unknown[]): this {
    let i = 0;
    this.parts.push(sql.replace(/\?/g, () => `$${this.args.push(values[i++])}`));
    return this;
  }
  when(use: unknown, sql: string, ...values: unknown[]): this {
    return use ? this.add(sql, ...values) : this;
  }
  days(column: string, q: { from: string; to: string }): this {
    this.when(q.from, `${column} >= (?::date::timestamp at time zone 'Asia/Kolkata')`, q.from);
    return this.when(q.to, `${column} < ((?::date + 1)::timestamp at time zone 'Asia/Kolkata')`, q.to);
  }
  get where() {
    return this.parts.length ? `where ${this.parts.map((p) => `(${p})`).join(' and ')}` : '';
  }
}

/** One page of `sql` (which holds `{where}`), ordered by its own column names. */
export async function page(tx: Tx, sql: string, f: Filter, order: string, q: { after: number; limit: number }) {
  const n = f.args.length;
  const rows = await tx.q<J>(`select t.*, count(*) over()::int as "_total" from (${sql.replace('{where}', f.where)}) t order by ${order} limit $${n + 1} offset $${n + 2}`, [...f.args, q.limit, q.after]);
  const total = (rows[0]?._total as number | undefined) ?? 0;
  const items: J[] = rows.map(({ _total, ...r }) => r);
  return { items, next: q.after + items.length < total ? String(q.after + items.length) : null, total };
}

/** How many of each kind, for the tabs. Call before the filter on that column is added. */
export async function tally(tx: Tx, from: string, column: string, f: Filter): Promise<Record<string, number>> {
  const rows = await tx.q<{ k: string; n: number }>(`select ${column} as k, count(*)::int as n from ${from} ${f.where} group by 1`, f.args);
  return Object.fromEntries(rows.map((r) => [r.k, r.n]));
}

type Change = { tx: Tx; who: Staffer; body: any; req: FastifyRequest };

export function tools(app: FastifyInstance, ctx: Ctx) {
  const db: Db = ctx.db;
  /** One change by one team member: role checked, everything in one transaction, written in the audit log. */
  const change = <S extends z.ZodType>(method: 'post' | 'put' | 'delete', path: string, roles: string[], schema: S, run: (w: Omit<Change, 'body'> & { body: z.output<S> }) => Promise<unknown>, opts: { once?: boolean } = {}) => {
    app[method](`/admin/${path}`, async (req) => {
      const who = await admin(ctx, req, roles);
      const body = parse(schema, req.body);
      // Money and messages must not go twice when a button is pressed twice.
      if (opts.once && !req.headers['idempotency-key']) throw bad('Send an idempotency-key with this request.');
      const work = async (tx: Tx) => {
        const out = await run({ tx, who, body, req });
        await audit(tx, who.label, `${method} ${path}`, Object.values(req.params as object).join('/'), body as J, null, req.ip);
        return out ?? { ok: true };
      };
      return opts.once ? once(db, req, who.label, work) : db.tx(work);
    });
  };
  const read = (path: string, roles: string[] | undefined, run: (req: FastifyRequest, who: Staffer) => Promise<unknown>) => {
    app.get(`/admin/${path}`, async (req, reply) => {
      const out = await run(req, await admin(ctx, req, roles));
      return out === undefined ? reply.code(404).send({ message: 'This was not found.' }) : out;
    });
  };
  return { change, read };
}
