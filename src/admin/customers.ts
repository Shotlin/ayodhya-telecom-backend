// Customers: who they are, their wallet, bags left behind, and messages from the team.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import { audit, bad, conflict, missing, need, parse, text } from '../lib/http.ts';
import type { J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { liveOffers } from '../market/catalog.ts';
import { moveMoney, post, tell } from '../market/money.ts';
import { bestOffer, withOptions } from '../market/pricing.ts';
import type { Tx } from '../db.ts';
import { bosses, Filter, listQuery, page, param, support, tools } from './list.ts';

const USER = `select u.id, u.name, u.phone, u.email, u.wallet, u.coins, u.blocked, u.created_at as "createdAt", o.orders, o.spent, o."lastOrderAt"
  from users u left join lateral (select count(*)::int as orders, coalesce(sum(total) filter (where st = 'delivered'), 0)::int as spent, max(created_at) as "lastOrderAt" from orders where user_id = u.id and st <> 'cancelled') o on true`;

/** Names and today's prices for what is in bags. */
async function bagLines(tx: Tx, bags: Record<string, number>[]): Promise<J[][]> {
  const ids = [...new Set(bags.flatMap((b) => Object.keys(b).map((k) => k.split('@')[0])))];
  const products = new Map((await tx.q<{ id: string; name: string }>('select id, name from products where id = any($1)', [ids])).map((p) => [p.id, p.name]));
  const offers = await liveOffers(tx, ids);
  return bags.map((b) => Object.entries(b).map(([key, qty]) => {
    const [pid, ...opts] = key.split('@');
    const best = bestOffer(offers.filter((o) => o.productId === pid));
    const name = products.get(pid) ?? pid;
    const now = best ? withOptions({ name, price: best.price, mrp: best.mrp }, opts) : { name, price: 0 };
    return { productId: pid, name: now.name, qty, price: now.price };
  }));
}

export const customerRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const { read, change } = tools(app, ctx);

  read('users', support, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter()
      .when(q.q, "u.phone = ? or u.name ilike '%' || ? || '%' or u.email ilike '%' || ? || '%'", q.q, q.q, q.q)
      .when(q.st === 'active', 'not u.blocked').when(q.st === 'blocked', 'u.blocked')
      .days('u.created_at', q);
    return page(db, `${USER} {where}`, f, 'id desc', q);
  });

  read('users/:id', support, async (req, who) => {
    const u = await db.one(`${USER} where u.id = $1`, [Number(param(req)) || 0]);
    if (!u) throw missing('This customer was not found.');
    const addresses = await db.q('select id, tag, line, area, pin from addresses where user_id = $1 and not deleted order by created_at', [u.id]);
    const txns = await db.q('select id, kind, amount, title, ref, at from money_txns where user_id = $1 order by id desc limit 100', [u.id]);
    const counts = await db.one(
      `select (select count(*)::int from orders where user_id = $1) as orders, (select count(*)::int from bookings where user_id = $1) as bookings, (select count(*)::int from returns where user_id = $1) as returns,
              (select count(*)::int from reviews where user_id = $1) as reviews, (select count(*)::int from wishlist where user_id = $1) as wishlist`,
      [u.id],
    );
    const bag = (await db.one<{ items: Record<string, number> }>('select items from bags where user_id = $1', [u.id]))?.items ?? {};
    await audit(db, who.label, 'customer-viewed', String(u.id), {}, null, req.ip);
    return { ...u, addresses, txns, counts, bag: (await bagLines(db, [bag]))[0] };
  });

  change('post', 'users/:id/wallet', bosses, z.object({ kind: z.enum(['wallet', 'coins']), amount: z.number().int().min(-100_000).max(100_000).refine((n) => n !== 0, 'Write an amount.'), why: need(200) }), async ({ tx, who, body, req }) => {
    const u = await tx.one<{ id: number; wallet: number; coins: number }>("select id, wallet, coins from users where id = $1 and phone not like 'deleted:%' for update", [Number(param(req)) || 0]);
    if (!u) throw missing('This customer was not found.');
    if (u[body.kind] + body.amount < 0) throw conflict(body.kind === 'wallet' ? `The wallet holds only ₹${u.wallet}.` : `There are only ${u.coins} coins.`);
    await moveMoney(tx, u.id, body.kind, body.amount, body.why, 'TEAM');
    // Coins are a promise, not money, until they are used on an order.
    if (body.kind === 'wallet') {
      await post(tx, `TEAM-${u.id}`, 'Wallet changed by the team', who.label, [
        { account: 'Goodwill', debit: body.amount },
        { account: 'Customer wallets', party: `user:${u.id}`, credit: body.amount },
      ]);
    }
    const what = body.kind === 'wallet' ? `₹${Math.abs(body.amount)} ${body.amount > 0 ? 'added to' : 'taken from'} your wallet` : `${Math.abs(body.amount)} coins ${body.amount > 0 ? 'added' : 'removed'}`;
    await tell(tx, u.id, what, body.why, '/wallet');
  }, { once: true });

  read('wallet/txns', support, async (req) => {
    const q = parse(listQuery.extend({ kind: z.enum(['', 'wallet', 'coins']).default('') }), req.query);
    const f = new Filter()
      .when(q.kind, 't.kind = ?', q.kind)
      .when(q.q, "u.phone = ? or u.name ilike '%' || ? || '%' or t.ref = ? or t.title ilike '%' || ? || '%'", q.q, q.q, q.q, q.q)
      .days('t.at', q);
    const out = await page(db, 'select t.id, t.user_id as "userId", u.name as customer, u.phone, t.kind, t.amount, t.title, t.ref, t.at from money_txns t join users u on u.id = t.user_id {where}', f, 'id desc', q);
    return { ...out, totals: await db.one('select coalesce(sum(wallet), 0)::bigint as "balanceAll", coalesce(sum(coins), 0)::bigint as "coinsAll" from users') };
  });

  /* ---------- bags left behind ---------- */
  read('carts', support, async (req) => {
    const q = parse(listQuery.extend({ idleHours: z.coerce.number().int().min(0).max(8760).default(24) }), req.query);
    const f = new Filter().add("b.items <> '{}' and not u.blocked").add('b.updated_at < now() - make_interval(hours => ?)', q.idleHours).when(q.q, "u.phone = ? or u.name ilike '%' || ? || '%'", q.q, q.q);
    const out = await page(db, 'select b.user_id as "userId", u.name as customer, u.phone, b.items, b.updated_at as "updatedAt", b.team_reminded_at as "remindedAt" from bags b join users u on u.id = b.user_id {where}', f, '"updatedAt" desc, "userId"', q);
    const lines = await bagLines(db, out.items.map((r) => r.items as Record<string, number>));
    return { ...out, items: out.items.map((r, i) => ({ ...r, items: lines[i], value: lines[i].reduce((a, l) => a + Number(l.price) * Number(l.qty), 0) })) };
  });

  change('post', 'carts/:userId/remind', bosses, z.object({}).loose(), async ({ tx, req }) => {
    const id = Number(param(req, 'userId')) || 0;
    const bag = await tx.one<{ lately: boolean }>("select coalesce(team_reminded_at > now() - interval '1 day', false) as lately from bags where user_id = $1 and items <> '{}' for update", [id]);
    if (!bag) throw missing('This customer has nothing waiting in the bag.');
    if (bag.lately) throw conflict('A reminder was already sent today.');
    await tx.q('update bags set team_reminded_at = now() where user_id = $1', [id]);
    await tell(tx, id, 'Still thinking?', 'Items are waiting in your bag.', '/cart');
  });

  /* ---------- messages ---------- */
  change('post', 'messages', bosses, z.object({ to: z.enum(['customers', 'shops', 'customer', 'shop']), id: z.union([z.string().max(40), z.number().int()]).optional(), title: need(80), body: need(500), go: text(80).default('') }), async ({ tx, who, body }) => {
    const id = String(body.id ?? '');
    if ((body.to === 'customer' || body.to === 'shop') && !id) throw bad('Choose who to send it to.');
    let sent = 0;
    if (body.to === 'customers' || body.to === 'customer') {
      const whom = `from users where not blocked and phone not like 'deleted:%' and ($4::bigint is null or id = $4)`;
      const args = [body.title, body.body, body.go, body.to === 'customer' ? Number(id) || 0 : null];
      sent = (await tx.q(`insert into notifications (user_id, t, d, go) select id, $1, $2, $3 ${whom} returning id`, args)).length;
      await tx.q(`insert into push_outbox (to_kind, to_id, title, body, go) select 'user', id::text, $1, $2, $3 ${whom}`, args);
    } else {
      const shops = (await tx.q<{ id: string }>("select id from shops where st = 'approved' and ($1 = '' or id = $1) order by id", [body.to === 'shop' ? id : ''])).map((s) => s.id);
      await lockShops(tx, shops);
      for (const shopId of shops) await new Books(tx, ctx, shopId, who.label).note(body.title, body.body, 'ic_help', body.go || '/');
      sent = shops.length;
    }
    if (!sent) throw missing('There is nobody to send this to.');
    await tx.q('insert into messages (to_kind, to_id, title, body, go, sent, sent_by) values ($1,$2,$3,$4,$5,$6,$7)', [body.to, id, body.title, body.body, body.go, sent, who.label]);
    return { ok: true, sent };
  }, { once: true });

  read('messages', bosses, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.q, "m.title ilike '%' || ? || '%' or m.body ilike '%' || ? || '%'", q.q, q.q).days('m.at', q);
    return page(db, `select m.id, m.to_kind as "to", m.to_id as "toId", m.title, m.body, m.sent, a.username as by, m.at from messages m left join admins a on m.sent_by = 'admin:' || a.id {where}`, f, 'id desc', q);
  });
};
