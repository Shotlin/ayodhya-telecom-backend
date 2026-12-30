// Checkout and the customer's orders. The server decides the price, picks the seller and holds the
// stock in one transaction, so two buyers can never take the same last piece.
import { z } from 'zod';
import { customer } from '../auth.ts';
import type { Ctx, Routes } from '../context.ts';
import type { Db, Tx } from '../db.ts';
import { audit, bad, conflict, idText, limit, missing, once, parse, text } from '../lib/http.ts';
import { digits4, type J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { closeAuction, type AuctionRow } from './auctions.ts';
import { closeUnpaid, goLive, payFor, type PayHold } from '../pay/payments.ts';
import { online as onlineOpen } from '../pay/razorpay.ts';
import { content, liveOffers, type LiveOffer } from './catalog.ts';
import { moveMoney, post } from './money.ts';
import { allocate, bestOffer, cartTotals, offerCost, optionAllowed, payable, withOptions, type Coupon } from './pricing.ts';
import { cancel, holdLines, insertShipment, loadShipment, orderForCustomer, type OrderRow, type ShipLine } from './shipments.ts';

const orderBody = z.object({
  items: z.record(z.string().max(80), z.number().int().min(1).max(10)).refine((v) => Object.keys(v).length > 0 && Object.keys(v).length <= 30, 'Your bag is empty or too large.'),
  offers: z.record(z.string().max(80), z.string().max(80)).default({}),
  addressId: idText,
  payment: z.enum(['cod', 'upi', 'card', 'nb', 'wallet']),
  coupon: text(30).nullish(),
  expectedTotal: z.number().int().min(0),
  useWallet: z.boolean().default(false),
  useCoins: z.boolean().default(false),
  tip: z.number().int().min(0).max(500).default(0),
});
type OrderBody = z.output<typeof orderBody>;

type Product = { id: string; cat: string; name: string; img: string; st: string; extra: J };
type Picked = { key: string; product: Product; qty: number; opts: string[]; offer: LiveOffer; name: string; price: number };

class Raced extends Error {}

async function findCoupon(tx: Tx, code: string, userId: number): Promise<(Coupon & { firstOnly: boolean }) | undefined> {
  const c = await tx.one<Coupon & { firstOnly: boolean }>(
    `select code, shop_id as "shopId", rule, save, pct, min, first_only as "firstOnly" from coupons
      where upper(code) = upper($1) and active and (ends_at is null or ends_at > now()) and (user_id is null or (user_id = $2 and used = 0))`,
    [code, userId],
  );
  if (!c) return;
  if (c.firstOnly && (await tx.one("select 1 from orders where user_id = $1 and st <> 'cancelled' limit 1", [userId]))) return;
  return c;
}

/** A phone won or bought outright at auction is paid for through the same door. */
async function auctionLine(tx: Tx, userId: number, b: OrderBody): Promise<{ id: string; price: number; deposit: number; shopId: string; oldId: string; product: Product } | undefined> {
  const keys = Object.keys(b.items);
  if (keys.length !== 1 || b.items[keys[0]] !== 1) return;
  const a = await tx.one(
    `select * from auctions where product_id = $1 and ((st = 'won' and top_user = $2) or (st = 'on' and buy_now > 0 and buy_now = $3)) order by st = 'won' desc limit 1 for update`,
    [keys[0], userId, b.expectedTotal],
  );
  if (!a) return;
  const product = (await tx.one<Product>('select id, cat, name, img, st, extra from products where id = $1', [keys[0]]))!;
  const mine = await tx.one<{ d: number }>('select coalesce(sum(deposit), 0)::int as d from bids where auction_id = $1 and user_id = $2 and not refunded', [a.id, userId]);
  return { id: a.id, price: a.st === 'won' ? a.bid : a.buy_now, deposit: mine!.d, shopId: a.shop_id, oldId: a.old_id, product };
}

async function placeOrder(tx: Tx, ctx: Ctx, userId: number, b: OrderBody): Promise<J> {
  // One unpaid order at a time, so stock is never held twice for one person.
  for (const o of await tx.q<{ id: string }>("select id from orders where user_id = $1 and st = 'paying'", [userId])) await closeUnpaid(tx, ctx, o.id, 'Replaced by a new order');
  const user = (await tx.one('select id, wallet, coins, name from users where id = $1 for update', [userId]))!;
  const address = await tx.one('select id, tag, line, area, pin, extra from addresses where id = $1 and user_id = $2 and not deleted', [b.addressId, userId]);
  if (!address) throw bad('Add your delivery address first.');
  const addr = { id: address.id, tag: address.tag, line: address.line, area: address.area, pin: address.pin, name: address.extra?.name || user.name || '', lat: address.extra?.lat, lng: address.extra?.lng };

  const auction = await auctionLine(tx, userId, b);
  let picked: Picked[];
  if (auction) {
    const offer: LiveOffer = { id: `${auction.product.id}-a`, node: 'auction', price: auction.price, mrp: auction.price, stock: 1, eta: 60, productId: auction.product.id, shopId: auction.shopId, itemId: auction.oldId };
    picked = [{ key: auction.product.id, product: auction.product, qty: 1, opts: [], offer, name: auction.product.name, price: auction.price }];
  } else {
    const keys = Object.entries(b.items);
    const bases = [...new Set(keys.map(([k]) => k.split('@')[0]))];
    const products = new Map((await tx.q<Product>("select id, cat, name, img, st, extra from products where id = any($1) and st in ('live','used')", [bases])).map((p) => [p.id, p]));
    const offers = await liveOffers(tx, bases);
    const want = new Map<string, number>(); // pieces already asked of one offer by another option of the same product
    picked = keys.map(([key, qty]) => {
      const [pid, ...opts] = key.split('@');
      const product = products.get(pid);
      if (!product) throw conflict('Something in your bag is no longer sold. Please remove it.');
      if (opts.includes('x')) throw bad('To exchange your old phone, book the exchange first.');
      if (!opts.every((o) => optionAllowed(product, o))) throw conflict(`${product.name} no longer comes like that. Please add it again.`);
      const all = offers.filter((o) => o.productId === pid).map((o) => ({ ...o, stock: o.stock - (want.get(o.id) ?? 0) }));
      const able = all.filter((o) => o.stock >= qty);
      let offer = bestOffer(able);
      if (!offer) throw conflict(all.some((o) => o.stock > 0) ? `Only ${Math.max(...all.map((o) => o.stock))} of ${product.name} are left.` : `${product.name} has just sold out.`);
      // Stay with the seller the customer saw when it is just as good.
      const seen = able.find((o) => o.id === (b.offers[pid] ?? b.offers[key]));
      if (seen && offerCost(seen) === offerCost(offer)) offer = seen;
      want.set(offer.id, (want.get(offer.id) ?? 0) + qty);
      const o = withOptions({ name: product.name, price: offer.price, mrp: offer.mrp }, opts);
      return { key, product, qty, opts, offer, name: o.name, price: o.price };
    });
  }

  await lockShops(tx, picked.map((p) => p.offer.shopId));
  const coupon = b.coupon && !auction ? await findCoupon(tx, b.coupon, userId) : undefined;
  if (b.coupon && !auction && !coupon) throw conflict('That coupon can no longer be used. Remove it and try again.');
  const store = await content<{ milestones?: { at: number; off: number }[] }>(tx, 'store', {});
  const totals = cartTotals(picked.map((p) => ({ pid: p.key, cat: p.product.cat, price: p.price, qty: p.qty, shopId: p.offer.shopId })), auction ? [] : (store.milestones ?? []), coupon);
  const depositUsed = auction ? Math.min(auction.deposit, totals.total) : 0;
  const pay = payable(totals, user, { wallet: b.useWallet, coins: b.useCoins && !auction, tip: b.tip });
  const due = pay.pay - depositUsed;
  // The buy-now price is what the app sends; a deposit already paid comes off what is charged.
  if (b.expectedTotal !== (auction ? totals.total : pay.pay)) throw conflict('Prices changed. Check your bag again.', { total: totals.total, due: pay.pay });
  if (due > 0 && b.payment === 'wallet') throw conflict('Your wallet does not have enough money for this.');
  /** What has to come through the gateway before the order goes to any shop. */
  const online = b.payment !== 'cod' ? due : 0;
  if (online > 0 && !(await onlineOpen(ctx))) throw bad('Online payment is not available yet. Please choose cash on delivery.');

  const orderId = `AT-${(await tx.one<{ n: number }>("select nextval('order_no') as n"))!.n}`;
  const eta = Math.max(...picked.map((p) => p.offer.eta));
  // The wallet and coins pay for goods first, so a later refund goes back where it came from.
  const order = (await tx.one<OrderRow>(
    `insert into orders (id, user_id, items, sub, bonus, combo, coupon, coupon_off, coins_used, wallet_used, tip, total, due, payment, pay_state, address, code, eta_at, st)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now() + make_interval(mins => $18), $19) returning *`,
    [orderId, userId, JSON.stringify(picked.map((p) => p.key)), totals.sub, totals.bonus, totals.combo, coupon?.code ?? '', totals.couponOff, pay.coinsSpent, pay.wallet + depositUsed, b.tip,
      totals.total, due, b.payment, online ? 'pending' : due ? 'due' : 'paid', JSON.stringify(addr), digits4(), eta, online ? 'paying' : 'live'],
  ))!;

  // What the customer pays for each line, adding up exactly to the total.
  const values = picked.map((p) => p.price * p.qty);
  const shopOff = coupon?.shopId ? allocate(totals.couponOff, picked.map((p, i) => (p.offer.shopId === coupon.shopId ? values[i] : 0))) : values.map(() => 0);
  const otherOff = allocate(totals.sub - totals.total - (coupon?.shopId ? totals.couponOff : 0), values);
  const costs = await tx.q<{ shop_id: string; item_id: string; cost: number; img: string }>(
    'select shop_id, item_id, cost, img from stock_items where (shop_id, item_id) in (select * from unnest($1::text[], $2::text[]))',
    [picked.map((p) => p.offer.shopId), picked.map((p) => p.offer.itemId)],
  );
  const lines: (ShipLine & { shopId: string; shopOff: number; eta: number })[] = picked.map((p, i) => ({
    pid: p.key, product: p.product.id, itemId: p.offer.itemId, name: p.name, img: p.product.img, price: p.price, qty: p.qty,
    cost: costs.find((c) => c.shop_id === p.offer.shopId && c.item_id === p.offer.itemId)?.cost ?? 0,
    share: values[i] - shopOff[i] - otherOff[i], shopId: p.offer.shopId, shopOff: shopOff[i], eta: p.offer.eta,
  }));

  for (const shopId of [...new Set(lines.map((l) => l.shopId))].sort()) {
    const mine = lines.filter((l) => l.shopId === shopId);
    const shop = (await tx.one<{ id: string; fee_pct: number }>('select id, fee_pct from shops where id = $1', [shopId]))!;
    const items = mine.map(({ shopId: _, shopOff: __, eta: ___, ...l }) => l);
    const shipment = await insertShipment(tx, orderId, shop, items, mine.reduce((a, l) => a + l.shopOff, 0), Math.max(...mine.map((l) => l.eta)), [], 'hold');
    if (auction) await tx.q("update stock_items set qty = greatest(qty, reserved + 1) where shop_id = $1 and item_id = $2", [shopId, auction.oldId]);
    if (!(await holdLines(tx, shipment))) throw new Raced();
  }

  if (pay.coinsSpent) await moveMoney(tx, userId, 'coins', -pay.coinsSpent, `Order ${orderId}`, orderId);
  if (pay.wallet) await moveMoney(tx, userId, 'wallet', -pay.wallet, `Order ${orderId}`, orderId);
  // What the customer has put down so far. Gateway money is booked when it arrives.
  await post(tx, orderId, online ? 'Order held' : 'Order paid', `user:${userId}`, [
    { account: 'Customer wallets', party: `user:${userId}`, debit: pay.wallet },
    { account: 'Auction deposits', party: `user:${userId}`, debit: depositUsed },
    { account: 'Rewards', debit: pay.coinRupees },
    { account: 'Customer money', party: `user:${userId}`, credit: pay.wallet + depositUsed + pay.coinRupees },
  ]);
  if (coupon) await tx.q('update coupons set used = used + 1 where code = $1', [coupon.code]);
  let bids: number[] = [];
  if (auction) {
    bids = (await tx.q<{ id: number }>('update bids set refunded = true where auction_id = $1 and user_id = $2 and not refunded returning id', [auction.id, userId])).map((r) => r.id);
    // Buying outright ends the bidding now, so nobody else can take it while this person pays.
    const row = await tx.one<AuctionRow>("update auctions set top_user = $2, bid = $3 where id = $1 and st = 'on' returning *", [auction.id, userId, auction.price]);
    if (row) await closeAuction(tx, ctx, row, 'won');
  }
  const hold: PayHold = { wallet: pay.wallet, coins: pay.coinsSpent, coinRupees: pay.coinRupees, deposit: depositUsed, coupon: coupon?.code ?? '', bids, bag: Object.keys(b.items), auction: auction?.id ?? '' };
  await tx.q('update orders set pay_hold = $2 where id = $1', [orderId, JSON.stringify(hold)]);
  if (!online) await goLive(tx, ctx, orderId);
  await audit(tx, `user:${userId}`, 'order', orderId, { total: totals.total, payment: b.payment });
  const fresh = (await tx.one<OrderRow>('select * from orders where id = $1', [orderId]))!;
  return orderForCustomer(tx, fresh);
}

/** Two buyers can reach for the last piece together; the loser is run again against what is left. */
export async function checkout(db: Db, ctx: Ctx, userId: number, b: OrderBody, run: (fn: (tx: Tx) => Promise<J>) => Promise<J> = (fn) => db.tx(fn)) {
  for (let i = 0; ; i++) {
    try {
      return await run((tx) => placeOrder(tx, ctx, userId, b));
    } catch (e) {
      if (!(e instanceof Raced)) throw e;
      if (i >= 2) throw conflict('Someone else just bought this. Please check your bag and try again.');
    }
  }
}

export const orderRoutes: Routes = (app, ctx) => {
  const { db } = ctx;

  app.post('/orders', async (req) => {
    const me = await customer(ctx, req);
    const b = parse(orderBody, req.body);
    await limit(db, `order:${me.userId}`, 30, 600);
    const order = await checkout(db, ctx, me.userId, b, (fn) => once(db, req, `user:${me.userId}`, fn));
    if (order.st !== 'paying') return order;
    // A replayed request answers with the same order, and its same payment.
    const now = await mine(me.userId, String(order.id));
    if (now.st !== 'paying') return orderForCustomer(db, now);
    return { ...order, pay: await payFor(ctx, me.userId, now.id) };
  });

  app.get('/orders', async (req) => {
    const me = await customer(ctx, req);
    const q = parse(z.object({ cursor: z.string().max(40).optional() }), req.query);
    const [ms, id] = (q.cursor ?? '').split('_');
    const rows = await db.q<OrderRow>(
      `select * from orders where user_id = $1 and ($2::bigint is null or (created_at, id) < (to_timestamp($2::bigint / 1000.0), $3))
        order by created_at desc, id desc limit 25`,
      [me.userId, Number(ms) || null, id ?? ''],
    );
    const page = rows.slice(0, 24);
    const items = [];
    for (const o of page) items.push(await orderForCustomer(db, o));
    const last = page.at(-1);
    return { items, next: rows.length > 24 && last ? `${last.created_at.getTime()}_${last.id}` : null };
  });

  const mine = async (userId: number, id: string) => {
    const o = await db.one<OrderRow>('select * from orders where id = $1 and user_id = $2', [id, userId]);
    if (!o) throw missing('This order was not found.');
    return o;
  };

  app.get('/orders/:id', async (req) => {
    const me = await customer(ctx, req);
    const o = await mine(me.userId, (req.params as { id: string }).id);
    return orderForCustomer(db, o);
  });

  // Before the parcel leaves the shop.
  app.post('/orders/:id/cancel', async (req) => {
    const me = await customer(ctx, req);
    const { id } = req.params as { id: string };
    await mine(me.userId, id);
    return once(db, req, `user:${me.userId}`, async (tx) => {
      if (await closeUnpaid(tx, ctx, id, 'The customer cancelled')) {
        await audit(tx, `user:${me.userId}`, 'order-cancel', id);
        return orderForCustomer(tx, (await tx.one<OrderRow>('select * from orders where id = $1', [id]))!);
      }
      const ships = await tx.q<{ id: string; shop_id: string }>("select id, shop_id from shipments where order_id = $1 and st <> 'off' order by shop_id", [id]);
      if (!ships.length) throw conflict('This order is already cancelled.');
      await lockShops(tx, ships.map((s) => s.shop_id));
      for (const s of ships) {
        const { s: shipment, order } = (await loadShipment(tx, s.id))!;
        if (!['new', 'packing', 'packed'].includes(shipment.st)) throw conflict('Your order is already on the way, so it cannot be cancelled. You can return it after delivery.');
        const books = new Books(tx, ctx, s.shop_id, `user:${me.userId}`);
        await cancel(books, ctx, shipment, order, 'The customer cancelled');
        await books.note('Order cancelled', `The customer cancelled order ${id}. Keep the item on your shelf.`, 'ic_orders', `/order/${s.id}`);
      }
      await audit(tx, `user:${me.userId}`, 'order-cancel', id);
      return orderForCustomer(tx, (await tx.one<OrderRow>('select * from orders where id = $1', [id]))!);
    });
  });
};
