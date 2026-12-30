// The signed-in customer's own things: profile, addresses, wishlist, bag, wallet, messages, reviews.
import { z } from 'zod';
import { anyone, customer } from '../auth.ts';
import type { Routes } from '../context.ts';
import { audit, bad, conflict, idText, missing, need, once, parse, text } from '../lib/http.ts';
import { clock, dayName, hidePhones, mobileOk, phone10, type J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import type { ShipLine } from './shipments.ts';
import { rateProduct } from './catalog.ts';

const address = z.object({
  tag: need(30),
  line: need(160),
  area: need(80),
  pin: z.string().regex(/^\d{6}$/, 'Write the 6-digit PIN code.').or(z.literal('')).default(''),
  name: text(60).default(''),
  contact: z.string().max(20).transform(phone10).refine((v) => !v || mobileOk(v), 'Write a 10-digit phone number.').default(''),
  // Where the pin was put on the map, if it was.
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).refine((a) => (a.lat === undefined) === (a.lng === undefined), 'Send both lat and lng, or neither.');
type AddressRow = { id: string; tag: string; line: string; area: string; pin: string; extra: J };
const addressOut = (a: AddressRow) => ({ id: a.id, tag: a.tag, line: a.line, area: a.area, pin: a.pin, name: a.extra.name ?? '', contact: a.extra.contact ?? '', ...(a.extra.lat === undefined ? {} : { lat: a.extra.lat, lng: a.extra.lng }), out: false });

const ago = (at: Date) => {
  const min = Math.floor((Date.now() - at.getTime()) / 60_000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.floor(min / 60)} h ago`;
  return dayName(at.getTime());
};

export const accountRoutes: Routes = (app, ctx) => {
  const { db } = ctx;

  app.get('/me', async (req) => {
    const me = await customer(ctx, req);
    return db.one('select id, phone, name, email, wallet, coins from users where id = $1', [me.userId]);
  });
  app.put('/me', async (req) => {
    const me = await customer(ctx, req);
    const b = parse(z.object({ name: text(60).default(''), email: z.email('Check the email address.').max(120).or(z.literal('')).default('') }), req.body);
    return db.one('update users set name = $2, email = $3 where id = $1 returning id, phone, name, email, wallet, coins', [me.userId, b.name, b.email]);
  });

  // "Download or delete your data" is promised in the app's privacy page.
  app.get('/me/data', async (req) => {
    const me = await customer(ctx, req);
    const [profile, addresses, orders, bookings, txns] = await Promise.all([
      db.one('select phone, name, email, wallet, coins, created_at from users where id = $1', [me.userId]),
      db.q('select tag, line, area, pin, extra from addresses where user_id = $1 and not deleted', [me.userId]),
      db.q('select id, st, items, total, payment, created_at from orders where user_id = $1 order by created_at', [me.userId]),
      db.q('select id, kind, st, details, quote, created_at from bookings where user_id = $1 order by created_at', [me.userId]),
      db.q('select kind, amount, title, at from money_txns where user_id = $1 order by id', [me.userId]),
    ]);
    return { profile, addresses, orders, bookings, transactions: txns };
  });
  app.delete('/me', async (req, reply) => {
    const me = await customer(ctx, req);
    await db.tx(async (tx) => {
      const busy = await tx.one("select 1 from orders where user_id = $1 and st in ('live','paying') union all select 1 from bookings where user_id = $1 and st not in ('done','back','cancelled','no') union all select 1 from returns where user_id = $1 and st not in ('done','no')", [me.userId]);
      if (busy) throw conflict('Finish or cancel your open orders first.');
      const u = await tx.one<{ wallet: number }>('select wallet from users where id = $1 for update', [me.userId]);
      if (u!.wallet > 0) throw conflict('Use the money in your wallet before closing the account.');
      // Bills and the ledger must be kept by law; the person is taken off them.
      await tx.q("update users set phone = 'deleted:' || id, name = '', email = '', coins = 0 where id = $1", [me.userId]);
      await tx.q("update addresses set line = '', area = '', pin = '', extra = '{}', deleted = true where user_id = $1", [me.userId]);
      await tx.q("update orders set address = '{}' where user_id = $1", [me.userId]);
      await tx.q('update bookings set secret_enc = null where user_id = $1', [me.userId]);
      for (const sql of ['delete from wishlist where user_id = $1', 'delete from bags where user_id = $1', 'delete from notifications where user_id = $1', 'delete from sessions where user_id = $1']) await tx.q(sql, [me.userId]);
      await audit(tx, me.label, 'account-closed');
    });
    return reply.code(200).send();
  });

  app.get('/addresses', async (req) => {
    const me = await customer(ctx, req);
    return (await db.q<AddressRow>('select * from addresses where user_id = $1 and not deleted order by created_at, id', [me.userId])).map(addressOut);
  });
  app.post('/addresses', async (req) => {
    const me = await customer(ctx, req);
    const b = parse(address, req.body);
    return once(db, req, me.label, async (tx) => {
      const n = await tx.one<{ n: number }>('select count(*)::int as n from addresses where user_id = $1 and not deleted', [me.userId]);
      if (n!.n >= 10) throw conflict('You can keep up to 10 addresses.');
      const id = `ad${(await tx.one<{ n: number }>("select nextval('address_no') as n"))!.n}`;
      const row = await tx.one<AddressRow>('insert into addresses (id, user_id, tag, line, area, pin, extra) values ($1,$2,$3,$4,$5,$6,$7) returning *', [id, me.userId, b.tag, b.line, b.area, b.pin, JSON.stringify({ name: b.name, contact: b.contact, lat: b.lat, lng: b.lng })]);
      return addressOut(row!);
    });
  });
  app.put('/addresses/:id', async (req) => {
    const me = await customer(ctx, req);
    const b = parse(address, req.body);
    const row = await db.one<AddressRow>('update addresses set tag=$3, line=$4, area=$5, pin=$6, extra=$7 where id=$1 and user_id=$2 and not deleted returning *', [(req.params as { id: string }).id, me.userId, b.tag, b.line, b.area, b.pin, JSON.stringify({ name: b.name, contact: b.contact, lat: b.lat, lng: b.lng })]);
    if (!row) throw missing('This address was not found.');
    return addressOut(row);
  });
  app.delete('/addresses/:id', async (req, reply) => {
    const me = await customer(ctx, req);
    await db.q('update addresses set deleted = true where id = $1 and user_id = $2', [(req.params as { id: string }).id, me.userId]);
    return reply.code(200).send();
  });

  app.get('/wishlist', async (req) => {
    const me = await customer(ctx, req);
    return (await db.q<{ product_id: string }>('select product_id from wishlist where user_id = $1 order by created_at', [me.userId])).map((r) => r.product_id);
  });
  app.put('/wishlist/:pid', async (req, reply) => {
    const me = await customer(ctx, req);
    const pid = parse(idText, (req.params as { pid: string }).pid);
    if (!(await db.one('select 1 from products where id = $1', [pid.split('@')[0]]))) throw missing('This product is not available.');
    await db.q('insert into wishlist (user_id, product_id) select $1, $2 where (select count(*) from wishlist where user_id = $1) < 200 on conflict do nothing', [me.userId, pid]);
    return reply.code(200).send();
  });
  app.delete('/wishlist/:pid', async (req, reply) => {
    const me = await customer(ctx, req);
    await db.q('delete from wishlist where user_id = $1 and product_id = $2', [me.userId, (req.params as { pid: string }).pid]);
    return reply.code(200).send();
  });

  app.get('/bag', async (req) => {
    const me = await customer(ctx, req);
    return { items: (await db.one<{ items: J }>('select items from bags where user_id = $1', [me.userId]))?.items ?? {} };
  });
  app.put('/bag', async (req, reply) => {
    const me = await customer(ctx, req);
    const b = parse(z.object({ items: z.record(z.string().max(80), z.number().int().min(1).max(10)).refine((v) => Object.keys(v).length <= 30, 'Your bag is too large.') }), req.body);
    await db.q('insert into bags (user_id, items) values ($1,$2) on conflict (user_id) do update set items = excluded.items, updated_at = now(), reminded_at = null', [me.userId, JSON.stringify(b.items)]);
    return reply.code(200).send();
  });

  app.get('/wallet', async (req) => {
    const me = await customer(ctx, req);
    const u = await db.one<{ wallet: number; coins: number }>('select wallet, coins from users where id = $1', [me.userId]);
    const txns = await db.q<{ title: string; amount: number; at: Date }>("select title, amount, at from money_txns where user_id = $1 and kind = 'wallet' order by id desc limit 50", [me.userId]);
    return { balance: u!.wallet, coins: u!.coins, txns: txns.map((t) => ({ t: t.title, a: t.amount, d: `${dayName(t.at.getTime())}, ${clock(t.at.getTime())}` })) };
  });

  app.get('/notifications', async (req) => {
    const me = await customer(ctx, req);
    const rows = await db.q<{ t: string; d: string; go: string; unread: boolean; at: Date }>('select t, d, go, unread, at from notifications where user_id = $1 order by id desc limit 50', [me.userId]);
    return rows.map((r) => ({ t: r.t, d: r.d, ago: ago(r.at), go: r.go, unread: r.unread ? 1 : 0 }));
  });
  app.post('/notifications/read', async (req, reply) => {
    const me = await customer(ctx, req);
    await db.q('update notifications set unread = false where user_id = $1', [me.userId]);
    return reply.code(200).send();
  });

  // Push messages: the app (customer or vendor) registers its device.
  app.post('/devices', async (req, reply) => {
    const who = await anyone(ctx, req);
    const b = parse(z.object({ token: need(300) }), req.body);
    if (who.kind === 'admin') throw bad('Admins do not receive push messages.');
    const [kind, id] = who.kind === 'customer' ? ['user', String(who.userId)] : ['shop', who.shopId];
    await db.q('insert into devices (token, to_kind, to_id) values ($1,$2,$3) on conflict (token) do update set to_kind = excluded.to_kind, to_id = excluded.to_id, updated_at = now()', [b.token, kind, id]);
    return reply.code(200).send();
  });

  app.post('/reviews', async (req) => {
    const me = await customer(ctx, req);
    const b = parse(z.object({ order: idText, product: z.string().max(80), stars: z.number().int().min(1).max(5), text: text(600).default('') }), req.body);
    return once(db, req, me.label, async (tx) => {
      const ships = await tx.q<{ shop_id: string; items: ShipLine[] }>("select s.shop_id, s.items from shipments s join orders o on o.id = s.order_id where o.id = $1 and o.user_id = $2 and s.st = 'done'", [b.order, me.userId]);
      const hit = ships.flatMap((s) => s.items.map((l) => ({ ...l, shopId: s.shop_id }))).find((l) => l.pid === b.product || l.product === b.product);
      if (!hit) throw conflict('You can rate an item after it is delivered.');
      await lockShops(tx, [hit.shopId]);
      const id = `RV-${(await tx.one<{ n: number }>("select nextval('review_no') as n"))!.n}`;
      const made = await tx.one('insert into reviews (id, shop_id, user_id, order_id, product_id, stars, about, body) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (user_id, order_id, product_id) do nothing returning id', [id, hit.shopId, me.userId, b.order, hit.product, b.stars, hit.name, hidePhones(b.text)]);
      if (!made) throw conflict('You have already rated this.');
      const books = new Books(tx, ctx, hit.shopId, me.label);
      await books.put('reviews', id, { stars: b.stars, about: hit.name, text: hidePhones(b.text), reply: '' });
      await books.note('New review', `${b.stars} stars for ${hit.name}.`, 'ic_reviews', '/reviews');
      await rateProduct(tx, hit.product);
      return { ok: true, id };
    });
  });
};
