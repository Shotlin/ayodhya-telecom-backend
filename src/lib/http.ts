import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db, Tx } from '../db.ts';
import { sha256 } from './secure.ts';

/** Every 4xx answers `{ "message": "plain words" }`, which the apps show as it is. */
export class Fail extends Error {
  status: number;
  extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
export const bad = (message: string, extra?: Record<string, unknown>) => new Fail(400, message, extra);
export const denied = (message = 'You are not allowed to do this.') => new Fail(403, message);
export const missing = (message = 'This was not found.') => new Fail(404, message);
export const conflict = (message: string, extra?: Record<string, unknown>) => new Fail(409, message, extra);

export function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const r = schema.safeParse(value ?? {});
  if (r.success) return r.data;
  const i = r.error.issues[0];
  const where = i.path.join('.');
  throw bad(i.code === 'custom' ? i.message : where ? `Please check "${where}".` : 'Please check what you sent.');
}

/** Short text from a person: trimmed, bounded. */
export const text = (max = 200) => z.string().trim().max(max);
export const need = (max = 200) => z.string().trim().min(1).max(max);
export const money = (max = 10_000_000) => z.coerce.number().int().min(0).max(max);
export const idText = z.string().regex(/^[A-Za-z0-9._@:-]{1,64}$/);

export async function audit(tx: Tx, actor: string, action: string, target = '', detail: unknown = {}, shopId: string | null = null, ip = '') {
  await tx.q('insert into audit_log (actor, action, target, detail, shop_id, ip) values ($1,$2,$3,$4,$5,$6)', [actor, action, target, JSON.stringify(detail), shopId, ip]);
}

/** Counted in the database, so the limit holds across every copy of the server. */
export async function limit(db: Db, key: string, max: number, seconds: number, message = 'Too many tries. Please wait a little.') {
  await db.tx(async (tx) => {
    await tx.q('select pg_advisory_xact_lock(hashtext($1))', [key]);
    const r = await tx.one<{ n: number }>('select count(*)::int as n from rate_hits where k = $1 and at > now() - make_interval(secs => $2)', [key, seconds]);
    if (r!.n >= max) throw new Fail(429, message);
    await tx.q('insert into rate_hits (k) values ($1)', [key]);
  });
}

/**
 * A write that arrives twice does the work once. The key row is written in the same transaction as the
 * work, so a second copy waits for the first and then gets its answer; a failed try leaves nothing behind.
 */
export async function once<T>(db: Db, req: FastifyRequest, scope: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const k = req.headers['idempotency-key'];
  if (typeof k !== 'string' || !k) return db.tx(fn);
  if (k.length > 128) throw bad('The request key is too long.');
  const route = `${req.method} ${req.url.split('?')[0]}`;
  const hash = sha256(JSON.stringify(req.body ?? null));
  return db.tx(async (tx) => {
    const mine = await tx.one('insert into idempotency (scope, k, route, req_hash) values ($1,$2,$3,$4) on conflict do nothing returning k', [scope, k, route, hash]);
    if (!mine) {
      const had = await tx.one<{ route: string; req_hash: Buffer; body: T }>('select route, req_hash, body from idempotency where scope = $1 and k = $2', [scope, k]);
      if (!had || had.route !== route || !had.req_hash.equals(hash)) throw new Fail(422, 'This request key was already used for something else.');
      return had.body;
    }
    const out = await fn(tx);
    await tx.q('update idempotency set status = 200, body = $3 where scope = $1 and k = $2', [scope, k, JSON.stringify(out ?? null)]);
    return out;
  });
}
