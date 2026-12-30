// Online orders, returns, repairs and old phones offered to the shop.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { seller } from '../auth.ts';
import { audit, bad, conflict, Fail, missing, need, once, parse, text } from '../lib/http.ts';
import { imeiOk, int, serialKey } from '../lib/util.ts';
import { shift } from '../books/stock.ts';
import { claim } from '../books/sync.ts';
import { Books, lockShops } from '../books/store.ts';
import { assign, loadBooking, saveBooking, writeReturn, writeShopRecord, type Booking, type Return } from '../market/bookings.ts';
import { post, refundToCustomer, tell } from '../market/money.ts';
import { accept, delivered, loadShipment, refuse, sellUnits, shopCopy, step, lineSum, type OrderRow, type Shipment } from '../market/shipments.ts';
import { anotherCan, dropOrder, oldPhoneTaken, placeExchange, sellers } from '../market/exchange.ts';
import { actions } from './act.ts';

async function mine(tx: Tx, shopId: string, id: string): Promise<{ s: Shipment; order: OrderRow }> {
  const hit = await loadShipment(tx, id);
  if (!hit || hit.s.shop_id !== shopId) throw missing('This order was not found.');
  return hit;
}

/** Money back for a return, and the sale undone in the books. */
export async function finishReturn(books: Books, r: Return, restock: boolean) {
  const tx = books.tx;
  const { s, order } = (await loadShipment(tx, r.shipment_id))!;
  const returned = lineSum(s.items, 'share');
  // An exchanged phone's refund is more than the cash paid for it: that is still the whole line.
  const part = returned ? Math.min(1, r.amt / returned) : 1;
  // Undo the sale in proportion to what came back.
  const net = Math.round(s.net * part);
  const fee = Math.round(s.fee * part);
  await post(tx, r.id, 'Return', books.actor, [
    { account: 'Due to shops', party: s.shop_id, debit: net },
    { account: 'Fee income', debit: fee },
    { account: 'Discounts given', credit: net + fee - r.amt },
    { account: 'Customer money', party: `user:${r.user_id}`, credit: r.amt },
  ]);
  const online = order.payment !== 'cod' ? Math.max(0, order.total - order.wallet_used - Math.floor(order.coins_used / 10)) : 0;
  await refundToCustomer(tx, r.user_id, r.amt, r.refund_to, r.id, order.id, online);
  if (restock) {
    const units = (await books.where('units', 'order', s.id)).filter((u) => u.st === 'sold');
    for (const u of units.slice(0, r.qty)) {
      await books.follow('units', u.id, { st: 'check', order: '', soldAt: 0 });
      await claim(tx, books.shopId, { ...u, st: 'check' });
    }
    // Tracked pieces go back to checking first; the rest go straight back on the shelf.
    let left = r.qty - units.slice(0, r.qty).length;
    for (const l of s.items) {
      const n = Math.min(left, l.qty);
      if (n > 0) await shift(books, l.itemId, n);
      left -= n;
    }
  }
  // What the shop is shown, and what it is owed, now leave out what came back.
  if (part >= 1) await tx.q("update shipments set st = 'back' where id = $1", [s.id]);
  else await tx.q('update shipments set total = total - $2, fee = fee - $3, net = net - $4 where id = $1', [s.id, Math.round(s.total * part), fee, net]);
  const now = (await loadShipment(tx, s.id))!;
  await shopCopy(books, now.s, now.order);
  await tx.q("update orders set st = 'returned' where id = $1 and not exists (select 1 from shipments where order_id = $1 and st not in ('back','off'))", [order.id]);
  await tx.q("update returns set st = 'done' where id = $1", [r.id]);
  await writeReturn(books, { ...r, st: 'done' });
  await tell(tx, r.user_id, 'Refund sent', `₹${r.amt} for ${r.name} is on its way back to you.`, `/returns/${order.id}/track`);
  await audit(tx, books.actor, 'refund', r.id, { amt: r.amt }, books.shopId);
}

async function myReturn(tx: Tx, shopId: string, id: string): Promise<Return> {
  const r = await tx.one<Return>('select * from returns where id = $1 and shop_id = $2 for update', [id, shopId]);
  if (!r) throw missing('This return was not found.');
  return r;
}

/** A repair action may name the booking (RP-318) or the job card opened for it. */
async function myBooking(books: Books, id: string, kind: 'repair' | 'trade'): Promise<Booking> {
  let ref = id, card = '';
  if (!/^(RP|SL|EX)-/.test(id)) {
    card = id;
    const job = await books.get('jobs', id);
    ref = String(job?.ask ?? '') || (await books.tx.one<{ id: string }>('select id from bookings where shop_id = $1 and job_id = $2', [books.shopId, id]))?.id || '';
  }
  const b = ref ? await loadBooking(books.tx, ref) : undefined;
  if (!b || b.shop_id !== books.shopId || (kind === 'repair') !== (b.kind === 'repair')) throw missing('This request is no longer with your shop.');
  // A job card made after the customer's yes is noted on the request the first time it is used.
  if (kind === 'repair' && card) b.job_id ||= card;
  return b;
}
const stillOpen = (b: Booking) => {
  if (['cancelled', 'no', 'done', 'back'].includes(b.st)) throw conflict('This request is already closed.');
};

async function update(books: Books, b: Booking) {
  await saveBooking(books.tx, b);
  await writeShopRecord(books, b);
}

/** The shop passes: the request leaves its list and moves to another. */
async function pass(books: Books, b: Booking, why: string) {
  await dropOrder(books.tx, books.ctx, b, 'The shop can no longer take the old phone.');
  await books.remove(b.kind === 'repair' ? 'asks' : 'leads', b.id);
  b.tried = [...new Set([...b.tried, books.shopId])];
  b.why = why;
  b.offer = null;
  b.stage = 0;
  b.job_id = '';
  await saveBooking(books.tx, b);
  await assign(books.tx, books.ctx, b);
}

export const workRoutes: Routes = (app, ctx) => {
  const action = actions(app, ctx);
  const none = z.object({}).loose();
  const why = z.object({ why: text(200).default('') });
  const orders = { perm: 'orders' as const };

  action('orders/:id/accept', orders, none, async ({ books, id, tx }) => {
    const { s, order } = await mine(tx, books.shopId, id);
    await accept(books, s, order);
  });
  action('orders/:id/refuse', orders, why, async ({ books, id, tx, body, who }) => {
    const { s, order } = await mine(tx, books.shopId, id);
    await refuse(books, ctx, s, order, body.why);
    // "Out of stock" also empties the shelf, so the same thing is not sold to the next buyer.
    if (body.why === 'Out of stock') {
      for (const l of s.items) {
        await tx.q('update stock_items set qty = reserved where shop_id = $1 and item_id = $2', [books.shopId, l.itemId]);
        if (await books.get('items', l.itemId)) await books.touch('items', l.itemId);
      }
    }
    await audit(tx, who.label, 'order-refused', id, { why: body.why }, who.shopId);
  });
  action('orders/:id/pack', orders, z.object({ units: z.array(z.string().max(64)).max(30).default([]) }).loose(), async ({ books, id, tx, body }) => {
    const { s, order } = await mine(tx, books.shopId, id);
    if (s.st !== 'packing') throw conflict('Accept the order first.');
    s.carrier = { ...s.carrier, units: body.units };
    await step(books, s, order, 'packed', s.carrier);
  });
  action('orders/:id/send', { perm: ['orders', 'deliver'] }, z.object({
    by: z.enum(['Own rider', 'Ayodhya Telecom rider', 'Courier']), rider: text(60).default(''), phone: text(20).default(''), awb: text(60).default(''), units: z.array(z.string().max(64)).max(30).default([]),
  }), async ({ books, id, tx, body }) => {
    const { s, order } = await mine(tx, books.shopId, id);
    if (s.st !== 'packing' && s.st !== 'packed') throw conflict('This order is not ready to be sent.');
    if (body.by === 'Courier' && !body.awb) throw bad('Write the tracking number.');
    await sellUnits(books, s, body.units.length ? body.units : (s.carrier.units as string[] | undefined));
    await step(books, s, order, 'way', { by: body.by, rider: body.rider, phone: body.phone, awb: body.awb, at: Date.now() });
    // The customer sees who is coming, never the shop.
    await tell(tx, order.user_id, 'On the way', `${order.id} has left. Keep your delivery code ready: ${order.code}.`, '/track');
  });

  // The code is checked and counted on its own, so wrong guesses are remembered even though the call fails.
  app.post('/vendor/orders/:id/deliver', async (req) => {
    const who = await seller(ctx, req, { perm: ['orders', 'deliver'] });
    const { code } = parse(z.object({ code: z.string().regex(/^\d{4}$/, 'The code has 4 digits.') }), req.body);
    const id = (req.params as { id: string }).id;
    const verdict = await ctx.db.tx(async (tx) => {
      const s = await tx.one<{ code_tries: number; code: string; st: string }>('select s.code_tries, o.code, s.st from shipments s join orders o on o.id = s.order_id where s.id = $1 and s.shop_id = $2 for update of s', [id, who.shopId]);
      if (!s) return 'none';
      if (s.st === 'done') return s.code === code ? 'ok' : 'wrong';
      if (s.code_tries >= 5) return 'locked';
      if (s.code === code) return 'ok';
      await tx.q('update shipments set code_tries = code_tries + 1 where id = $1', [id]);
      return 'wrong';
    });
    if (verdict === 'none') throw missing('This order was not found.');
    if (verdict === 'locked') throw new Fail(429, 'Too many wrong codes. Call Ayodhya Telecom to finish this delivery.');
    if (verdict === 'wrong') throw bad('That code is not right. Ask the customer to open the order in their app.');
    return once(ctx.db, req, `shop:${who.shopId}`, async (tx) => {
      await lockShops(tx, [who.shopId]);
      const books = new Books(tx, ctx, who.shopId, who.label);
      const { s, order } = await mine(tx, who.shopId, id);
      if (s.st !== 'way') throw conflict(s.st === 'done' ? 'This order is already delivered.' : 'Send the order out first.');
      await delivered(books, s, order);
      return books.changes({ owner: who.kind === 'vendor', staffId: who.staffId, can: (p) => who.can(p) });
    });
  });

  /* ---------- returns ---------- */
  action('returns/:id/answer', orders, z.object({ ok: z.boolean(), why: text(200).default('') }), async ({ books, id, tx, body }) => {
    const r = await myReturn(tx, books.shopId, id);
    if (r.st !== 'ask') throw conflict('This return was already answered.');
    r.st = body.ok ? 'coming' : 'team';
    r.reply = body.why;
    await tx.q('update returns set st = $2, reply = $3 where id = $1', [id, r.st, r.reply]);
    await writeReturn(books, r);
    await tell(tx, r.user_id, body.ok ? 'Return accepted' : 'We are looking at your return', body.ok ? `A rider will collect ${r.name}.` : 'Ayodhya Telecom will decide and tell you.', `/returns/${r.order_id}/track`);
  });
  action('returns/:id/got', orders, none, async ({ books, id, tx }) => {
    const r = await myReturn(tx, books.shopId, id);
    if (r.st !== 'coming') throw conflict('This return is not on its way to you.');
    r.st = 'check';
    await tx.q("update returns set st = 'check' where id = $1", [id]);
    await writeReturn(books, r);
  });
  action('returns/:id/check', orders, z.object({ ok: z.boolean() }), async ({ books, id, tx, body }) => {
    const r = await myReturn(tx, books.shopId, id);
    if (r.st !== 'check') throw conflict('Receive the item first.');
    if (body.ok) return finishReturn(books, r, true);
    r.st = 'team';
    await tx.q("update returns set st = 'team' where id = $1", [id]);
    await writeReturn(books, r);
  });

  /* ---------- repairs ---------- */
  const jobs = { perm: 'jobs' as const };
  action('repairs/:id/accept', jobs, z.object({ job: need(64) }), async ({ books, id, body, tx }) => {
    const b = await myBooking(books, id, 'repair');
    if (b.st !== 'new') throw conflict(b.st === 'yes' ? 'This repair was already taken.' : 'This request is no longer open.');
    b.st = 'yes';
    b.stage = 1;
    b.job_id = body.job;
    await update(books, b);
    await tell(tx, b.user_id, 'Repair accepted', `${b.id}: a technician is assigned.`, '/repair');
  });
  action('repairs/:id/quote', jobs, z.object({ price: z.number().int().min(1).max(500_000), why: need(200) }), async ({ books, id, body, tx }) => {
    const b = await myBooking(books, id, 'repair');
    stillOpen(b);
    if (b.stage >= 5) throw conflict('The repair has already started.');
    b.st = 'quote';
    b.stage = 3;
    b.offer = body.price;
    b.why = body.why;
    await update(books, b);
    await tell(tx, b.user_id, 'New repair quote', `${b.id}: ₹${body.price}. ${body.why} Please say yes or no.`, '/repair');
  });
  action('repairs/:id/refuse', jobs, why, async ({ books, id, body }) => {
    const b = await myBooking(books, id, 'repair');
    if (b.st !== 'new' && b.st !== 'quote') throw conflict('You already took this repair. Use "give back" instead.');
    await pass(books, b, body.why);
  });
  action('repairs/:id/stage', jobs, z.object({ stage: z.number().int().min(1).max(6) }), async ({ books, id, body }) => {
    const b = await myBooking(books, id, 'repair');
    stillOpen(b);
    if (b.st === 'new') throw conflict('Accept the repair first.');
    if (b.st === 'quote' && body.stage > 3) throw conflict('The customer has not agreed to the new price yet.');
    b.stage = body.stage;
    await update(books, b);
  });
  action('repairs/:id/done', { perm: ['jobs', 'deliver'] }, z.object({ paid: z.number().int().min(0).max(1_000_000) }), async ({ books, id, body, tx }) => {
    const b = await myBooking(books, id, 'repair');
    stillOpen(b);
    if (b.st !== 'yes') throw conflict('The customer has not agreed yet.');
    b.st = 'done';
    b.stage = 7;
    b.offer = body.paid || (b.offer ?? b.quote);
    await update(books, b);
    // The shop takes the money itself; its fee for an online job comes out of the next payout.
    const shop = (await tx.one<{ fee_pct: number }>('select fee_pct from shops where id = $1', [books.shopId]))!;
    const fee = Math.round((b.offer * shop.fee_pct) / 100);
    await post(tx, b.id, 'Repair fee', books.actor, [
      { account: 'Due to shops', party: books.shopId, debit: fee },
      { account: 'Fee income', credit: fee },
    ]);
    await tx.q("update bookings set details = details || jsonb_build_object('fee', $2::int) where id = $1", [b.id, fee]);
    await tell(tx, b.user_id, 'Repair complete', `${b.id} is done. Thank you.`, '/repair');
  });
  action('repairs/:id/back', { perm: ['jobs', 'deliver'] }, why, async ({ books, id, body, tx }) => {
    const b = await myBooking(books, id, 'repair');
    stillOpen(b);
    b.st = 'back';
    b.why = body.why;
    await update(books, b);
    await tell(tx, b.user_id, 'Phone coming back', `${b.id}: ${body.why || 'The repair could not be done.'}`, '/repair');
  });

  /* ---------- old phones ---------- */
  const stock = { perm: 'stock' as const };
  action('leads/:id/accept', stock, z.object({ offer: z.number().int().min(1).max(1_000_000), why: text(200).default('') }), async ({ books, id, body, tx }) => {
    const b = await myBooking(books, id, 'trade');
    // An exchange may be repriced at the door, so an agreed one can take a different offer.
    const again = b.kind === 'exchange' && b.st === 'yes' && body.offer !== (b.offer ?? b.quote);
    if (b.st !== 'new' && !again) throw conflict('This offer was already answered.');
    if (body.offer < b.quote && !body.why) throw bad('Say why the price is lower.');
    if (again) await dropOrder(tx, ctx, b, 'The price of the old phone changed.');
    // The same shop takes the old phone and hands over the new one.
    if (b.kind === 'exchange') {
      const able = await sellers(tx, b);
      if (!able.includes(books.shopId) && (await anotherCan(tx, b, able))) throw conflict(`Put ${b.details.newName} on sale at ₹${b.details.newPrice} or less to take this exchange, or refuse it to pass it on.`);
    }
    // A different price waits for the customer's yes.
    b.st = body.offer === b.quote ? 'yes' : 'quote';
    b.stage = body.offer === b.quote ? 2 : 3;
    b.offer = body.offer;
    b.why = body.why;
    if (b.kind === 'exchange' && b.st === 'yes' && !(await placeExchange(tx, ctx, b))) return;
    await update(books, b);
    await tell(tx, b.user_id, b.st === 'yes' ? 'Pickup confirmed' : 'Your price changed', b.st === 'yes' ? `${b.id}: a rider will come in your slot.` : `${b.id}: ₹${body.offer}. ${body.why} Please say yes or no.`, '/sell');
  });
  action('leads/:id/refuse', stock, why, async ({ books, id, body }) => {
    const b = await myBooking(books, id, 'trade');
    stillOpen(b);
    await pass(books, b, body.why);
  });
  action('leads/:id/bought', stock, z.object({ paid: z.number().int().min(1).max(1_000_000), imei: z.string().max(20), old: z.string().max(64).default('') }).loose(), async ({ books, id, body, tx, who }) => {
    const b = await myBooking(books, id, 'trade');
    if (b.st !== 'yes') throw conflict(b.st === 'quote' ? 'The customer has not agreed to your price yet.' : 'Accept this offer first.');
    const imei = serialKey(body.imei);
    if (!imeiOk(imei)) throw bad('That IMEI is not right. Dial *#06# to see it.');
    if (await tx.one('select 1 from stolen_imeis where imei = $1', [imei])) throw conflict('This phone is reported lost or stolen. Do not buy it.');
    if (b.kind === 'exchange' && b.order_id) {
      const agreed = b.offer ?? b.quote;
      if (body.paid !== agreed) throw conflict(`This exchange was agreed at ₹${agreed}. If the phone is different, send a new price first.`);
      await oldPhoneTaken(books, b, agreed);
    }
    b.st = 'done';
    b.offer = body.paid;
    b.job_id = body.old;
    b.details = { ...b.details, imei };
    await tx.q('update bookings set details = $2 where id = $1', [b.id, JSON.stringify(b.details)]);
    await update(books, b);
    await audit(tx, who.label, 'phone-bought', b.id, { paid: int(body.paid), imei: imei.slice(-4) }, who.shopId);
    await tell(tx, b.user_id, 'Phone collected', b.details.oldTaken ? `${b.id}: ₹${body.paid} is taken off your new phone.` : `${b.id}: ₹${body.paid}.`, '/sell');
  });
};
