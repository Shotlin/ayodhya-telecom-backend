// The signed-in team member's own account, and the team (owner only).
import { z } from 'zod';
import { admin } from '../auth.ts';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { audit, bad, conflict, denied, limit, missing, need, parse } from '../lib/http.ts';
import { checkPassword, hashPassword, newTotpSecret, openJson, sealJson, sha256, totpOk } from '../lib/secure.ts';
import { param, tools } from './list.ts';

const roles = z.enum(['owner', 'admin', 'approver', 'support']);
const password = z.string().min(12, 'The password needs at least 12 characters.').max(200);
const otp = z.string().regex(/^\d{6}$/, 'Write the 6 digits from your authenticator.');
const otpUri = (name: string, secret: string) => `otpauth://totp/Ayodhya%20Telecom:${encodeURIComponent(name)}?secret=${secret}&issuer=Ayodhya%20Telecom`;

export const staffRoutes: Routes = (app, ctx) => {
  const { db, config } = ctx;
  const { read } = tools(app, ctx);
  const seal = (secret: string) => sealJson(config.dataKey, secret);

  read('me', undefined, async (_req, who) => {
    const me = (await db.one('select id, username, role, totp_secret_enc is not null as totp, created_at as "createdAt" from admins where id = $1', [who.adminId]))!;
    return { ...me, totpRequired: config.production };
  });

  /* ---------- my own account ---------- */
  /** Runs for the signed-in member, with their row locked and guessing limited. */
  const mine = <S extends z.ZodType>(path: string, schema: S, run: (tx: Tx, a: { id: number; username: string; pass_hash: string; totp_secret_enc: string | null; totp_pending_enc: string | null }, body: z.output<S>, token: string) => Promise<object>) => {
    app.post(`/admin/me/${path}`, async (req) => {
      const who = await admin(ctx, req);
      const body = parse(schema, req.body);
      await limit(db, `me:${who.adminId}`, 15, 900);
      return db.tx(async (tx) => {
        const a = (await tx.one<{ id: number; username: string; pass_hash: string; totp_secret_enc: string | null; totp_pending_enc: string | null }>('select id, username, pass_hash, totp_secret_enc, totp_pending_enc from admins where id = $1 for update', [who.adminId]))!;
        const out = await run(tx, a, body, String(req.headers.authorization).slice(7));
        await audit(tx, who.label, `me-${path.replace('/', '-')}`, a.username, {}, null, req.ip);
        return out;
      });
    });
  };
  const codeFits = (sealed: string, code: string) => totpOk(openJson<string>(config.dataKey, sealed), code);

  mine('password', z.object({ current: need(200), next: password }), async (tx, a, b, token) => {
    if (!(await checkPassword(b.current, a.pass_hash))) throw bad('The current password is not right.');
    await tx.q('update admins set pass_hash = $2 where id = $1', [a.id, await hashPassword(b.next)]);
    await tx.q('delete from sessions where admin_id = $1 and token_hash <> $2', [a.id, sha256(token)]);
    return { ok: true };
  });
  mine('totp/start', z.object({}).loose(), async (tx, a) => {
    // Otherwise a borrowed, signed-in browser could swap in its own authenticator.
    if (a.totp_secret_enc) throw conflict('An authenticator is already set up. The owner can reset it.');
    const secret = newTotpSecret();
    await tx.q('update admins set totp_pending_enc = $2 where id = $1', [a.id, seal(secret)]);
    return { secret, uri: otpUri(a.username, secret) };
  });
  mine('totp/confirm', z.object({ otp }), async (tx, a, b) => {
    if (!a.totp_pending_enc) throw conflict('Start the set-up first.');
    if (!codeFits(a.totp_pending_enc, b.otp)) throw bad('That code is not right.');
    await tx.q('update admins set totp_secret_enc = totp_pending_enc, totp_pending_enc = null where id = $1', [a.id]);
    return { ok: true };
  });
  mine('totp/off', z.object({ password: need(200), otp }), async (tx, a, b) => {
    if (config.production) throw denied('On the live server every team member needs an authenticator.');
    if (!a.totp_secret_enc) throw conflict('There is no authenticator to turn off.');
    if (!(await checkPassword(b.password, a.pass_hash)) || !codeFits(a.totp_secret_enc, b.otp)) throw bad('The password or code is not right.');
    await tx.q('update admins set totp_secret_enc = null, totp_pending_enc = null where id = $1', [a.id]);
    return { ok: true };
  });

  /* ---------- the team ---------- */
  read('staff', [], async () => ({
    items: await db.q('select id, username, role, active, totp_secret_enc is not null as totp, coalesce(locked_until > now(), false) as locked, created_at as "createdAt", last_sign_in_at as "lastSignInAt" from admins order by id'),
  }));

  app.post('/admin/staff', async (req) => {
    const who = await admin(ctx, req, []);
    const b = parse(z.object({ username: z.string().trim().regex(/^[A-Za-z0-9._-]{3,40}$/, 'Use 3 to 40 letters, numbers, dots or dashes.'), password, role: roles }), req.body);
    // The live server signs nobody in without an authenticator, so theirs is made now and shown once.
    const secret = config.production ? newTotpSecret() : null;
    const id = await db.tx(async (tx) => {
      const a = await tx.one<{ id: number }>('insert into admins (username, pass_hash, role, totp_secret_enc) values ($1,$2,$3,$4) on conflict (username) do nothing returning id', [b.username, await hashPassword(b.password), b.role, secret && seal(secret)]);
      if (!a) throw conflict('That name is taken.');
      await audit(tx, who.label, 'team-added', b.username, { role: b.role }, null, req.ip);
      return a.id;
    });
    return { ok: true, id, ...(secret ? { otpauth: otpUri(b.username, secret) } : {}) };
  });

  /** A change to someone else's account. They are signed out, and there is always an owner left. */
  const them = <S extends z.ZodType>(path: string, action: string, schema: S, run: (tx: Tx, a: { id: number; username: string; role: string }, body: z.output<S>, self: boolean) => Promise<{ detail: object; out?: object }>) => {
    app.post(`/admin/staff/:id${path}`, async (req) => {
      const who = await admin(ctx, req, []);
      const id = Number(param(req)) || 0;
      const body = parse(schema, req.body);
      return db.tx(async (tx) => {
        // Two owners cannot demote each other at the same moment.
        await tx.q('select pg_advisory_xact_lock(727002)');
        const a = await tx.one<{ id: number; username: string; role: string }>('select id, username, role from admins where id = $1 for update', [id]);
        if (!a) throw missing('This person was not found.');
        const { detail, out } = await run(tx, a, body, id === who.adminId);
        if (!(await tx.one("select 1 from admins where role = 'owner' and active limit 1"))) throw conflict('There must be at least one owner.');
        await tx.q('delete from sessions where admin_id = $1 and admin_id <> $2', [id, who.adminId]);
        await audit(tx, who.label, action, a.username, detail, null, req.ip);
        return { ok: true, ...out };
      });
    });
  };

  them('', 'team-changed', z.object({ role: roles.optional(), active: z.boolean().optional() }), async (tx, a, b, self) => {
    if (self && (b.active === false || (b.role && b.role !== a.role))) throw conflict('Ask another owner to change your own role.');
    await tx.q('update admins set role = coalesce($2, role), active = coalesce($3, active) where id = $1', [a.id, b.role ?? null, b.active ?? null]);
    if (b.active) await tx.q('update admins set failed = 0, locked_until = null where id = $1', [a.id]);
    return { detail: b as object };
  });
  // Their own needs the current password or authenticator, on their own account page.
  const notSelf = (self: boolean) => {
    if (self) throw conflict('Change your own sign-in on your account page.');
  };
  them('/password', 'team-password', z.object({ password }), async (tx, a, b, self) => {
    notSelf(self);
    await tx.q('update admins set pass_hash = $2, failed = 0, locked_until = null where id = $1', [a.id, await hashPassword(b.password)]);
    return { detail: {} };
  });
  them('/reset-totp', 'team-totp-reset', z.object({}).loose(), async (tx, a, _b, self) => {
    notSelf(self);
    const secret = config.production ? newTotpSecret() : null;
    await tx.q('update admins set totp_secret_enc = $2, totp_pending_enc = null where id = $1', [a.id, secret && seal(secret)]);
    return { detail: {}, out: secret ? { otpauth: otpUri(a.username, secret) } : {} };
  });
};
