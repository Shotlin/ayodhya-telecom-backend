// The team's decisions: shops, papers, listings, content, coupons, stuck orders and returns. The lists are in the files beside this one.
// Roles: owner (everything), admin, approver (shops, papers, listings), support (orders, returns, chats).
import type { FastifyRequest } from 'fastify';
import { approvers, bosses, param, support, tools } from './list.ts';
import { z } from 'zod';
import { admin, type Staffer } from '../auth.ts';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { audit, bad, conflict, idText, missing, need, parse, text } from '../lib/http.ts';
import { imeiOk, int, serialKey, type J } from '../lib/util.ts';
import { loadFile, sendJpeg } from '../files.ts';
import { describeItem } from '../books/stock.ts';
import { Books, lockShops } from '../books/store.ts';
import { assign, bookOf, loadBooking, writeReturn, type Return } from '../market/bookings.ts';
import { sellers } from '../market/exchange.ts';
import { tell } from '../market/money.ts';
import { cancel, delivered, loadShipment } from '../market/shipments.ts';
import { finishReturn } from '../vendor/work.ts';
import { publishPhoto } from '../vendor/listings.ts';

const rupees = z.coerce.number().int().min(0).max(10_000_000);
const nextNo = async (tx: Tx, seq: string) => (await tx.one<{ n: number }>('select nextval($1::regclass) as n', [seq]))!.n;

export const adminRoutes: Routes = (app, ctx) => {
  const { db } = ctx;

  const { change, read } = tools(app, ctx);
  const none = z.object({}).loose();
  const why = z.object({ why: text(300).default('') });

  /* ---------- shops ---------- */
  app.get('/admin/shops/:id/files/:name', async (req, reply) => {
    const who = await admin(ctx, req, approvers);
    const data = await loadFile(ctx, db, `shop:${param(req)}`, param(req, 'name'));
    if (!data) throw missing('This photo was not found.');
    await audit(db, who.label, 'paper-viewed', param(req, 'name'), {}, param(req), req.ip);
    return sendJpeg(reply, data);
  });

  const setShop = async (tx: Tx, who: Staffer, id: string, st: string, reason: string, note: string) => {
    await lockShops(tx, [id]);
    await tx.q(`update shops set st = $2, why = $3, approved_at = case when $2 = 'approved' then coalesce(approved_at, now()) else approved_at end where id = $1`, [id, st, reason]);
    const books = new Books(tx, ctx, id, who.label);
    if (await books.get('shop', 'shop')) await books.touch('shop', 'shop');
    await books.note(note, reason || note, 'ic_shop', '/');
  };
  const shopNow = async (tx: Tx, id: string) => {
    const s = await tx.one<{ st: string }>('select st from shops where id = $1 for no key update', [id]);
    if (!s || s.st === 'none') throw missing('This shop has not applied.');
    return s.st;
  };
  change('post', 'shops/:id/approve', approvers, z.object({ fee: z.number().int().min(0).max(50).optional() }), async ({ tx, who, body, req }) => {
    const st = await shopNow(tx, param(req));
    if (st !== 'review' && st !== 'fix') throw conflict('This shop is not waiting for approval.');
    if (body.fee !== undefined) await tx.q('update shops set fee_pct = $2 where id = $1', [param(req), body.fee]);
    await tx.q("update shop_docs set st = 'ok', why = '' where shop_id = $1 and pic <> ''", [param(req)]);
    await setShop(tx, who, param(req), 'approved', '', 'Your shop is approved');
  });
  change('post', 'shops/:id/fix', approvers, z.object({ why: need(300) }), async ({ tx, who, body, req }) => {
    await shopNow(tx, param(req));
    await setShop(tx, who, param(req), 'fix', body.why, 'Please correct your details');
  });
  change('post', 'shops/:id/suspend', bosses, z.object({ why: need(300) }), async ({ tx, who, body, req }) => {
    await shopNow(tx, param(req));
    await setShop(tx, who, param(req), 'suspended', body.why, 'Your shop is suspended');
    await tx.q('delete from sessions where shop_id = $1', [param(req)]);
  });
  change('post', 'shops/:id/restore', bosses, none, async ({ tx, who, req }) => {
    if ((await shopNow(tx, param(req))) !== 'suspended') throw conflict('This shop is not suspended.');
    await setShop(tx, who, param(req), 'approved', '', 'Your shop is open again');
  });
  change('post', 'shops/:id/close', bosses, none, async ({ tx, who, req }) => {
    await shopNow(tx, param(req));
    const busy = await tx.one("select 1 from shipments where shop_id = $1 and st in ('hold','new','packing','packed','way')", [param(req)]);
    if (busy) throw conflict('This shop still has orders to deliver.');
    await setShop(tx, who, param(req), 'closed', '', 'Your shop is closed');
    await tx.q("update offers set st = 'off' where shop_id = $1", [param(req)]);
    await tx.q('delete from sessions where shop_id = $1', [param(req)]);
  });
  change('post', 'shops/:id/papers', approvers, z.object({ k: need(60), ok: z.boolean(), why: text(200).default('') }), async ({ tx, who, body, req }) => {
    await shopNow(tx, param(req));
    const hit = await tx.one('update shop_docs set st = $3, why = $4 where shop_id = $1 and k = $2 returning k', [param(req), body.k, body.ok ? 'ok' : 'bad', body.ok ? '' : body.why]);
    if (!hit) throw missing('That paper was not sent.');
    await lockShops(tx, [param(req)]);
    const books = new Books(tx, ctx, param(req), who.label);
    if (await books.get('shop', 'shop')) await books.touch('shop', 'shop');
    if (!body.ok) await books.note(`${body.k} needs another photo`, body.why || 'Please send a clearer photo.', 'ic_docs', '/papers');
  });
  change('post', 'shops/:id/fee', bosses, z.object({ fee: z.number().int().min(0).max(50) }), async ({ tx, who, body, req }) => {
    await shopNow(tx, param(req));
    await tx.q('update shops set fee_pct = $2 where id = $1', [param(req), body.fee]);
    const books = new Books(tx, ctx, param(req), who.label);
    if (await books.get('shop', 'shop')) await books.touch('shop', 'shop');
  });

  /* ---------- listings ---------- */
  type Request = { id: number; shop_id: string; item_id: string; kind: 'new' | 'used'; data: J; st: string };
  const openRequest = async (tx: Tx, id: string) => {
    const peek = await tx.one<Request>('select * from listing_requests where id = $1', [Number(id) || 0]);
    if (!peek) throw missing('This request was not found.');
    await lockShops(tx, [peek.shop_id]);
    const r = (await tx.one<Request>('select * from listing_requests where id = $1 for update', [peek.id]))!;
    if (r.st !== 'review') throw conflict('This request was already decided.');
    return r;
  };

  change('post', 'listings/:id/approve', approvers, z.object({
    productId: idText.optional(), name: text(120).optional(), cat: z.enum(['mobile', 'accessories', 'electronics', 'parts']).optional(), sub: text(40).optional(), brand: text(40).optional(), spec: text(200).optional(), eta: z.number().int().min(5).max(10_080).optional(),
  }), async ({ tx, who, body, req }) => {
    const r = await openRequest(tx, param(req));
    const books = new Books(tx, ctx, r.shop_id, who.label);
    const d = r.data;
    const price = int(d.price);
    if (price <= 0) throw conflict('This listing has no price.');
    let pid = r.kind === 'new' ? body.productId : undefined;
    if (pid && !(await tx.one("select 1 from products where id = $1 and st in ('live','hidden')", [pid]))) throw missing('That product was not found.');
    if (r.kind === 'used') {
      const old = await books.get('olds', r.item_id);
      if (!old || old.st !== 'stock') throw conflict('The shop no longer has this phone.');
      pid = `u${await nextNo(tx, 'product_no')}`;
      const spec = [d.Condition ?? old.cond, int(d.health) ? `${int(d.health)}% battery` : '', d.ram, d.color].filter(Boolean).join(' · ');
      const photo = await publishPhoto(books, (old.photos as string[] | undefined)?.[0] ?? (old.pics as J | undefined)?.front ?? (old.pics as J | undefined)?.Front, pid);
      await tx.q("insert into products (id, cat, sub, name, img, spec, st, extra) values ($1,'mobile','Used',$2,$3,$4,'used',$5)", [pid, body.name || String(old.name), String(old.img || 'phone_blue'), spec, JSON.stringify({ photo, warranty: String(d.Warranty ?? '') })]);
      await describeItem(tx, r.shop_id, { id: r.item_id, name: old.name, kind: 'used', cat: 'mobile', cost: int(old.buy), price, mrp: int(d.mrp) });
      await tx.q('update stock_items set qty = greatest(qty, 1) where shop_id = $1 and item_id = $2', [r.shop_id, r.item_id]);
      await books.follow('olds', r.item_id, { pub: 'live' });
    } else if (!pid) {
      pid = `p${await nextNo(tx, 'product_no')}-s`;
      const photo = await publishPhoto(books, d.photo || d.img, pid);
      await tx.q('insert into products (id, cat, sub, name, img, brand, spec, extra) values ($1,$2,$3,$4,$5,$6,$7,$8)', [
        pid, body.cat ?? String(d.cat || 'accessories'), body.sub ?? String(d.sub ?? ''), body.name || String(d.name), String(d.img ?? '').replace(/\.jpg$/, ''), body.brand ?? '', body.spec ?? String(d.spec ?? ''), JSON.stringify(photo ? { photo } : {}),
      ]);
      await describeItem(tx, r.shop_id, { ...d, id: r.item_id });
    }
    await tx.q('delete from offer_holds where shop_id = $1 and item_id = $2', [r.shop_id, r.item_id]);
    const node = (await tx.one<{ node: string }>('select node from shops where id = $1', [r.shop_id]))!.node;
    await tx.q(
      `insert into offers (id, product_id, shop_id, item_id, price, mrp, eta, st) values ($1,$2,$3,$4,$5,$6,$7,'live')
       on conflict (shop_id, item_id) do update set product_id = excluded.product_id, price = excluded.price, mrp = excluded.mrp, eta = excluded.eta, st = 'live', why = '', updated_at = now()`,
      [`${pid}-${node}-${r.item_id}`.slice(0, 80), pid, r.shop_id, r.item_id, price, Math.max(int(d.mrp), price), body.eta ?? 30],
    );
    await tx.q("update listing_requests set st = 'live', product_id = $2 where id = $1", [r.id, pid]);
    if (await books.get('items', r.item_id)) await books.touch('items', r.item_id);
    await books.note('Now online', `${body.name || d.name} is live in the shop.`, 'ic_catalog', '/stock');
    return { ok: true, productId: pid };
  });

  change('post', 'listings/:id/reject', approvers, z.object({ why: need(300) }), async ({ tx, who, body, req }) => {
    const r = await openRequest(tx, param(req));
    await tx.q("update listing_requests set st = 'rejected', why = $2 where id = $1", [r.id, body.why]);
    const books = new Books(tx, ctx, r.shop_id, who.label);
    if (r.kind === 'used') await books.follow('olds', r.item_id, { pub: '' });
    else await books.follow('items', r.item_id, { wst: 'rejected', why: body.why });
    await books.note('Listing not approved', `${r.data.name ?? r.item_id}: ${body.why}`, 'ic_catalog', '/stock');
  });

  /* ---------- catalogue and content ---------- */
  const product = z.object({
    cat: z.enum(['mobile', 'accessories', 'electronics', 'parts']), sub: text(40).default(''), name: need(120), img: text(80).default(''), brand: text(40).default(''), spec: text(200).default(''),
    extra: z.record(z.string(), z.unknown()).default({}), sort: z.number().int().default(100_000), st: z.enum(['live', 'hidden']).default('live'),
  });
  change('put', 'products/:id', bosses, product, async ({ tx, body: p, req }) => {
    const id = parse(idText, param(req));
    await tx.q(
      `insert into products (id, cat, sub, name, img, brand, spec, extra, sort, st) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (id) do update set cat=$2, sub=$3, name=$4, img=$5, brand=$6, spec=$7, extra=$8, sort=$9, st=$10`,
      [id, p.cat, p.sub, p.name, p.img, p.brand, p.spec, JSON.stringify(p.extra), p.sort, p.st],
    );
  });
  const CONTENT = ['store', 'modules', 'brands', 'bankOffers', 'kits', 'promos', 'tutorials', 'repairStages', 'shop', 'banners', 'sellBrands', 'baseValue', 'repairs', 'trust', 'houseShop'] as const;
  read('content/:k', bosses, async (req) => (await db.one<{ data: unknown }>('select data from content where k = $1', [param(req, 'k')]))?.data);
  const amount = z.number().int().min(0).max(10_000_000);
  const priced = {
    store: z.object({ milestones: z.array(z.object({ at: amount, off: amount }).loose().refine((m) => m.off <= m.at)).max(10).optional() }).loose(),
    repairs: z.array(z.object({ id: z.string().min(1).max(40), n: z.string().min(1).max(80), p: amount }).loose()).min(1).max(60),
    baseValue: z.record(z.string(), amount),
    sellBrands: z.record(z.string(), z.array(z.string().max(80)).max(200)),
  };
  change('put', 'content/:k', bosses, z.object({ data: z.unknown() }), async ({ tx, body, req }) => {
    const k = param(req, 'k');
    if (!(CONTENT as readonly string[]).includes(k)) throw missing('There is no such content.');
    if (body.data === undefined || body.data === null) throw bad('Send the content as "data".');
    // Money is worked out from these, so a half-saved form must not reach the till.
    const shape = priced[k as keyof typeof priced];
    if (shape && !shape.safeParse(body.data).success) throw bad('Some values are missing or are not whole amounts. Nothing was saved.');
    await tx.q('insert into content (k, data) values ($1,$2) on conflict (k) do update set data = excluded.data, updated_at = now()', [k, JSON.stringify(body.data)]);
  });
  change('post', 'coupons', bosses, z.object({
    code: z.string().transform((s) => s.trim().toUpperCase()).refine((s) => /^[A-Z0-9]{4,12}$/.test(s), 'Use 4 to 12 letters and numbers.'),
    t: need(60), d: text(120).default(''), save: rupees.default(0), min: rupees.default(0), rule: z.enum(['flat', 'accessories10', 'firstPhone', 'combo']).default('flat'), firstOnly: z.boolean().default(false), days: z.number().int().min(1).max(365).optional(),
  }), async ({ tx, body: c }) => {
    const made = await tx.one(
      `insert into coupons (code, t, d, save, min, rule, first_only, ends_at) values ($1,$2,$3,$4,$5,$6,$7, case when $8::int is null then null else now() + make_interval(days => $8) end) on conflict do nothing returning code`,
      [c.code, c.t, c.d, c.save, c.min, c.rule, c.firstOnly, c.days ?? null],
    );
    if (!made) throw conflict('That code is taken.');
  });
  change('post', 'coupons/:code', bosses, z.object({ active: z.boolean() }), async ({ tx, body, req }) => {
    if (!(await tx.one('update coupons set active = $2 where code = $1 returning code', [param(req, 'code'), body.active]))) throw missing('This coupon was not found.');
  });

  /* ---------- orders that need a person ---------- */
  const shipment = async (tx: Tx, who: Staffer, id: string) => {
    const peek = await tx.one<{ shop_id: string }>('select shop_id from shipments where id = $1', [id]);
    if (!peek) throw missing('This order was not found.');
    await lockShops(tx, [peek.shop_id]);
    const hit = (await loadShipment(tx, id))!;
    return { ...hit, books: new Books(tx, ctx, peek.shop_id, who.label) };
  };
  change('post', 'shipments/:id/delivered', support, z.object({ why: need(300) }), async ({ tx, who, req }) => {
    const { s, order, books } = await shipment(tx, who, param(req));
    if (s.st !== 'way') throw conflict('This order is not on the way.');
    await delivered(books, s, order);
  });
  change('post', 'shipments/:id/cancel', support, z.object({ why: need(300) }), async ({ tx, who, body, req }) => {
    const { s, order, books } = await shipment(tx, who, param(req));
    if (!['new', 'packing', 'packed', 'way'].includes(s.st)) throw conflict('This order can no longer be cancelled.');
    await cancel(books, ctx, s, order, body.why);
  });
  change('post', 'shipments/:id/unlock-code', support, none, async ({ tx, req }) => {
    if (!(await tx.one("update shipments set code_tries = 0 where id = $1 and st = 'way' returning id", [param(req)]))) throw missing('This order is not on the way.');
  });

  /* ---------- returns the shop passed to the team ---------- */
  change('post', 'returns/:id/decide', support, z.object({ ok: z.boolean(), why: text(300).default(''), restock: z.boolean().default(false) }), async ({ tx, who, body, req }) => {
    const peek = await tx.one<{ shop_id: string }>('select shop_id from returns where id = $1', [param(req)]);
    if (!peek) throw missing('This return was not found.');
    await lockShops(tx, [peek.shop_id]);
    const r = (await tx.one<Return>('select * from returns where id = $1 for update', [param(req)]))!;
    if (r.st === 'done' || r.st === 'no') throw conflict('This return is already closed.');
    const books = new Books(tx, ctx, r.shop_id, who.label);
    if (body.ok) return finishReturn(books, r, body.restock);
    r.st = 'no';
    r.reply = body.why;
    await tx.q("update returns set st = 'no', reply = $2 where id = $1", [r.id, r.reply]);
    await writeReturn(books, r);
    await tell(tx, r.user_id, 'Return not accepted', body.why || `${r.name} cannot be returned.`, `/returns/${r.order_id}/track`);
  });

  /* ---------- bookings the system could not place ---------- */
  change('post', 'bookings/:id/assign', support, z.object({ shopId: idText }), async ({ tx, who, body, req }) => {
    const peek = await tx.one<{ shop_id: string | null }>('select shop_id from bookings where id = $1', [param(req)]);
    if (!peek) throw missing('This booking was not found.');
    await lockShops(tx, [body.shopId, ...(peek.shop_id ? [peek.shop_id] : [])]);
    const b = (await loadBooking(tx, param(req)))!;
    if (b.kind === 'business') throw conflict('Business enquiries stay with the team.');
    if (!['new', 'quote'].includes(b.st)) throw conflict('This booking is already being handled.');
    if (!(await tx.one("select 1 from shops where id = $1 and st = 'approved'", [body.shopId]))) throw missing('That shop is not live.');
    if (b.kind === 'exchange' && !(await sellers(tx, b)).includes(body.shopId)) throw conflict('That shop does not have the new phone at the price the customer saw.');
    if (b.shop_id && b.shop_id !== body.shopId) await new Books(tx, ctx, b.shop_id, who.label).remove(bookOf(b), b.id);
    b.offer = null;
    b.stage = 0;
    await tx.q('update bookings set offer = null, stage = 0 where id = $1', [b.id]);
    await assign(tx, ctx, b, body.shopId);
  });

  /* ---------- help, safety, customers ---------- */
  change('post', 'tickets/:shopId/:id/reply', support, z.object({ text: need(1000), close: z.boolean().default(false) }), async ({ tx, who, body, req }) => {
    const shopId = param(req, 'shopId');
    await lockShops(tx, [shopId]);
    const st = body.close ? 'closed' : 'open';
    const hit = await tx.one<{ msgs: J[] }>('update tickets set msgs = msgs || $3::jsonb, st = $4, updated_at = now() where shop_id = $1 and id = $2 returning msgs', [shopId, param(req), JSON.stringify([{ me: false, x: body.text, at: Date.now() }]), st]);
    if (!hit) throw missing('This ticket was not found.');
    const books = new Books(tx, ctx, shopId, who.label);
    await books.patch('tickets', param(req), { msgs: hit.msgs, st });
    await books.note('Reply from Ayodhya Telecom', body.text.slice(0, 120), 'ic_help', '/help');
  });
  change('post', 'stolen-imeis', support, z.object({ imei: z.string().max(20), note: text(200).default('') }), async ({ tx, body }) => {
    const imei = serialKey(body.imei);
    if (!imeiOk(imei)) throw bad('That IMEI is not right.');
    await tx.q('insert into stolen_imeis (imei, note) values ($1,$2) on conflict (imei) do update set note = excluded.note', [imei, body.note]);
  });
  change('delete', 'stolen-imeis/:imei', support, none, async ({ tx, req }) => {
    await tx.q('delete from stolen_imeis where imei = $1', [param(req, 'imei')]);
  });
  change('post', 'users/:id/block', bosses, z.object({ blocked: z.boolean(), why: need(300) }), async ({ tx, body, req }) => {
    const id = Number(param(req)) || 0;
    if (!(await tx.one('update users set blocked = $2 where id = $1 returning id', [id, body.blocked]))) throw missing('This customer was not found.');
    if (body.blocked) await tx.q('delete from sessions where user_id = $1', [id]);
  });
  change('post', 'logout-everyone/:shopId', bosses, why, async ({ tx, req }) => {
    await tx.q('delete from sessions where shop_id = $1', [param(req, 'shopId')]);
  });
};
