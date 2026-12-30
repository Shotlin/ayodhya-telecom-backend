// An order travels as one shipment per shop. These are the steps of a shipment, used by checkout,
// the shop's actions and the admin. Callers lock the shop first (lockShops).
import type { Ctx } from '../context.ts';
import type { Tx } from '../db.ts';
import { conflict } from '../lib/http.ts';
import { clock, dayName, istDay, type J } from '../lib/util.ts';
import { giveBack, reserve, take } from '../books/stock.ts';
import { Books, lockShops } from '../books/store.ts';
import { bestOffer } from './pricing.ts';
import { liveOffers } from './catalog.ts';
import { moveMoney, post, refundToCustomer, tell } from './money.ts';
import { orderGone } from './exchange.ts';
import { claim } from '../books/sync.ts';

/** `share` is what the customer pays for the line after all discounts. */
export type ShipLine = { pid: string; product: string; itemId: string; name: string; img: string; price: number; cost: number; qty: number; share: number };
export type Shipment = {
  id: string; order_id: string; shop_id: string; st: string; items: ShipLine[]; total: number; fee: number; shop_discount: number; net: number; eta: number; carrier: J; why: string;
  code_tries: number; tried: string[]; payout_id: string | null; created_at: Date; done_at: Date | null;
};
export type OrderRow = {
  id: string; user_id: number; st: string; items: string[]; sub: number; total: number; due: number; tip: number; coupon: string; coupon_off: number; coins_used: number; wallet_used: number;
  payment: string; pay_state: string; address: J; code: string; eta_at: Date; created_at: Date; delivered_at: Date | null; swap_id: string | null; swap_value: number;
};

export const lineSum = (items: ShipLine[], k: 'share' | 'value') => items.reduce((a, l) => a + (k === 'share' ? l.share : l.price * l.qty), 0);

/** Cash still to be taken at the door for one shipment. */
export function toCollect(order: OrderRow, s: Shipment): number {
  if (order.pay_state !== 'due') return 0;
  return Math.min(order.due, lineSum(s.items, 'share') + order.tip);
}

/** The shop's copy of a shipment. It never carries the customer's number, the delivery code or a street before the shop accepts. */
export async function shopCopy(books: Books, s: Shipment, order: OrderRow) {
  const had = await books.get('orders', s.id);
  const addr = order.address;
  const open = s.st !== 'new' && s.st !== 'off';
  const cod = order.payment === 'cod' && order.pay_state !== 'refunded';
  const collect = cod ? toCollect(order, s) : 0;
  const c = s.carrier;
  await books.put('orders', s.id, {
    ...had, order: s.order_id, items: s.items.map((l) => ({ id: l.itemId, name: l.name, price: l.price, cost: l.cost, qty: l.qty, img: l.img })),
    st: s.st, at: had?.at ?? s.created_at.getTime(), pay: cod ? 'cod' : 'paid', area: [addr.area, addr.pin].filter(Boolean).join(', '),
    addr: open ? [String(addr.name ?? '').split(' ')[0], addr.line, addr.area, addr.pin].filter(Boolean).join(', ') : '',
    // For cash on delivery the app tells the shop to collect `total`, so it is the cash still due.
    total: cod && order.pay_state === 'due' ? collect : s.total, value: s.total, fee: s.fee, discount: s.shop_discount, net: s.net, code: '', why: s.why,
    ...(c.by ? { by: c.by, rider: c.rider ?? '', awb: c.awb ?? '', wayAt: c.at, cash: c.cash ?? 0 } : {}),
    ...(s.done_at ? { doneAt: s.done_at.getTime() } : {}), ...(s.payout_id ? { payout: s.payout_id } : {}),
    // An exchange: the old phone must be collected before this one is handed over.
    ...(order.swap_id ? { swap: order.swap_id, swapValue: order.swap_value } : {}),
  });
}

export async function loadShipment(tx: Tx, id: string): Promise<{ s: Shipment; order: OrderRow } | undefined> {
  const s = await tx.one<Shipment>('select * from shipments where id = $1 for update', [id]);
  if (!s) return;
  const order = (await tx.one<OrderRow>('select * from orders where id = $1 for update', [s.order_id]))!;
  return { s, order };
}

async function setShipment(tx: Tx, s: Shipment, fields: Partial<Pick<Shipment, 'st' | 'why' | 'carrier'>> & { done?: boolean }) {
  Object.assign(s, fields);
  const r = await tx.one<{ done_at: Date | null }>(
    'update shipments set st = $2, why = $3, carrier = $4, done_at = case when $5 then now() else done_at end where id = $1 returning done_at',
    [s.id, s.st, s.why, JSON.stringify(s.carrier), !!fields.done],
  );
  s.done_at = r!.done_at;
}

export async function insertShipment(tx: Tx, orderId: string, shop: { id: string; fee_pct: number }, items: ShipLine[], shopDiscount: number, eta: number, tried: string[] = [], st: 'new' | 'hold' = 'new'): Promise<Shipment> {
  const total = lineSum(items, 'value');
  const fee = Math.round((total * shop.fee_pct) / 100);
  const id = `SH-${(await tx.one<{ n: number }>("select nextval('shipment_no') as n"))!.n}`;
  return (await tx.one<Shipment>(
    `insert into shipments (id, order_id, shop_id, items, total, fee, shop_discount, net, eta, tried, st) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
    [id, orderId, shop.id, JSON.stringify(items), total, fee, shopDiscount, total - fee - shopDiscount, eta, tried, st],
  ))!;
}

/** Holds stock for every line; false if any piece has just gone. */
export async function holdLines(tx: Tx, s: Shipment): Promise<boolean> {
  const need = new Map<string, number>();
  for (const l of s.items) need.set(l.itemId, (need.get(l.itemId) ?? 0) + l.qty);
  for (const [itemId, qty] of need) if (!(await reserve(tx, s.id, s.shop_id, itemId, qty))) return false;
  return true;
}

/** The first yes wins; the held pieces leave the shelf. */
export async function accept(books: Books, s: Shipment, order: OrderRow) {
  if (s.st !== 'new') throw conflict(s.st === 'off' ? 'This order was cancelled.' : 'This order was already accepted.');
  await setShipment(books.tx, s, { st: 'packing' });
  await take(books, s.id);
  await shopCopy(books, s, order);
}

export async function step(books: Books, s: Shipment, order: OrderRow, st: 'packed' | 'way', carrier?: J) {
  await setShipment(books.tx, s, { st, ...(carrier ? { carrier } : {}) });
  await shopCopy(books, s, order);
}

/** Picks which physical phones left, when the shop tracks this product unit by unit. */
export async function sellUnits(books: Books, s: Shipment, chosen: string[] = []) {
  const pick = new Set(chosen);
  for (const l of s.items) {
    const units = (await books.where('units', 'item', l.itemId)).filter((u) => u.st === 'ready' && !u.order);
    if (!units.length) continue;
    units.sort((a, b) => Number(pick.has(b.id)) - Number(pick.has(a.id)) || (a.at ?? 0) - (b.at ?? 0));
    for (const u of units.slice(0, l.qty)) {
      await books.follow('units', u.id, { st: 'sold', order: s.id, sale: '', soldAt: Date.now() });
      await books.tx.q('delete from unit_codes where shop_id = $1 and unit_id = $2', [books.shopId, u.id]);
    }
  }
}

async function orderStatus(tx: Tx, orderId: string) {
  const list = await tx.q<{ st: string }>('select st from shipments where order_id = $1', [orderId]);
  const live = list.filter((x) => x.st !== 'off');
  const st = !live.length ? 'cancelled' : live.every((x) => x.st === 'done') ? 'delivered' : live.every((x) => x.st === 'back') ? 'returned' : 'live';
  await tx.q("update orders set st = $2, delivered_at = case when $2 = 'delivered' then coalesce(delivered_at, now()) else delivered_at end where id = $1", [orderId, st]);
  return st;
}

/** Ledger and coins when a shipment reaches the customer. */
export async function delivered(books: Books, s: Shipment, order: OrderRow) {
  const tx = books.tx;
  if (order.swap_id && !(await tx.one("select 1 from bookings where id = $1 and st = 'done'", [order.swap_id]))) {
    throw conflict('Collect the old phone first: check it and mark it bought, then enter the delivery code.');
  }
  const share = lineSum(s.items, 'share');
  const value = s.total;
  const cash = toCollect(order, s);
  const byShop = s.carrier.by === 'Own rider';
  s.carrier = { ...s.carrier, cash: byShop ? cash : 0 };
  await setShipment(tx, s, { st: 'done', done: true, carrier: s.carrier });
  const tipPaid = (await tx.one<{ n: number }>("select count(*)::int as n from shipments where order_id = $1 and st = 'done'", [order.id]))!.n === 1 ? order.tip : 0;
  await post(tx, s.id, 'Delivered', books.actor, [
    { account: 'Customer money', party: `user:${order.user_id}`, debit: share + tipPaid },
    { account: 'Discounts given', debit: value - s.shop_discount - share },
    { account: 'Due to shops', party: s.shop_id, credit: s.net },
    { account: 'Fee income', credit: s.fee },
    { account: 'Rider tips', credit: tipPaid },
  ]);
  if (cash) {
    await post(tx, s.id, byShop ? 'Cash kept by the shop' : 'Cash from the rider', books.actor, [
      { account: byShop ? 'Due to shops' : 'Bank', party: byShop ? s.shop_id : '', debit: cash },
      { account: 'Customer money', party: `user:${order.user_id}`, credit: cash },
    ]);
    order.due -= cash;
    await tx.q("update orders set due = due - $2, pay_state = case when due - $2 <= 0 then 'paid' else pay_state end where id = $1", [order.id, cash]);
    if (order.due <= 0) order.pay_state = 'paid';
  }
  await shopCopy(books, s, order);
  if ((await orderStatus(tx, order.id)) === 'delivered') {
    const coins = Math.floor(order.total / 100);
    await moveMoney(tx, order.user_id, 'coins', coins, `Order ${order.id}`, order.id);
    await tell(tx, order.user_id, 'Delivered', `Order ${order.id} has arrived.${coins ? ` You earned ${coins} coins.` : ''}`, `/order/${order.id}`);
  }
}

/** Takes one shipment out of an order and gives back whatever was paid for it. */
export async function cancel(books: Books, ctx: Ctx, s: Shipment, order: OrderRow, why: string) {
  const tx = books.tx;
  if (s.st === 'done' || s.st === 'back' || s.st === 'off') throw conflict('This part of the order can no longer be cancelled.');
  // Already on the road: the numbered pieces come back onto the shelf too.
  if (s.st === 'way') {
    for (const u of (await books.where('units', 'order', s.id)).filter((u) => u.st === 'sold')) {
      await books.follow('units', u.id, { st: 'ready', order: '', soldAt: 0 });
      await claim(tx, books.shopId, { ...u, st: 'ready' });
    }
  }
  await giveBack(books, s.id);
  await setShipment(tx, s, { st: 'off', why });
  const whole = (await tx.one<{ n: number }>("select count(*)::int as n from shipments where order_id = $1 and st <> 'off'", [order.id]))!.n === 0;
  const amount = whole ? order.total + order.tip : Math.min(lineSum(s.items, 'share'), order.total);
  // Money not yet paid is simply no longer owed.
  const unowed = order.pay_state === 'due' ? Math.min(order.due, amount) : 0;
  let back = amount - unowed;
  const coinRupees = whole ? Math.floor(order.coins_used / 10) : 0;
  if (coinRupees) {
    await moveMoney(tx, order.user_id, 'coins', order.coins_used, `Order ${order.id} cancelled`, order.id);
    await post(tx, order.id, 'Coins given back', 'system', [
      { account: 'Customer money', party: `user:${order.user_id}`, debit: coinRupees },
      { account: 'Rewards', credit: coinRupees },
    ]);
    back -= coinRupees;
  }
  if (back > 0) {
    const online = order.payment !== 'cod' && order.pay_state === 'paid' ? Math.max(0, order.total + order.tip - order.wallet_used - Math.floor(order.coins_used / 10)) : 0;
    await refundToCustomer(tx, order.user_id, back, 'source', order.id, order.id, online);
  }
  await tx.q(
    "update orders set due = due - $2, total = total - $3, tip = case when $4 then 0 else tip end, pay_state = case when $4 and pay_state = 'paid' then 'refunded' when due - $2 <= 0 and pay_state = 'due' then 'paid' else pay_state end where id = $1",
    [order.id, unowed, whole ? order.total : amount, whole],
  );
  order.due -= unowed;
  order.total -= whole ? order.total : amount;
  await shopCopy(books, s, order);
  await orderStatus(tx, order.id);
  if (whole && order.swap_id) await orderGone(tx, ctx, order);
}

/**
 * A shop said no. Ask the next shop that has everything; if none does, cancel that part.
 * The customer keeps the price they agreed to; a dearer shop is not used.
 */
export async function refuse(books: Books, ctx: Ctx, s: Shipment, order: OrderRow, why: string) {
  const tx = books.tx;
  if (s.st !== 'new' && s.st !== 'packing' && s.st !== 'packed') throw conflict('This order can no longer be refused.');
  const tried = [...new Set([...s.tried, s.shop_id])];
  const offers = await liveOffers(tx, [...new Set(s.items.map((l) => l.product))]);
  // Which other shops have every line, at no more than the price agreed?
  const fits = new Map<string, { itemId: string; eta: number }[]>();
  for (const shopId of new Set(offers.map((o) => o.shopId))) {
    if (tried.includes(shopId)) continue;
    const mine = s.items.map((l) => bestOffer(offers.filter((o) => o.shopId === shopId && o.productId === l.product && o.stock >= l.qty)));
    if (mine.every(Boolean)) fits.set(shopId, mine.map((o) => ({ itemId: o!.itemId, eta: o!.eta })));
  }
  await giveBack(books, s.id);
  await setShipment(tx, s, { st: 'off', why });
  await shopCopy(books, s, order);
  for (const [shopId, picks] of fits) {
    const shop = (await tx.one<{ id: string; fee_pct: number; auto: boolean }>('select id, fee_pct, auto from shops where id = $1', [shopId]))!;
    const other = new Books(tx, ctx, shopId, 'system');
    // If two refusals cross here the database undoes one and it runs again.
    await lockShops(tx, [shopId]);
    const costs = await tx.q<{ item_id: string; cost: number }>('select item_id, cost from stock_items where shop_id = $1 and item_id = any($2)', [shopId, picks.map((p) => p.itemId)]);
    const items = s.items.map((l, i) => ({ ...l, itemId: picks[i].itemId, cost: costs.find((c) => c.item_id === picks[i].itemId)?.cost ?? 0 }));
    const next = await insertShipment(tx, order.id, shop, items, 0, Math.max(...picks.map((p) => p.eta)), tried);
    if (!(await holdLines(tx, next))) {
      await giveBack(other, next.id);
      await tx.q('delete from reservations where shipment_id = $1', [next.id]);
      await tx.q('delete from shipments where id = $1', [next.id]);
      continue;
    }
    await announce(other, next, order, shop.auto);
    return { reassigned: true };
  }
  s.st = 'packing'; // cancel() refuses a shipment that is already off
  await cancel(books, ctx, s, order, why);
  await tell(tx, order.user_id, 'Part of your order was cancelled', `An item in ${order.id} is not available. Anything you paid for it is back with you.`, `/order/${order.id}`);
  return { reassigned: false };
}

/** Puts a new shipment in front of its shop. */
export async function announce(books: Books, s: Shipment, order: OrderRow, auto: boolean) {
  await shopCopy(books, s, order);
  await books.note('New online order', `${s.items.map((l) => `${l.qty} × ${l.name}`).join(', ')}`, 'ic_orders', `/order/${s.id}`);
  if (auto) await accept(books, s, order);
}

const parcelText: Record<string, string> = { hold: 'Waiting for payment', new: '', packing: 'Being packed', packed: 'Packed', way: 'On the way', done: 'Delivered', back: 'Returned', off: 'Cancelled' };

/** The order as the customer app reads it. Nothing names a shop. */
export async function orderForCustomer(tx: Tx, order: OrderRow): Promise<J> {
  const ships = await tx.q<Shipment>("select * from shipments where order_id = $1 order by created_at, id", [order.id]);
  const shown = ships.some((s) => s.st !== 'off') ? ships.filter((s) => s.st !== 'off') : ships;
  const at = order.created_at.getTime();
  return {
    id: order.id, st: order.st, items: order.items, total: order.st === 'cancelled' ? 0 : order.total + order.tip,
    date: `${dayName(at)}, ${clock(at)}`, eta: clock(order.eta_at.getTime()),
    took: order.delivered_at ? `${Math.max(1, Math.round((order.delivered_at.getTime() - at) / 60_000))} min` : '',
    at, parcels: shown.map((s) => ({ items: s.items.map((l) => l.pid), eta: s.eta, st: parcelText[s.st] })),
    // Where it goes. lat and lng are there only when the address had a map point.
    ...(order.address.line ? { to: { tag: order.address.tag, line: order.address.line, area: order.address.area, lat: order.address.lat, lng: order.address.lng } } : {}),
    payment: order.payment, paid: order.pay_state === 'paid' || order.pay_state === 'refunded', due: order.due,
    ...(order.swap_id ? { exchange: order.swap_id, exchangeValue: order.swap_value } : {}),
    // The customer gives this to the rider. No shop ever receives it.
    code: order.st === 'live' ? order.code : '',
    day: istDay(at),
  };
}
