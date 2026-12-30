// An exchange is one swap: once the old phone's price is agreed, the new phone is ordered with that price
// (and the bonus) taken off. The customer pays the rest at the door, and the new phone is handed over only
// after the old one has been collected.
import type { Ctx } from '../context.ts';
import type { Tx } from '../db.ts';
import { bad, conflict } from '../lib/http.ts';
import { digits4, type J } from '../lib/util.ts';
import { freeStock } from '../books/stock.ts';
import { Books, lockShops } from '../books/store.ts';
import { liveOffers, type LiveOffer } from './catalog.ts';
import { moveMoney, post, tell } from './money.ts';
import { bestOffer, optionAllowed, withOptions } from './pricing.ts';
import { assign, bookOf, loadBooking, saveBooking, writeShopRecord, type Booking } from './bookings.ts';
import { announce, cancel, holdLines, insertShipment, loadShipment, type OrderRow } from './shipments.ts';

/** The new phone as it was asked for (`m2@256@jade`), with every seller's price for exactly that. */
export async function newPhone(tx: Tx, key: string) {
  const [pid, ...opts] = key.split('@').filter((o) => o !== 'x');
  const product = await tx.one<{ id: string; cat: string; name: string; img: string; extra: J }>("select id, cat, name, img, extra from products where id = $1 and st = 'live'", [pid]);
  if (!product) return;
  if (!opts.every((o) => optionAllowed(product, o))) throw bad(`${product.name} does not come like that.`);
  const offers = (await liveOffers(tx, [pid])).filter((o) => o.stock > 0).map((o) => {
    const made = withOptions({ name: product.name, price: o.price, mrp: o.mrp }, opts);
    return { ...o, full: made.price, name: made.name };
  });
  return { product, key: [pid, ...opts].join('@'), offers };
}

/** The price a customer is shown: the same seller checkout would choose. */
export function shownPrice(offers: (LiveOffer & { full: number })[]): number | undefined {
  const best = bestOffer(offers);
  return offers.find((o) => o.id === best?.id)?.full;
}

/** Shops that have the new phone at no more than the price the customer saw. */
export async function sellers(tx: Tx, b: Booking): Promise<string[]> {
  const phone = await newPhone(tx, String(b.details.new));
  return (phone?.offers ?? []).filter((o) => o.full <= Number(b.details.newPrice)).map((o) => o.shopId);
}

/** Whether another shop that buys old phones, and was not asked yet, could do this exchange. */
export async function anotherCan(tx: Tx, b: Booking, able: string[]): Promise<boolean> {
  return !!(await tx.one("select 1 from shops where id = any($1) and not (id = any($2)) and st = 'approved' and open and exists (select 1 from unnest(does) d where d ilike '%old phone%')", [able, [...b.tried, b.shop_id ?? '']]));
}

/** Moves an exchange to a shop that can do both halves; it confirms the old phone's price again. */
async function passOn(tx: Tx, ctx: Ctx, b: Booking) {
  if (b.shop_id) {
    await lockShops(tx, [b.shop_id]);
    await new Books(tx, ctx, b.shop_id, 'system').remove(bookOf(b), b.id);
    b.tried = [...b.tried, b.shop_id];
  }
  Object.assign(b, { st: 'new', stage: 0, offer: null, why: '' });
  await saveBooking(tx, b);
  await assign(tx, ctx, b);
  await tell(tx, b.user_id, 'Your exchange moved', `${b.id}: another shop will confirm your price.`, '/sell');
}

/**
 * Orders the new phone for an agreed exchange, from the shop that collects the old one. The customer keeps
 * the price they saw. If that shop cannot supply it, the exchange moves to one that can; if none can, it is
 * called off and nothing changes hands. False means it did not go ahead and is already saved; on true the
 * caller saves.
 */
export async function placeExchange(tx: Tx, ctx: Ctx, b: Booking): Promise<boolean> {
  if (b.order_id) return true;
  const d = b.details;
  const user = (await tx.one<{ id: number; wallet: number; name: string }>('select id, wallet, name from users where id = $1 for update', [b.user_id]))!;
  const a = await tx.one('select id, tag, line, area, pin, extra from addresses where id = $1 and user_id = $2', [d.addressId ?? '', b.user_id]);
  const phone = await newPhone(tx, String(d.new));
  const mine = (phone?.offers ?? []).filter((o) => o.shopId === b.shop_id && o.full <= Number(d.newPrice));
  const best = bestOffer(mine);
  let pick: (typeof mine)[number] | undefined;
  for (const o of [...mine.filter((x) => x.id === best?.id), ...mine]) {
    await lockShops(tx, [o.shopId]);
    if ((await freeStock(tx, o.shopId, o.itemId)) < 1) continue;
    pick = o;
    break;
  }
  if (a && !pick && (await anotherCan(tx, b, await sellers(tx, b)))) {
    await passOn(tx, ctx, b);
    return false;
  }
  if (!a || !phone || !pick) {
    await callOff(tx, ctx, b, 'The new phone is no longer in stock at the price you saw.');
    await tell(tx, b.user_id, 'Exchange called off', `${b.id}: the new phone is no longer available at that price. Your old phone stays with you; please book again.`, '/sell');
    return false;
  }

  const value = b.offer ?? b.quote;
  const credit = Math.min(pick.full, value + Number(d.bonus));
  const total = pick.full - credit;
  const byWallet = total > 0 && d.payment === 'wallet' && user.wallet >= total;
  // UPI and cash are paid to the rider: nothing is charged while the customer is not looking.
  const payment = total === 0 || byWallet ? 'wallet' : 'cod';
  const due = payment === 'cod' ? total : 0;
  const addr = { id: a.id, tag: a.tag, line: a.line, area: a.area, pin: a.pin, name: a.extra?.name || user.name || '', lat: a.extra?.lat, lng: a.extra?.lng };
  const orderId = `AT-${(await tx.one<{ n: number }>("select nextval('order_no') as n"))!.n}`;
  const order = (await tx.one<OrderRow>(
    `insert into orders (id, user_id, items, sub, total, due, payment, pay_state, wallet_used, address, code, eta_at, swap_id, swap_value)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now() + make_interval(mins => $12), $13, $14) returning *`,
    [orderId, b.user_id, JSON.stringify([phone.key]), pick.full, total, due, payment, due ? 'due' : 'paid', byWallet ? total : 0, JSON.stringify(addr), digits4(), pick.eta, b.id, credit],
  ))!;
  const shop = (await tx.one<{ id: string; fee_pct: number; auto: boolean }>('select id, fee_pct, auto from shops where id = $1', [pick.shopId]))!;
  const cost = (await tx.one<{ cost: number }>('select cost from stock_items where shop_id = $1 and item_id = $2', [pick.shopId, pick.itemId]))?.cost ?? 0;
  const line = { pid: phone.key, product: phone.product.id, itemId: pick.itemId, name: pick.name, img: phone.product.img, price: pick.full, cost, qty: 1, share: total };
  const shipment = await insertShipment(tx, orderId, shop, [line], 0, pick.eta);
  if (!(await holdLines(tx, shipment))) throw conflict('The new phone has just sold out. Please try again.');
  if (byWallet) {
    await moveMoney(tx, b.user_id, 'wallet', -total, `Order ${orderId}`, orderId);
    await post(tx, orderId, 'Order paid', `user:${b.user_id}`, [
      { account: 'Customer wallets', party: `user:${b.user_id}`, debit: total },
      { account: 'Customer money', party: `user:${b.user_id}`, credit: total },
    ]);
  }
  b.order_id = orderId;
  await announce(new Books(tx, ctx, shop.id, `user:${b.user_id}`), shipment, order, shop.auto);
  await tell(tx, b.user_id, 'New phone ordered', `${orderId}: ${pick.name}. ${due ? `Pay ₹${due} at the door. ` : ''}Hand over your old phone and tell the rider the code ${order.code}.`, `/order/${orderId}`);
  return true;
}

/** Takes the new phone's order back, when the price changes or the old phone will not come. */
export async function dropOrder(tx: Tx, ctx: Ctx, b: Booking, why: string) {
  const orderId = b.order_id;
  if (!orderId) return;
  b.order_id = null; // first, so cancelling the parcel does not come back here
  await saveBooking(tx, b);
  const ships = await tx.q<{ id: string; shop_id: string }>("select id, shop_id from shipments where order_id = $1 and st in ('new','packing','packed','way') order by shop_id", [orderId]);
  await lockShops(tx, ships.map((s) => s.shop_id));
  for (const { id, shop_id } of ships) {
    const { s, order } = (await loadShipment(tx, id))!;
    const books = new Books(tx, ctx, shop_id, 'system');
    await cancel(books, ctx, s, order, why);
    await books.note('Order cancelled', `${orderId}: ${why} Keep the new phone on your shelf.`, 'ic_orders', `/order/${id}`);
  }
}

export async function callOff(tx: Tx, ctx: Ctx, b: Booking, why: string) {
  await dropOrder(tx, ctx, b, why);
  b.st = 'cancelled';
  b.why = why;
  await saveBooking(tx, b);
  if (!b.shop_id) return;
  await lockShops(tx, [b.shop_id]);
  const books = new Books(tx, ctx, b.shop_id, 'system');
  await writeShopRecord(books, b);
  await books.note('Exchange called off', `${b.details.brand} ${b.details.model}, ${b.id}: ${why}`, 'ic_old', `/lead/${b.id}`);
}

/**
 * The shop has the old phone. Its agreed value is money that shop owes (it kept a phone without paying
 * for it), which settles the discount given on the new one. Anything over the new phone's price goes to
 * the customer's wallet.
 */
export async function oldPhoneTaken(books: Books, b: Booking, value: number) {
  const tx = books.tx;
  const order = (await tx.one<{ sub: number }>('select sub from orders where id = $1', [b.order_id]))!;
  const extra = Math.max(0, value + Number(b.details.bonus) - order.sub);
  await post(tx, b.id, 'Old phone taken in exchange', books.actor, [
    { account: 'Due to shops', party: books.shopId, debit: value },
    { account: 'Discounts given', credit: value },
  ]);
  if (extra) {
    await moveMoney(tx, b.user_id, 'wallet', extra, 'Exchange balance', b.id);
    await post(tx, b.id, 'Exchange balance to customer', books.actor, [
      { account: 'Discounts given', debit: extra },
      { account: 'Customer wallets', party: `user:${b.user_id}`, credit: extra },
    ]);
  }
  b.details = { ...b.details, oldTaken: true, walletBack: extra };
}

/** The new phone's order was cancelled by the customer, the shops or the team. */
export async function orderGone(tx: Tx, ctx: Ctx, order: OrderRow) {
  const b = await loadBooking(tx, order.swap_id!);
  if (!b || b.order_id !== order.id) return;
  b.order_id = null;
  if (b.st !== 'done') {
    await callOff(tx, ctx, b, 'The order for the new phone was cancelled.');
    return;
  }
  // The old phone is already with a shop, so its value comes back to the customer as wallet money.
  const owed = Math.max(0, (b.offer ?? b.quote) - Number(b.details.walletBack ?? 0));
  if (owed) {
    await moveMoney(tx, b.user_id, 'wallet', owed, 'Your old phone', b.id);
    await post(tx, b.id, 'Old phone value to customer', 'system', [
      { account: 'Discounts given', debit: owed },
      { account: 'Customer wallets', party: `user:${b.user_id}`, credit: owed },
    ]);
    await tell(tx, b.user_id, 'Money added to your wallet', `${b.id}: ₹${owed} for your old phone.`, '/wallet');
  }
  await saveBooking(tx, b);
}
