// The real server against a throwaway database (ayodhya_test), with stand-ins for SMS, Razorpay and Ola Maps.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp, makeContext } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import type { Ctx } from '../src/context.ts';
import { makeDb, migrate } from '../src/db.ts';
import { demoPhone, seedDatabase } from '../src/seed.ts';
import { hashPassword } from '../src/lib/secure.ts';
import { fakeServices, KEYS } from './fakes.ts';

export type Reply = { status: number; body: any; headers: Record<string, any>; raw: Buffer };
type Send = { token?: string; body?: unknown; key?: string; headers?: Record<string, string>; image?: Buffer };

export async function start(env: Record<string, string> = {}) {
  const url = new URL(process.env.DATABASE_URL ?? '');
  url.pathname = '/ayodhya_test'; // never the real one: everything in it is wiped
  const dir = await mkdtemp(join(tmpdir(), 'ayodhya-test-'));
  // Every outside key is replaced, so what is in .env is never used by a test.
  const config = loadConfig({ ...process.env, ...KEYS, NODE_ENV: 'test', DATABASE_URL: url.href, DATA_DIR: dir, SMS_PROVIDER: 'memory', PAYMENT_PROVIDER: 'razorpay', OCR_PROVIDER: 'none', PUBLIC_URL: '', RATE_PER_MINUTE: '100000', ...env });
  const db = makeDb(config.databaseUrl, 10);
  await db.q('drop schema public cascade');
  await db.q('create schema public');
  await migrate(db);
  const ctx: Ctx = makeContext(config, db, () => {});
  const gw = fakeServices();
  ctx.http = gw.http;
  const app = await buildApp(ctx);
  await seedDatabase(ctx, true);

  const call = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, s: Send = {}): Promise<Reply> => {
    const headers: Record<string, string> = { ...s.headers };
    if (s.token) headers.authorization = `Bearer ${s.token}`;
    if (s.key) headers['idempotency-key'] = s.key;
    let payload: Buffer | string | undefined;
    if (s.image) {
      headers['content-type'] = 'image/jpeg';
      payload = s.image;
    } else if (s.body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(s.body);
    }
    const r = await app.inject({ method, url: path, headers, payload });
    const json = String(r.headers['content-type'] ?? '').includes('json') && r.body;
    return { status: r.statusCode, body: json ? JSON.parse(r.body) : r.body, headers: r.headers, raw: r.rawPayload };
  };

  /** A call that must succeed. */
  const ok = async (method: Parameters<typeof call>[0], path: string, s: Send = {}) => {
    const r = await call(method, path, s);
    assert.equal(r.status, 200, `${method} ${path} → ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    return r.body;
  };

  const signIn = async (phone: string, who: 'customer' | 'vendor') => {
    await db.q('delete from rate_hits');
    await ok('POST', '/auth/otp', { body: { phone, app: who } });
    const code = ctx.sms.sent!.at(-1)!.code;
    return ok('POST', '/auth/verify', { body: { phone, code, app: who } });
  };

  let customers = 0;
  const newCustomer = async () => {
    const phone = `98765${String(++customers).padStart(5, '0')}`;
    const { token } = await signIn(phone, 'customer');
    const address = await ok('POST', '/addresses', { token, body: { tag: 'Home', line: '12 Sample Lane', area: 'Civil Lines', pin: '224001', name: 'Test Buyer', contact: phone } });
    return { token: token as string, phone, addressId: address.id as string };
  };

  const shop = async (n: number) => (await signIn(demoPhone(n), 'vendor')).token as string;

  const admin = async (role = 'owner', name = role) => {
    await db.q('insert into admins (username, pass_hash, role) values ($1,$2,$3) on conflict (username) do nothing', [name, await hashPassword('a-long-test-password'), role]);
    return (await ok('POST', '/admin/login', { body: { username: name, password: 'a-long-test-password' } })).token as string;
  };

  /** The person finishes checkout for an order that is waiting to be paid. */
  const payNow = async (token: string, placed: any) => ok('POST', `/orders/${placed.id}/pay/verify`, { token, body: gw.pay(placed.pay.orderId) });

  const stop = async () => {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  };

  /** Ayodhya Telecom's own books must balance after everything. */
  const balanced = async () => {
    const r = await db.one<{ d: number; c: number }>('select coalesce(sum(debit_p),0)::bigint as d, coalesce(sum(credit_p),0)::bigint as c from journal_lines');
    assert.equal(r!.d, r!.c);
  };
  const dueToShop = async (id: string) => (await db.one<{ p: number }>("select coalesce(sum(credit_p - debit_p),0)::bigint as p from journal_lines where account = 'Due to shops' and party = $1", [id]))!.p / 100;

  return { ctx, db, app, gw, call, ok, signIn, newCustomer, shop, admin, payNow, stop, balanced, dueToShop };
}
export type Server = Awaited<ReturnType<typeof start>>;

/** A tiny but real JPEG header: enough for the server, which only stores the bytes. */
export const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 0xff, 0xd9]);

/** Fifteen digits with a right check digit. */
export function imei(n: number): string {
  const body = `35${String(n).padStart(12, '0')}`;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    let d = Number(body[i]);
    if (i % 2 === 1) d *= 2;
    sum += d > 9 ? d - 9 : d;
  }
  return body + ((10 - (sum % 10)) % 10);
}
