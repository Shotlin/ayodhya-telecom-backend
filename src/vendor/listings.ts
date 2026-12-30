// What a shop puts in front of customers: listings, old phones, auctions, boosts, coupons,
// reminders, replies, help tickets and community questions.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { audit, bad, conflict, idText, missing, need, text } from '../lib/http.ts';
import { hidePhones, int, type J } from '../lib/util.ts';
import { loadFile, saveFile } from '../files.ts';
import { describeItem } from '../books/stock.ts';
import type { Books } from '../books/store.ts';
import { closeAuction, writeAuction, type AuctionRow } from '../market/auctions.ts';
import { loadBooking, saveBooking, writeShopRecord } from '../market/bookings.ts';
import { tell } from '../market/money.ts';
import { shopOrderChat } from '../market/chat.ts';
import { writeBoost } from '../market/ads.ts';
import { settings } from '../market/settings.ts';
import { actions } from './act.ts';

const rupees = z.coerce.number().int().min(0).max(10_000_000);

/** A shop photo becomes public only when it is put on a listing. */
export async function publishPhoto(books: Books, photo: unknown, key: string): Promise<string> {
  if (!photo) return '';
  const data = await loadFile(books.ctx, books.tx, `shop:${books.shopId}`, String(photo)) ?? await loadFile(books.ctx, books.tx, `shop:${books.shopId}`, `${String(photo)}.jpg`);
  if (!data) return '';
  await saveFile(books.ctx, books.tx, 'public', `${key}.jpg`, data);
  return `/media/${key}.jpg`;
}

export async function openRequest(tx: Tx, shopId: string, itemId: string, kind: 'new' | 'used', data: J) {
  await tx.q(
    `insert into listing_requests (shop_id, item_id, kind, data) values ($1,$2,$3,$4)
     on conflict (shop_id, item_id, kind) where st = 'review' do update set data = excluded.data, created_at = now()`,
    [shopId, itemId, kind, JSON.stringify(data)],
  );
}

export const listingRoutes: Routes = (app, ctx) => {
  const action = actions(app, ctx);
  const stock = { perm: 'stock' as const };
  const money = { perm: 'money' as const };
  const none = z.object({}).loose();

  action('listings', stock, z.object({
    id: idText, name: need(120), spec: text(200).default(''), cat: z.enum(['mobile', 'accessories', 'electronics', 'parts']), kind: text(20).default(''), code: text(60).default(''),
    price: rupees.min(1, 'Set a selling price.'), mrp: rupees.default(0), cost: rupees.default(0), pid: text(40).default(''), img: text(80).default(''), photo: text(80).default(''), sub: text(40).default(''),
  }).loose(), async ({ books, body, tx }) => {
    const item = { ...(body as J), mrp: Math.max(body.mrp, body.price) };
    await describeItem(tx, books.shopId, item);
    const offer = await tx.one<{ st: string; product_id: string }>('select st, product_id from offers where shop_id = $1 and item_id = $2', [books.shopId, body.id]);
    const product = body.pid ? await tx.one<{ id: string }>("select id from products where id = $1 and st = 'live'", [body.pid]) : undefined;
    if (body.pid && !product) throw missing('That product is not in the shared list any more.');
    if (product && offer?.st !== 'rejected') {
      // A product from the shared list was already checked once, so it goes live at once.
      await tx.q(
        `insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ($1,$2,$3,$4,$5,$6,'live')
         on conflict (shop_id, item_id) do update set product_id = excluded.product_id, price = excluded.price, mrp = excluded.mrp, st = 'live', why = '', updated_at = now()`,
        [`${product.id}-${(await tx.one<{ node: string }>('select node from shops where id = $1', [books.shopId]))!.node}-${body.id}`.slice(0, 80), product.id, books.shopId, body.id, body.price, item.mrp],
      );
    } else if (!offer || offer.st === 'rejected') {
      await openRequest(tx, books.shopId, body.id, 'new', item);
    }
    if (await books.get('items', body.id)) await books.touch('items', body.id);
  });

  action('listings/:id/state', stock, z.object({ st: z.enum(['live', 'off']) }), async ({ books, id, body, tx }) => {
    const offer = await tx.one<{ st: string }>('select st from offers where shop_id = $1 and item_id = $2', [books.shopId, id]);
    const held = body.st === 'live' && (await tx.one<{ why: string }>('select why from offer_holds where shop_id = $1 and item_id = $2', [books.shopId, id]));
    if (held) throw conflict(`Ayodhya Telecom stopped this listing: ${held.why}`);
    if (!offer) throw conflict('This is waiting for approval and is not online yet.');
    if (offer.st === 'review' || offer.st === 'rejected') throw conflict('This is waiting for approval.');
    await tx.q('update offers set st = $3, updated_at = now() where shop_id = $1 and item_id = $2', [books.shopId, id, body.st]);
    if (await books.get('items', id)) await books.touch('items', id);
  });

  action('listings/:id/remove', stock, none, async ({ books, id, tx }) => {
    await tx.q('delete from offers where shop_id = $1 and item_id = $2', [books.shopId, id]);
    await tx.q("update listing_requests set st = 'gone' where shop_id = $1 and item_id = $2 and st = 'review'", [books.shopId, id]);
    if (await books.get('items', id)) await books.touch('items', id);
  });

  /* ---------- old phones offered online: always checked by the team ---------- */
  action('used', stock, z.object({
    id: idText, price: rupees.min(1, 'Set a selling price.'), ram: text(20).default(''), color: text(30).default(''), health: z.coerce.number().int().min(0).max(100).default(0), Condition: text(30).default(''), Warranty: text(30).default(''),
  }).loose(), async ({ books, body, tx }) => {
    const old = await books.get('olds', body.id);
    if (old && old.st === 'sold') throw conflict('This phone is already sold.');
    await openRequest(tx, books.shopId, body.id, 'used', { ...old, ...(body as J) });
  });
  action('used/:id/hide', stock, none, async ({ books, id, tx }) => {
    await tx.q("update listing_requests set st = 'gone' where shop_id = $1 and item_id = $2 and kind = 'used'", [books.shopId, id]);
    const o = await tx.one<{ product_id: string }>('delete from offers where shop_id = $1 and item_id = $2 returning product_id', [books.shopId, id]);
    if (o) await tx.q("update products set st = 'hidden' where id = $1 and st = 'used'", [o.product_id]);
    await books.follow('olds', id, { pub: '' });
  });

  /* ---------- auctions ---------- */
  action('auctions', stock, z.object({
    old: idText, start: rupees.min(1), reserve: rupees.min(1), buyNow: rupees.default(0), hours: z.coerce.number().int().min(1).max(72),
  }).loose(), async ({ books, body, tx, who }) => {
    const old = await books.get('olds', body.old);
    if (!old || old.st !== 'stock') throw conflict('That phone is not in your old-phone stock. Sync and try again.');
    if (body.reserve < body.start) throw bad('The lowest price to sell cannot be under the starting price.');
    if (body.buyNow && body.buyNow <= body.reserve) throw bad('The buy-now price must be above the lowest price to sell.');
    if (await tx.one("select 1 from auctions where shop_id = $1 and old_id = $2 and st in ('on','won')", [books.shopId, body.old])) throw conflict('This phone is already in an auction.');
    if (await tx.one('select 1 from offers where shop_id = $1 and item_id = $2', [books.shopId, body.old])) throw conflict('Take it off the online shop first.');
    const id = `au${(await tx.one<{ n: number }>("select nextval('auction_no') + 8 as n"))!.n}`;
    const pid = `x-${id}`;
    const img = String(old.img || 'phone_blue');
    const grade = [old.cond, old.health ? `${old.health}% battery` : ''].filter(Boolean).join(' · ') || 'Good';
    await tx.q("insert into products (id, cat, sub, name, img, spec, st, extra) values ($1,'mobile','Used',$2,$3,$4,'auction',$5)", [pid, old.name, img, grade, JSON.stringify({ photo: await publishPhoto(books, (old.photos as string[] | undefined)?.[0], pid) })]);
    await describeItem(tx, books.shopId, { id: body.old, name: old.name, kind: 'used', cat: 'mobile', cost: int(old.buy), price: body.start });
    await tx.q('update stock_items set qty = greatest(qty, 1) where shop_id = $1 and item_id = $2', [books.shopId, body.old]);
    const a = (await tx.one<AuctionRow>(
      "insert into auctions (id, shop_id, old_id, product_id, name, img, grade, start, reserve, buy_now, end_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(hours => $11)) returning *",
      [id, books.shopId, body.old, pid, old.name, img, grade, body.start, body.reserve, body.buyNow, body.hours],
    ))!;
    await writeAuction(books, a);
    await audit(tx, who.label, 'auction-start', id, { start: body.start, reserve: body.reserve }, who.shopId);
  });
  action('auctions/:id/stop', stock, none, async ({ books, id, tx, who }) => {
    const a = await tx.one<AuctionRow>('select * from auctions where id = $1 and shop_id = $2 for update', [id, books.shopId]);
    if (!a) throw missing('This auction was not found.');
    if (a.st !== 'on') throw conflict('This auction has already ended.');
    if (a.bids && a.bid >= a.reserve) throw conflict('Bids have reached your price. The auction must run to its end.');
    await closeAuction(tx, ctx, a, 'off');
    await audit(tx, who.label, 'auction-stop', id, {}, who.shopId);
  });

  /* ---------- boosts and coupons ---------- */
  const oneEach = async (tx: Tx, shopId: string, itemId: string, id: string) => {
    if (await tx.one('select 1 from boosts where shop_id = $1 and item_id = $2 and active and id <> $3', [shopId, itemId, id])) throw conflict('This product is already boosted.');
  };
  action('boosts', money, z.object({ id: idText, item: idText, day: rupees.max(100_000) }), async ({ books, body, tx, who }) => {
    const { boostMinPerDay } = await settings(tx);
    if (body.day < boostMinPerDay) throw bad(`At least ₹${boostMinPerDay} a day.`);
    const stopped = await tx.one<{ held_why: string }>('select held_why from boosts where shop_id = $1 and id = $2 and held', [books.shopId, body.id]);
    if (stopped) throw conflict(`Ayodhya Telecom stopped this boost: ${stopped.held_why}`);
    if (!(await tx.one("select 1 from offers where shop_id = $1 and item_id = $2 and st = 'live'", [books.shopId, body.item]))) throw conflict('Put this product on sale online first.');
    await oneEach(tx, books.shopId, body.item, body.id);
    // Sending the same id again changes the product or the limit; what it has counted is kept.
    await tx.q(
      `insert into boosts (shop_id, id, item_id, day_cap) values ($1,$2,$3,$4) on conflict (shop_id, id) do update set item_id = excluded.item_id, day_cap = excluded.day_cap, active = true`,
      [books.shopId, body.id, body.item, body.day],
    );
    await writeBoost(books, body.id);
    await audit(tx, who.label, 'boost', body.id, { day: body.day }, who.shopId);
  });
  action('boosts/:id', money, z.object({ on: z.boolean() }), async ({ books, id, body, tx }) => {
    const b = await tx.one<{ item_id: string; held: boolean; held_why: string }>('select item_id, held, held_why from boosts where shop_id = $1 and id = $2 for update', [books.shopId, id]);
    if (!b) throw missing('This boost was not found.');
    if (body.on && b.held) throw conflict(`Ayodhya Telecom stopped this boost: ${b.held_why}`);
    if (body.on) await oneEach(tx, books.shopId, b.item_id, id);
    await tx.q('update boosts set active = $3 where shop_id = $1 and id = $2', [books.shopId, id, body.on]);
    await writeBoost(books, id);
  });
  action('coupons', money, z.object({
    id: idText, code: z.string().transform((s) => s.trim().toUpperCase()).refine((s) => /^[A-Z0-9]{4,12}$/.test(s), 'Use 4 to 12 letters and numbers.'),
    off: z.coerce.number().int().min(1).max(50), min: rupees.default(0), days: z.coerce.number().int().min(1).max(90),
  }).loose(), async ({ books, body, tx, who }) => {
    const made = await tx.one(
      `insert into coupons (code, shop_id, t, d, pct, min, rule, ends_at) values ($1,$2,$3,$4,$5,$6,'percent', now() + make_interval(days => $7)) on conflict (code) do nothing returning ends_at`,
      [body.code, books.shopId, `${body.off}% off`, `Above ₹${body.min}`, body.off, body.min, body.days],
    );
    if (!made) throw conflict('That code is taken. Choose another.');
    await books.put('coupons', body.id, { code: body.code, off: body.off, min: body.min, till: (made as { ends_at: Date }).ends_at.getTime(), on: true, used: 0 });
    await audit(tx, who.label, 'coupon', body.code, { off: body.off }, who.shopId);
  });
  action('coupons/:id', money, z.object({ on: z.boolean() }), async ({ books, id, body, tx }) => {
    const c = await books.get('coupons', id);
    if (!c) throw missing('This coupon was not found.');
    const row = await tx.one<{ used: number }>('update coupons set active = $3 where code = $1 and shop_id = $2 returning used', [c.code, books.shopId, body.on]);
    await books.patch('coupons', id, { on: body.on, used: row?.used ?? c.used });
  });

  // A nudge about a bag left behind. The shop never learns whose it is.
  action('carts/:id/remind', { perm: ['orders', 'sell'] }, z.object({ off: z.coerce.number().int().min(0).max(20).default(0) }), async ({ books, id, body, tx }) => {
    const c = await books.get('carts', id);
    const row = await tx.one<{ data: J }>("select data from records where shop_id = $1 and book = 'carts' and id = $2 and not deleted", [books.shopId, id]);
    const owner = await tx.one<{ user_id: number }>('select user_id from cart_owners where shop_id = $1 and cart_id = $2', [books.shopId, id]);
    if (!c || !row || !owner) throw missing('This bag is no longer waiting.');
    if (c.st === 'sent') throw conflict('A reminder was already sent.');
    let note = 'Items are waiting in your bag.';
    if (body.off) {
      const code = `BAG${id.replace(/\D/g, '')}X${owner.user_id}`;
      await tx.q(
        `insert into coupons (code, shop_id, user_id, t, d, pct, rule, ends_at) values ($1,$2,$3,$4,'For your waiting bag',$5,'percent', now() + interval '3 days') on conflict (code) do nothing`,
        [code, books.shopId, owner.user_id, `${body.off}% off`, body.off],
      );
      note = `Use ${code} for ${body.off}% off what is waiting in your bag. Valid 3 days.`;
    }
    await tell(tx, owner.user_id, 'Still thinking?', note, '/cart');
    await books.patch('carts', id, { st: 'sent', off: body.off });
  });

  action('reviews/:id/reply', { perm: ['orders', 'sell'] }, z.object({ text: need(500) }), async ({ books, id, body, tx }) => {
    const x = hidePhones(body.text);
    const r = await tx.one<{ user_id: number; about: string }>('update reviews set reply = $3 where id = $1 and shop_id = $2 returning user_id, about', [id, books.shopId, x]);
    if (!r) throw missing('This review was not found.');
    await books.patch('reviews', id, { reply: x });
    await tell(tx, r.user_id, 'Reply to your review', `${r.about}: ${x}`);
  });

  action('chat/:book/:id', { perm: ['orders', 'jobs', 'stock', 'deliver'] }, z.object({ text: need(500) }), async ({ books, id, body, tx, req, who }) => {
    const book = (req.params as { book: string }).book;
    const x = hidePhones(body.text);
    if (book === 'tickets') {
      const hit = await tx.one<{ msgs: J[] }>('update tickets set msgs = msgs || $3::jsonb, st = \'open\', updated_at = now() where shop_id = $1 and id = $2 returning msgs', [books.shopId, id, JSON.stringify([{ me: true, x: body.text, at: Date.now() }])]);
      if (!hit) throw missing('This ticket was not found.');
      await books.patch('tickets', id, { msgs: hit.msgs, st: 'open' });
      return;
    }
    if (book === 'orders') {
      if (!who.can('orders') && !who.can('deliver')) throw conflict('Ask the shop owner to allow this for you.');
      return shopOrderChat(books, id, body.text);
    }
    if (book === 'returns') {
      if (!who.can('orders')) throw conflict('Ask the shop owner to allow this for you.');
      const hit = await tx.one<{ msgs: J[]; user_id: number; order_id: string }>('update returns set msgs = msgs || $3::jsonb where shop_id = $1 and id = $2 returning msgs, user_id, order_id', [books.shopId, id, JSON.stringify([{ me: true, x, at: Date.now() }])]);
      if (!hit) throw missing('This return was not found.');
      await books.patch('returns', id, { msgs: hit.msgs });
      await tell(tx, hit.user_id, 'About your return', x, `/returns/${hit.order_id}/track`);
      return;
    }
    if (book !== 'asks' && book !== 'leads') throw missing();
    if (book === 'asks' ? !who.can('jobs') : !who.can('stock')) throw conflict('Ask the shop owner to allow this for you.');
    const b = await loadBooking(tx, id);
    if (!b || b.shop_id !== books.shopId) throw missing('This request is no longer with your shop.');
    if (b.msgs.length >= 200) throw conflict('This chat is full.');
    b.msgs.push({ by: 'shop', x, at: Date.now() });
    await saveBooking(tx, b);
    await writeShopRecord(books, b);
    await tell(tx, b.user_id, 'New message', `${b.id}: ${x}`, b.kind === 'repair' ? '/repair' : '/sell');
  });

  action('tickets', {}, z.object({ id: idText, title: need(80), text: need(1000) }), async ({ books, body, tx }) => {
    const msgs = [{ me: true, x: body.text, at: Date.now() }];
    const made = await tx.one('insert into tickets (id, shop_id, title, msgs) values ($1,$2,$3,$4) on conflict (shop_id, id) do nothing returning id', [body.id, books.shopId, body.title, JSON.stringify(msgs)]);
    if (made) await books.put('tickets', body.id, { title: body.title, st: 'open', msgs });
  });

  // The question itself travels by sync; this only makes sure it is there.
  action('posts', {}, z.object({ id: idText, x: need(600), tag: text(30).default('') }), async ({ books, body, tx }) => {
    await tx.q('select pg_advisory_xact_lock(727002)');
    const shop = await tx.one<{ area: string }>('select area from shops where id = $1', [books.shopId]);
    const post = { id: body.id, who: `Technician, ${shop?.area || 'Ayodhya'}`, x: hidePhones(body.x), tag: body.tag, at: Date.now(), ans: [] };
    await tx.q("insert into shared (book, id, data, shop_id, rev) values ('posts',$1,$2,$3, nextval('shared_rev')) on conflict (book, id) do nothing", [body.id, JSON.stringify(post), books.shopId]);
  }, { quiet: true });
  action('posts/:id/answer', {}, z.object({ x: need(600) }), async ({ books, id, body, tx }) => {
    await tx.q('select pg_advisory_xact_lock(727002)');
    const shop = await tx.one<{ area: string }>('select area from shops where id = $1', [books.shopId]);
    const answer = { who: `Technician, ${shop?.area || 'Ayodhya'}`, x: hidePhones(body.x), at: Date.now(), ok: false };
    const hit = await tx.one(
      "update shared set data = jsonb_set(data, '{ans}', (data->'ans') || $2::jsonb), rev = nextval('shared_rev') where book = 'posts' and id = $1 and not deleted and jsonb_array_length(data->'ans') < 100 returning id",
      [id, JSON.stringify([answer])],
    );
    if (!hit) throw missing('This question was not found.');
  }, { quiet: true });
};
