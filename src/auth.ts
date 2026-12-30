import type { FastifyRequest } from 'fastify';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Ctx, Routes } from './context.ts';
import type { Db, Tx } from './db.ts';
import { audit, bad, denied, Fail, limit, need, parse } from './lib/http.ts';
import { checkPassword, hmac, openJson, sha256, totpStep } from './lib/secure.ts';
import { digits4, mobileOk, phone10, rid } from './lib/util.ts';
import { shopForClient } from './books/store.ts';
import { settings } from './market/settings.ts';

export type Perm = 'orders' | 'jobs' | 'deliver' | 'stock' | 'sell' | 'money';
export type Customer = { kind: 'customer'; userId: number; phone: string; label: string };
export type Seller = {
  kind: 'vendor' | 'staff';
  shopId: string;
  st: string;
  staffId: string;
  perms: Set<string>;
  permRev: number;
  seenPermRev: number;
  tokenHash: Buffer;
  label: string;
  can(p: Perm): boolean;
};
export type Staffer = { kind: 'admin'; adminId: number; role: string; label: string };
export type Actor = Customer | Seller | Staffer;

const DAYS = 90;

export async function openSession(tx: Tx, s: { kind: Actor['kind']; userId?: number; shopId?: string; staffId?: string; adminId?: number; permRev?: number }, days = DAYS): Promise<string> {
  const token = `at_${randomBytes(32).toString('base64url')}`;
  await tx.q(
    'insert into sessions (token_hash, kind, user_id, shop_id, staff_id, admin_id, perm_rev, expires_at) values ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(days => $8))',
    [sha256(token), s.kind, s.userId ?? null, s.shopId ?? null, s.staffId ?? null, s.adminId ?? null, s.permRev ?? 0, days],
  );
  return token;
}

export async function actorOf(db: Db, req: FastifyRequest): Promise<Actor | null> {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) return null;
  const hash = sha256(h.slice(7));
  const s = await db.one(
    `select s.*, u.phone, u.blocked, sh.st as shop_st, a.role, a.active as admin_active, s.seen_at < now() - interval '1 day' as stale
       from sessions s
       left join users u on u.id = s.user_id
       left join shops sh on sh.id = s.shop_id
       left join admins a on a.id = s.admin_id
      where s.token_hash = $1 and s.expires_at > now()`,
    [hash],
  );
  if (!s) return null;
  // Admin sessions are short and never slide.
  if (s.stale && s.kind !== 'admin') await db.q('update sessions set seen_at = now(), expires_at = now() + make_interval(days => $2) where token_hash = $1', [hash, DAYS]);
  if (s.kind === 'customer') return s.blocked ? null : { kind: 'customer', userId: s.user_id, phone: s.phone, label: `user:${s.user_id}` };
  if (s.kind === 'admin') return s.admin_active ? { kind: 'admin', adminId: s.admin_id, role: s.role, label: `admin:${s.admin_id}` } : null;
  let perms = new Set<string>();
  let permRev = 0;
  if (s.kind === 'staff') {
    // Read on every call, so removing someone or a permission works at once.
    const rec = await db.one<{ data: { can?: unknown }; rev: number }>("select data, rev from records where shop_id = $1 and book = 'staff' and id = $2 and not deleted", [s.shop_id, s.staff_id]);
    if (!rec) return null;
    perms = new Set(Array.isArray(rec.data.can) ? rec.data.can.map(String) : []);
    permRev = rec.rev;
  }
  const owner = s.kind === 'vendor';
  return {
    kind: s.kind, shopId: s.shop_id, st: s.shop_st, staffId: s.staff_id ?? '', perms, permRev, seenPermRev: s.perm_rev, tokenHash: hash,
    label: owner ? `shop:${s.shop_id}` : `staff:${s.shop_id}:${s.staff_id}`,
    can: (p) => owner || perms.has(p),
  };
}

async function signedIn(ctx: Ctx, req: FastifyRequest): Promise<Actor> {
  const a = await actorOf(ctx.db, req);
  if (!a) throw new Fail(401, 'Please sign in again.');
  return a;
}

export async function customer(ctx: Ctx, req: FastifyRequest): Promise<Customer> {
  const a = await signedIn(ctx, req);
  if (a.kind !== 'customer') throw denied('Sign in with the Ayodhya Telecom app to do this.');
  return a;
}

export type ShopNeed = { perm?: Perm | Perm[]; owner?: boolean; anyState?: boolean };
export async function seller(ctx: Ctx, req: FastifyRequest, n: ShopNeed = {}): Promise<Seller> {
  const a = await signedIn(ctx, req);
  if (a.kind !== 'vendor' && a.kind !== 'staff') throw denied('This is only for shop partners.');
  if (a.st === 'suspended' || a.st === 'closed') throw denied('This shop is closed. Contact Ayodhya Telecom.');
  if (!n.anyState && a.st !== 'approved') throw denied('Your shop is not approved yet.');
  if (n.owner && a.kind !== 'vendor') throw denied('Only the shop owner can do this.');
  if (n.perm && ![n.perm].flat().some((p) => a.can(p))) throw denied('Ask the shop owner to allow this for you.');
  return a;
}

export async function admin(ctx: Ctx, req: FastifyRequest, roles?: string[]): Promise<Staffer> {
  const a = await signedIn(ctx, req);
  if (a.kind !== 'admin') throw denied();
  if (roles && a.role !== 'owner' && !roles.includes(a.role)) throw denied();
  return a;
}

export const anyone = signedIn;

/* ---------- routes ---------- */
const phoneField = z.string().max(20).transform(phone10).refine(mobileOk, 'Write your 10-digit phone number.');
const appField = z.enum(['customer', 'vendor']).default('customer');
const codeField = z.string().regex(/^\d{4}$/, 'Write the 4 digits we sent.');

export const authRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const codeHash = (phone: string, a: string, code: string) => hmac(ctx.config.otpSecret, `${a}|${phone}|${code}`);

  app.post('/auth/otp', async (req, reply) => {
    const b = parse(z.object({ phone: phoneField, app: appField }), req.body);
    await limit(db, `otp:ip:${req.ip}`, 30, 600);
    await limit(db, `otp:ph:${b.phone}`, 3, 600, 'We already sent a few codes. Please wait ten minutes.');
    await limit(db, `otp:day:${b.phone}`, 10, 86_400, 'Too many codes today. Please try tomorrow.');
    // Every message costs money, whoever it goes to.
    await limit(db, 'otp:all', 3000, 86_400, 'We cannot send codes just now. Please try again later.');
    const code = digits4();
    await db.q(
      `insert into otp_codes (phone, app, code_hash, expires_at) values ($1,$2,$3, now() + interval '5 minutes')
       on conflict (phone, app) do update set code_hash = excluded.code_hash, tries = 0, expires_at = excluded.expires_at, created_at = now()`,
      [b.phone, b.app, codeHash(b.phone, b.app, code)],
    );
    try {
      await ctx.sms.sendCode(b.phone, code);
    } catch (e) {
      req.log.error({ err: (e as Error).message }, 'sms failed');
      throw new Fail(503, 'We could not send the code. Please try again.');
    }
    return reply.code(200).send();
  });

  /** Spends the code. Wrong tries are counted even though the call fails, so it runs on its own. */
  async function spend(phone: string, a: string, code: string) {
    // Four digits are few, so wrong guesses are also counted across codes.
    const wrong = await db.one<{ n: number }>("select count(*)::int as n from rate_hits where k = $1 and at > now() - interval '1 day'", [`otp:wrong:${phone}`]);
    if (wrong!.n >= 15) throw new Fail(429, 'Too many wrong codes. Please try again tomorrow.');
    const verdict = await db.tx(async (tx) => {
      const r = await tx.one<{ code_hash: Buffer; tries: number; late: boolean }>('select code_hash, tries, expires_at < now() as late from otp_codes where phone = $1 and app = $2 for update', [phone, a]);
      if (!r || r.late || r.tries >= 5) return 'gone';
      if (!timingSafeEqual(r.code_hash, codeHash(phone, a, code))) {
        await tx.q('insert into rate_hits (k) values ($1)', [`otp:wrong:${phone}`]);
        await tx.q('update otp_codes set tries = tries + 1 where phone = $1 and app = $2', [phone, a]);
        return r.tries + 1 >= 5 ? 'gone' : 'wrong';
      }
      await tx.q('delete from otp_codes where phone = $1 and app = $2', [phone, a]);
      return 'ok';
    });
    if (verdict === 'gone') throw bad('That code has expired. Send a new one.');
    if (verdict === 'wrong') throw bad('That code is not right.');
  }

  app.post('/auth/verify', async (req) => {
    const b = parse(z.object({ phone: phoneField, code: codeField, app: appField }), req.body);
    await limit(db, `verify:ip:${req.ip}`, 60, 600);
    await spend(b.phone, b.app, b.code);
    if (b.app === 'customer') {
      return db.tx(async (tx) => {
        const u = await tx.one<{ id: number; blocked: boolean }>('insert into users (phone) values ($1) on conflict (phone) do update set phone = excluded.phone returning id, blocked', [b.phone]);
        if (u!.blocked) throw denied('This account is blocked. Contact Ayodhya Telecom.');
        return { ok: true, token: await openSession(tx, { kind: 'customer', userId: u!.id }) };
      });
    }
    return db.tx(async (tx) => {
      // A shop gets its id the first time its owner signs in, so the app can keep two shops apart from the start.
      await tx.q('insert into shops (id, owner_phone, node, fee_pct) values ($1,$2,$3,$4) on conflict (owner_phone) do nothing', [rid('shp'), b.phone, rid('n', 6), (await settings(tx)).defaultFeePct]);
      const s = await tx.one('select * from shops where owner_phone = $1', [b.phone]);
      if (s.st === 'suspended' || s.st === 'closed') throw denied('This shop is closed. Contact Ayodhya Telecom.');
      const token = await openSession(tx, { kind: 'vendor', shopId: s.id });
      await audit(tx, `shop:${s.id}`, 'sign-in', s.id, {}, s.id, req.ip);
      return { token, shopId: s.id, st: s.st, shop: await shopForClient(tx, ctx, s.id, true) };
    });
  });

  app.post('/auth/staff', async (req) => {
    const b = parse(z.object({ user: phoneField, code: codeField }), req.body);
    await limit(db, `verify:ip:${req.ip}`, 60, 600);
    await spend(b.user, 'vendor', b.code);
    return db.tx(async (tx) => {
      const m = await tx.one<{ shop_id: string; id: string; rev: number; st: string }>(
        `select r.shop_id, r.id, r.rev, s.st from records r join shops s on s.id = r.shop_id
          where r.book = 'staff' and not r.deleted and right(regexp_replace(coalesce(r.data->>'phone',''), '\\D', '', 'g'), 10) = $1 and s.st = 'approved'
          order by r.up desc limit 1`,
        [b.user],
      );
      if (!m) throw denied("This number is not in any shop's team. Ask the owner to add it.");
      const token = await openSession(tx, { kind: 'staff', shopId: m.shop_id, staffId: m.id, permRev: m.rev });
      await audit(tx, `staff:${m.shop_id}:${m.id}`, 'sign-in', m.id, {}, m.shop_id, req.ip);
      return { token, shopId: m.shop_id, st: 'approved', staff: m.id, shop: await shopForClient(tx, ctx, m.shop_id, false) };
    });
  });

  app.post('/auth/logout', async (req, reply) => {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) await db.q('delete from sessions where token_hash = $1', [sha256(h.slice(7))]);
    return reply.code(200).send();
  });

  app.post('/admin/login', async (req) => {
    const b = parse(z.object({ username: need(60), password: need(200), otp: z.string().max(10).optional() }), req.body);
    await limit(db, `admin:ip:${req.ip}`, 20, 900);
    const out = await db.tx(async (tx) => {
      const a = await tx.one('select *, coalesce(locked_until > now(), false) as locked from admins where username = $1 and active for update', [b.username]);
      // The same work either way, so a wrong name cannot be told apart from a wrong password.
      const right = await checkPassword(b.password, a?.pass_hash ?? 's1.AAAAAAAAAAAAAAAAAAAAAA==.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
      if (!a) return null;
      if (a.locked) return 'locked';
      // The live server takes no team member without an authenticator.
      // A code signs in once, so one seen over a shoulder or caught on the way is no use.
      const step = a.totp_secret_enc && b.otp ? totpStep(openJson<string>(ctx.config.dataKey, a.totp_secret_enc), b.otp) : 0;
      const second = a.totp_secret_enc ? step > Number(a.totp_used) : !ctx.config.production;
      if (!right || !second) {
        await tx.q(`update admins set failed = failed + 1, locked_until = case when failed + 1 >= 5 then now() + interval '15 minutes' end where id = $1`, [a.id]);
        await audit(tx, `admin:${a.id}`, 'sign-in-failed', b.username, {}, null, req.ip);
        return null;
      }
      await tx.q('update admins set failed = 0, locked_until = null, last_sign_in_at = now(), totp_used = greatest(totp_used, $2) where id = $1', [a.id, step]);
      await audit(tx, `admin:${a.id}`, 'sign-in', b.username, {}, null, req.ip);
      return { token: await openSession(tx, { kind: 'admin', adminId: a.id }, 1), role: a.role };
    });
    if (out === 'locked') throw new Fail(429, 'Too many wrong tries. Wait fifteen minutes.');
    if (!out) throw new Fail(401, 'The name, password or code is not right.');
    return out;
  });
};
