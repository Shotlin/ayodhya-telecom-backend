// The day's work as the team sees it: orders, parcels, returns, bookings, tickets, stolen phones.
// The team may see a customer's name and phone. The delivery code never leaves the database.
import { z } from 'zod';
import { admin } from '../auth.ts';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { audit, conflict, missing, need, parse, text } from '../lib/http.ts';
import { openJson } from '../lib/secure.ts';
import { loadFile, sendJpeg } from '../files.ts';
import { Books, lockShops } from '../books/store.ts';
import { bookOf, loadBooking, saveBooking, writeShopRecord, type Booking } from '../market/bookings.ts';
import { dropOrder, sellers } from '../market/exchange.ts';
import { tell } from '../market/money.ts';
import { Filter, listQuery, page, param, support, tally, tools } from './list.ts';

const id40 = z.string().max(40).default('');
const userNo = z.coerce.number().int().min(0).default(0);
/** Lines of a parcel without its cost and share sums. */
const LINES = `(select coalesce(jsonb_agg(jsonb_build_object('productId', l->>'pid', 'name', l->>'name', 'qty', (l->>'qty')::int, 'price', (l->>'price')::int)), '[]') from jsonb_array_elements(s.items) l)`;

export const workRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const { read, change } = tools(app, ctx);

  /* ---------- orders ---------- */
  read('customer-orders', support, async (req) => {
    const q = parse(listQuery.extend({ payment: z.string().max(10).default(''), kind: z.enum(['', 'normal', 'auction', 'exchange']).default(''), shopId: id40, userId: userNo }), req.query);
    const auction = 'o.items->>0 in (select product_id from auctions)';
    const f = new Filter()
      .when(q.q, "o.id ilike '%' || ? || '%' or u.phone = ? or u.name ilike '%' || ? || '%'", q.q, q.q, q.q)
      .when(q.payment, 'o.payment = ?', q.payment)
      .when(q.kind === 'exchange', 'o.swap_id is not null')
      .when(q.kind === 'auction', auction)
      .when(q.kind === 'normal', `o.swap_id is null and not (${auction})`)
      .when(q.shopId, 'exists (select 1 from shipments x where x.order_id = o.id and x.shop_id = ?)', q.shopId)
      .when(q.userId, 'o.user_id = ?', q.userId)
      .days('o.created_at', q);
    const from = 'orders o join users u on u.id = o.user_id';
    const counts = await tally(db, from, 'o.st', f);
    f.when(q.st, 'o.st = ?', q.st);
    const out = await page(db, `select o.id, o.st, o.created_at as "createdAt", o.eta_at as "etaAt", o.user_id as "userId", u.name as customer, u.phone, o.total, o.due, o.payment, o.pay_state as "payState", jsonb_array_length(o.items) as "itemCount",
        (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'st', s.st, 'shopId', s.shop_id, 'shop', sh.name) order by s.id), '[]') from shipments s join shops sh on sh.id = s.shop_id where s.order_id = o.id) as parcels
        from ${from} {where}`, f, '"createdAt" desc, id', q);
    return { ...out, counts };
  });

  read('customer-orders/:id', support, async (req, who) => {
    const o = await db.one(
      `select o.id, o.st, o.created_at as "createdAt", o.delivered_at as "deliveredAt", o.eta_at as "etaAt", o.user_id as "userId", u.name, u.phone, o.address, o.payment, o.pay_state as "payState",
              o.sub, o.bonus, o.combo, o.coupon, o.coupon_off as "couponOff", o.coins_used as "coinsUsed", o.wallet_used as "walletUsed", o.tip, o.total, o.due, o.swap_id as exchange, o.swap_value as "exchangeValue"
         from orders o join users u on u.id = o.user_id where o.id = $1`,
      [param(req)],
    );
    if (!o) return undefined;
    const shipments = await db.q(
      `select s.id, s.st, s.shop_id as "shopId", sh.name as shop, ${LINES} as items, s.total, s.fee, s.net, s.why, s.carrier, s.code_tries as "codeTries", s.created_at as "createdAt", s.done_at as "doneAt", s.msgs
         from shipments s join shops sh on sh.id = s.shop_id where s.order_id = $1 order by s.id`,
      [o.id],
    );
    const returns = await db.q('select id, st, amt from returns where order_id = $1 order by id', [o.id]);
    await audit(db, who.label, 'order-viewed', o.id, {}, null, req.ip);
    const { name, phone, ...rest } = o;
    return { ...rest, customer: { name, phone }, shipments, returns };
  });

  read('orders', support, async (req) => {
    const q = parse(listQuery.extend({ shopId: id40 }), req.query);
    const from = 'shipments s join orders o on o.id = s.order_id join shops sh on sh.id = s.shop_id join users u on u.id = o.user_id';
    const f = new Filter().when(q.q, "s.id ilike '%' || ? || '%' or o.id ilike '%' || ? || '%' or u.phone = ?", q.q, q.q, q.q).when(q.shopId, 's.shop_id = ?', q.shopId).days('s.created_at', q);
    const counts = await tally(db, from, 's.st', f);
    f.when(q.st, 's.st = ?', q.st);
    const out = await page(db, `select s.id, s.order_id as "orderId", s.st, s.total, s.fee, s.net, s.why, s.code_tries as "codeTries", s.created_at as "createdAt", sh.name as shop, o.payment, o.address,
        o.user_id as "userId", u.name as customer, u.phone, ${LINES} as items, s.carrier, s.eta from ${from} {where}`, f, '"createdAt" desc, id', q);
    return { ...out, counts };
  });

  /* ---------- returns ---------- */
  read('returns', support, async (req) => {
    const q = parse(listQuery, req.query);
    const from = 'returns r join shops s on s.id = r.shop_id join orders o on o.id = r.order_id join users u on u.id = r.user_id';
    const f = new Filter().when(q.q, "r.id ilike '%' || ? || '%' or r.order_id ilike '%' || ? || '%' or u.phone = ? or r.name ilike '%' || ? || '%'", q.q, q.q, q.q, q.q).days('r.created_at', q);
    const counts = await tally(db, from, 'r.st', f);
    f.when(q.st !== 'all', 'r.st = ?', q.st || 'team');
    const out = await page(db, `select r.*, s.name as shop, u.name as customer, u.phone, r.refund_to as "refundTo", o.payment, r.created_at as "createdAt" from ${from} {where}`, f, 'created_at desc, id', q);
    return { ...out, counts };
  });

  read('returns/:id', support, async (req) =>
    db.one(
      `select r.*, r.order_id as "orderId", r.shipment_id as "shipmentId", r.user_id as "userId", r.refund_to as "refundTo", r.created_at as "createdAt", s.name as shop, u.name as customer, u.phone, o.payment
         from returns r join shops s on s.id = r.shop_id join orders o on o.id = r.order_id join users u on u.id = r.user_id where r.id = $1`,
      [param(req)],
    ));

  app.get('/admin/users/:userId/files/:name', async (req, reply) => {
    const who = await admin(ctx, req, support);
    const data = await loadFile(ctx, db, `user:${Number(param(req, 'userId')) || 0}`, param(req, 'name'));
    if (!data) throw missing('This photo was not found.');
    await audit(db, who.label, 'customer-photo-viewed', param(req, 'name'), { userId: param(req, 'userId') }, null, req.ip);
    return sendJpeg(reply, data);
  });

  /* ---------- bookings ---------- */
  read('bookings', support, async (req) => {
    const q = parse(listQuery.extend({ kind: z.string().max(10).default(''), unplaced: z.string().max(1).default(''), shopId: id40, userId: userNo }), req.query);
    const from = 'bookings b join users u on u.id = b.user_id left join shops s on s.id = b.shop_id';
    // With nothing asked for, the list is what waits for the team.
    const waiting = !q.kind && !q.st && !q.q && !q.shopId && !q.userId && !q.from && !q.to;
    const filter = (skip: '' | 'st' | 'kind') => {
      const f = new Filter()
        .when(q.q, "b.id ilike '%' || ? || '%' or u.phone = ? or u.name ilike '%' || ? || '%'", q.q, q.q, q.q)
        .when(q.shopId, 'b.shop_id = ?', q.shopId)
        .when(q.userId, 'b.user_id = ?', q.userId)
        .when(q.unplaced === '1' || waiting, "b.shop_id is null and b.st = 'new'")
        .days('b.created_at', q);
      if (skip !== 'kind') f.when(q.kind, 'b.kind = ?', q.kind);
      if (skip !== 'st') f.when(q.st && q.st !== 'all', 'b.st = ?', q.st);
      return f;
    };
    const [counts, kinds] = [await tally(db, from, 'b.st', filter('st')), await tally(db, from, 'b.kind', filter('kind'))];
    const out = await page(db, `select b.id, b.kind, b.st, b.stage, b.details, b.quote, b.offer, b.shop_id as "shopId", b.created_at as "createdAt", b.user_id as "userId", u.name as customer, u.phone, s.name as shop, b.why, b.updated_at as "updatedAt" from ${from} {where}`, filter(''), '"createdAt" desc, id', q);
    return { ...out, counts, kinds };
  });

  read('bookings/:id', support, async (req, who) => {
    const b = await db.one<Booking & { customer: string; phone: string; shop: string | null; updated_at: Date }>(
      'select b.*, u.name as customer, u.phone, s.name as shop from bookings b join users u on u.id = b.user_id left join shops s on s.id = b.shop_id where b.id = $1',
      [param(req)],
    );
    if (!b) return undefined;
    const { secret_enc, ...row } = b;
    const d = b.details;
    const tried = b.tried.length ? await db.q('select id as "shopId", name from shops where id = any($1)', [b.tried]) : [];
    const address = d.addressId ? (await db.one('select tag, line, area, pin from addresses where id = $1 and user_id = $2', [d.addressId, b.user_id])) ?? null : null;
    // Where to pay for an old phone: the owner and admins only, and each look is written down.
    const sees = (who.role === 'owner' || who.role === 'admin') && secret_enc;
    if (sees) await audit(db, who.label, 'payout-details-viewed', b.id, {}, null, req.ip);
    return {
      ...row, userId: b.user_id, shopId: b.shop_id, orderId: b.order_id, createdAt: b.created_at, updatedAt: b.updated_at, photos: Array.isArray(d.photos) ? d.photos : [],
      tried, address, payTo: sees ? openJson(ctx.config.dataKey, secret_enc) : null,
    };
  });

  read('bookings/:id/shops', support, async (req) => {
    const b = await db.one<Booking>('select * from bookings where id = $1', [param(req)]);
    if (!b) return undefined;
    if (b.kind === 'business') return { items: [] };
    // An exchange can only go to a shop that can also hand over the new phone.
    const able = b.kind === 'exchange' ? await sellers(db, b) : null;
    return {
      items: await db.q(
        `select s.id as "shopId", s.name, s.area, s.pin, s.does from shops s where s.st = 'approved' and s.open and exists (select 1 from unnest(s.does) d where d ilike $1)
            and ($2::text[] is null or s.id = any($2)) order by (s.pin = $3) desc, s.name limit 200`,
        [`%${b.kind === 'repair' ? 'repair' : 'old phone'}%`, able, b.details.pin ?? ''],
      ),
    };
  });

  const locked = async (tx: Tx, id: string) => {
    const peek = await tx.one<{ shop_id: string | null }>('select shop_id from bookings where id = $1', [id]);
    if (!peek) throw missing('This booking was not found.');
    if (peek.shop_id) await lockShops(tx, [peek.shop_id]);
    return (await loadBooking(tx, id))!;
  };
  change('post', 'bookings/:id/cancel', support, z.object({ why: need(300) }), async ({ tx, who, body, req }) => {
    const b = await locked(tx, param(req));
    if (b.kind === 'business') throw conflict('Mark a business enquiry as handled instead.');
    if (['done', 'back', 'cancelled', 'no'].includes(b.st) || (b.kind === 'repair' && b.stage >= 5)) throw conflict('This booking can no longer be cancelled.');
    await dropOrder(tx, ctx, b, body.why);
    b.st = 'cancelled';
    b.why = body.why;
    await saveBooking(tx, b);
    if (b.shop_id) {
      const books = new Books(tx, ctx, b.shop_id, who.label);
      if (await books.get(bookOf(b), b.id)) await writeShopRecord(books, b);
      await books.note('Booking cancelled', `${b.details.brand} ${b.details.model}, ${b.id}: ${body.why}`, b.kind === 'repair' ? 'ic_repair' : 'ic_old', '/');
    }
    await tell(tx, b.user_id, 'Booking cancelled', body.why, '/bookings');
  });
  change('post', 'bookings/:id/close', support, z.object({ note: text(300).default('') }), async ({ tx, body, req }) => {
    const b = await locked(tx, param(req));
    if (b.kind !== 'business') throw conflict('Only business enquiries are closed like this.');
    if (b.st !== 'new') throw conflict('This enquiry is already closed.');
    b.st = 'done';
    b.why = body.note;
    await saveBooking(tx, b);
  });

  /* ---------- help and safety ---------- */
  read('tickets', support, async (req) => {
    const q = parse(listQuery, req.query);
    const from = 'tickets t left join shops s on s.id = t.shop_id';
    const f = new Filter().when(q.q, "t.title ilike '%' || ? || '%' or s.name ilike '%' || ? || '%'", q.q, q.q).days('t.updated_at', q);
    const counts = await tally(db, from, 't.st', f);
    f.when(q.st, 't.st = ?', q.st);
    const out = await page(db, `select t.id, t.shop_id as "shopId", s.name as shop, t.title, t.st, t.msgs, t.updated_at as "updatedAt" from ${from} {where}`, f, `(st = 'open') desc, "updatedAt" desc, id`, q);
    return { ...out, counts };
  });

  read('stolen-imeis', support, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.q, "imei like '%' || ? || '%' or note ilike '%' || ? || '%'", q.q, q.q).days('at', q);
    return page(db, 'select imei, note, at from stolen_imeis {where}', f, 'at desc, imei', q);
  });
};

