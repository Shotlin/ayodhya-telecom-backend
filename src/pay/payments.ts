// An online payment, from the held order to the money arriving or going back.
//
// Checkout holds the stock and leaves the order "paying"; no shop sees it. The order goes live when
// the gateway says the money is captured, which the server learns three ways: the app's signed reply,
// the webhook, and a timer that asks. Any of them may come first, twice or not at all.
import type { Ctx } from '../context.ts';
import type { Db, Tx } from '../db.ts';
import { audit, conflict, missing } from '../lib/http.ts';
import type { J } from '../lib/util.ts';
import { giveBack } from '../books/stock.ts';
import { Books, lockShops } from '../books/store.ts';
import { creditOrder } from '../market/ads.ts';
import { writeAuction, type AuctionRow } from '../market/auctions.ts';
import { moveMoney, post, tell } from '../market/money.ts';
import { announce, type OrderRow, type Shipment } from '../market/shipments.ts';
import { GatewayError, mustRazorpay, razorpay, type GatewayPayment, type GatewayRefund, type Razorpay } from './razorpay.ts';

/** Sample value: how long an unpaid order keeps its stock. */
export const PAY_MINUTES = 20;

/** Kept on the order so an unpaid one can be undone exactly. */
export type PayHold = { wallet: number; coins: number; coinRupees: number; deposit: number; coupon: string; bids: number[]; bag: string[]; auction: string };

const lockOrderShops = async (tx: Tx, orderId: string) =>
  lockShops(tx, (await tx.q<{ shop_id: string }>('select distinct shop_id from shipments where order_id = $1', [orderId])).map((s) => s.shop_id));

/** Puts a paid (or pay-at-the-door) order in front of its shops. The caller has locked them. */
export async function goLive(tx: Tx, ctx: Ctx, orderId: string) {
  const order = (await tx.one<OrderRow & { pay_hold: PayHold }>('select * from orders where id = $1 for update', [orderId]))!;
  const ships = await tx.q<Shipment & { auto: boolean }>(
    "select s.*, sh.auto from shipments s join shops sh on sh.id = s.shop_id where s.order_id = $1 and s.st = 'hold' order by s.shop_id, s.id",
    [orderId],
  );
  const hold = order.pay_hold;
  for (const s of ships) {
    s.st = 'new';
    await tx.q("update shipments set st = 'new' where id = $1", [s.id]);
    for (const l of s.items) await creditOrder(tx, s.shop_id, l.itemId, order.user_id);
    await announce(new Books(tx, ctx, s.shop_id, `user:${order.user_id}`), s, order, s.auto);
  }
  if (hold.auction) {
    const a = await tx.one<AuctionRow>("update auctions set st = 'paid', top_user = $2 where id = $1 returning *", [hold.auction, order.user_id]);
    if (a) await writeAuction(new Books(tx, ctx, a.shop_id, 'system'), a);
  }
  await tx.q('update bags set items = items - $2::text[], updated_at = now() where user_id = $1', [order.user_id, hold.bag]);
  await tell(tx, order.user_id, 'Order placed', `${orderId}: tell the rider the code ${order.code} only when you have your items.`, `/order/${orderId}`);
}

/** The payment never came, or the customer gave up: the stock and everything they put down come back. */
export async function closeUnpaid(tx: Tx, ctx: Ctx, orderId: string, why: string): Promise<boolean> {
  await lockOrderShops(tx, orderId);
  const order = await tx.one<OrderRow & { pay_hold: PayHold }>('select * from orders where id = $1 for update', [orderId]);
  if (!order || order.st !== 'paying') return false;
  for (const s of await tx.q<{ id: string; shop_id: string }>("select id, shop_id from shipments where order_id = $1 and st = 'hold'", [orderId])) {
    await giveBack(new Books(tx, ctx, s.shop_id, 'system'), s.id);
    await tx.q("update shipments set st = 'off', why = $2 where id = $1", [s.id, why]);
  }
  const h = order.pay_hold;
  if (h.wallet) await moveMoney(tx, order.user_id, 'wallet', h.wallet, `Order ${orderId} not paid`, orderId);
  if (h.coins) await moveMoney(tx, order.user_id, 'coins', h.coins, `Order ${orderId} not paid`, orderId);
  const user = `user:${order.user_id}`;
  await post(tx, orderId, 'Order not paid', 'system', [
    { account: 'Customer money', party: user, debit: h.wallet + h.deposit + h.coinRupees },
    { account: 'Customer wallets', party: user, credit: h.wallet },
    { account: 'Auction deposits', party: user, credit: h.deposit },
    { account: 'Rewards', credit: h.coinRupees },
  ]);
  if (h.bids.length) await tx.q('update bids set refunded = false where id = any($1)', [h.bids]);
  if (h.coupon) await tx.q('update coupons set used = greatest(used - 1, 0) where code = $1', [h.coupon]);
  await tx.q("update orders set st = 'cancelled', pay_state = 'due', due = 0 where id = $1", [orderId]);
  // Keep asking the gateway for a while: a payment that lands late has to be sent back.
  await tx.q("update payments set st = 'closed', checks = 0, next_check = now() + interval '2 minutes' where order_id = $1 and st = 'open'", [orderId]);
  await audit(tx, 'system', 'order-unpaid', orderId, { why });
  return true;
}

type PaymentRow = { id: number; order_id: string; user_id: number; gateway_order: string; amount: number; st: 'open' | 'paid' | 'closed'; payment_id: string | null; checks: number; created_at: Date; test: boolean };

/** What the app hands to Razorpay's checkout. Made once for each order; asking again gives the same one. */
export async function payFor(ctx: Ctx, userId: number, orderId: string): Promise<J> {
  const g = await mustRazorpay(ctx, true);
  const order = await ctx.db.one<OrderRow>('select * from orders where id = $1 and user_id = $2', [orderId, userId]);
  if (!order) throw missing('This order was not found.');
  if (order.st !== 'paying') throw conflict(order.st === 'cancelled' ? 'This order was cancelled. Please order again.' : 'This order is already paid.');
  const find = (tx: Tx) => tx.one<PaymentRow>("select * from payments where order_id = $1 and st = 'open'", [orderId]);
  let p = await find(ctx.db);
  if (!p) {
    let made: { id: string };
    try {
      made = await g.call<{ id: string }>('POST', '/orders', { amount: order.due * 100, currency: 'INR', receipt: `${orderId}-${Date.now().toString(36)}`, notes: { order: orderId } });
    } catch (e) {
      if (!(e instanceof GatewayError)) throw e;
      ctx.log(`[payments] could not open ${orderId}: ${e.status} ${e.message}`);
      throw conflict('The payment could not be started. Please try again.', { id: orderId });
    }
    p = await ctx.db.tx(async (tx) => {
      const o = await tx.one<{ st: string }>('select st from orders where id = $1 for update', [orderId]);
      if (o!.st !== 'paying') throw conflict('This order can no longer be paid.');
      await tx.q(
        "insert into payments (order_id, user_id, gateway_order, amount, test, next_check) values ($1,$2,$3,$4,$5, now() + interval '30 seconds') on conflict do nothing",
        [orderId, userId, made.id, order.due, g.testMode],
      );
      return find(tx);
    });
  }
  const me = await ctx.db.one<{ phone: string; name: string; email: string }>('select phone, name, email from users where id = $1', [userId]);
  const expiresAt = order.created_at.getTime() + PAY_MINUTES * 60_000;
  return {
    gateway: 'razorpay', keyId: g.keyId, orderId: p!.gateway_order, amount: p!.amount * 100, currency: 'INR', name: 'Ayodhya Telecom', description: `Order ${orderId}`,
    prefill: { contact: `+91${me!.phone}`, name: me!.name, email: me!.email },
    // Checkout closes itself a few minutes before the stock is let go.
    timeout: Math.max(60, Math.floor((expiresAt - Date.now()) / 1000) - 300), expiresAt, testMode: g.testMode,
  };
}

/** Records captured money once. An order that is no longer waiting for it gets it sent back. */
export async function settle(ctx: Ctx, got: GatewayPayment): Promise<void> {
  if (got.status !== 'captured') return;
  const peek = await ctx.db.one<{ id: number; order_id: string }>('select id, order_id from payments where gateway_order = $1', [got.order_id]);
  if (!peek) return;
  await ctx.db.tx(async (tx) => {
    await lockOrderShops(tx, peek.order_id);
    const order = (await tx.one<OrderRow>('select * from orders where id = $1 for update', [peek.order_id]))!;
    const p = (await tx.one<PaymentRow>('select * from payments where id = $1 for update', [peek.id]))!;
    if (p.st === 'paid') return;
    if (got.amount !== p.amount * 100 || got.currency !== 'INR') throw new Error(`Payment ${got.id} does not match order ${p.order_id}`);
    await tx.q("update payments set st = 'paid', payment_id = $2, method = $3, paid_at = now(), next_check = null where id = $1", [p.id, got.id, String(got.method ?? '')]);
    await post(tx, order.id, 'Order paid', `user:${order.user_id}`, [
      { account: 'Bank', debit: p.amount },
      { account: 'Customer money', party: `user:${order.user_id}`, credit: p.amount },
    ]);
    if (order.st === 'paying') {
      await tx.q(
        `update orders set st = 'live', pay_state = 'paid', due = 0,
                eta_at = now() + make_interval(mins => (select coalesce(max(eta), 30) from shipments where order_id = $1)) where id = $1`,
        [order.id],
      );
      await goLive(tx, ctx, order.id);
    } else {
      await queueRefund(tx, p.id, order.id, order.user_id, p.amount, 'Paid after the order was closed');
      await post(tx, order.id, 'Late payment to be returned', 'system', [
        { account: 'Customer money', party: `user:${order.user_id}`, debit: p.amount },
        { account: 'Refunds on the way', credit: p.amount },
      ]);
      await tell(tx, order.user_id, 'Payment being returned', `₹${p.amount} for ${order.id} arrived after it was closed. It is on its way back to you.`, `/order/${order.id}`);
    }
    await audit(tx, 'system', 'payment', order.id, { amt: p.amount, payment: got.id });
  });
}

/** Takes money the gateway has only authorised, then records it. Gives back what the gateway now says. */
export async function captureAndSettle(ctx: Ctx, g: Razorpay, got: GatewayPayment): Promise<GatewayPayment> {
  let p = got;
  if (p.status === 'authorized') {
    try {
      p = await g.call<GatewayPayment>('POST', `/payments/${encodeURIComponent(p.id)}/capture`, { amount: p.amount, currency: p.currency });
    } catch (e) {
      // Captured meanwhile by the gateway's own setting: look again.
      if (!(e instanceof GatewayError) || e.retry) throw e;
      p = await g.call<GatewayPayment>('GET', `/payments/${encodeURIComponent(got.id)}`);
    }
  }
  await settle(ctx, p);
  return p;
}

async function askGateway(ctx: Ctx, g: Razorpay, gatewayOrder: string) {
  const { items } = await g.call<{ items: GatewayPayment[] }>('GET', `/orders/${encodeURIComponent(gatewayOrder)}/payments`);
  const got = items.find((x) => x.status === 'captured') ?? items.find((x) => x.status === 'authorized');
  if (got) await captureAndSettle(ctx, g, got);
}

const OPEN_WAITS = [30, 30, 60, 60, 120, 120, 300];
const CLOSED_WAITS = [900, 3600, 21_600, 86_400];

/** The timer: asks about payments nobody has reported, and closes orders left unpaid too long. */
export async function checkPayments(ctx: Ctx) {
  const stop = Date.now() + 20_000; // the job's lock must not be held for long
  const g = await razorpay(ctx);
  if (g) {
    const due = await ctx.db.q<PaymentRow>('select * from payments where next_check <= now() order by next_check limit 20');
    for (const p of due) {
      if (Date.now() > stop) return;
      try {
        await askGateway(ctx, g, p.gateway_order);
      } catch (e) {
        ctx.log(`[payments] check of ${p.order_id}: ${(e as Error).message}`);
      }
      const wait = p.st === 'closed' ? CLOSED_WAITS[p.checks] : (OPEN_WAITS[p.checks] ?? 300);
      await ctx.db.q("update payments set checks = checks + 1, next_check = case when $2::int is null then null else now() + make_interval(secs => $2) end where id = $1 and st <> 'paid'", [p.id, wait ?? null]);
    }
  }
  const stale = await ctx.db.q<{ id: string; user_id: number; gateway_order: string | null; old: boolean }>(
    `select o.id, o.user_id, p.gateway_order, o.created_at < now() - interval '1 hour' as old from orders o
       left join payments p on p.order_id = o.id and p.st = 'open'
      where o.st = 'paying' and o.created_at < now() - make_interval(mins => $1) order by o.created_at limit 20`,
    [PAY_MINUTES],
  );
  for (const o of stale) {
    if (Date.now() > stop) return;
    if (o.gateway_order) {
      try {
        if (!g) throw new GatewayError(0, 'no keys');
        await askGateway(ctx, g, o.gateway_order);
      } catch {
        if (!o.old) continue; // cannot tell yet; a late payment would be sent back anyway after an hour
      }
    }
    await ctx.db.tx(async (tx) => {
      if (await closeUnpaid(tx, ctx, o.id, 'Payment was not completed in time')) {
        await tell(tx, o.user_id, 'Order not placed', `${o.id} was not paid for in time. Anything from your wallet is back.`, `/order/${o.id}`);
      }
    });
  }
}

/* ---------- money going back ---------- */

export async function queueRefund(tx: Tx, paymentRow: number, orderId: string, userId: number, amount: number, why: string) {
  await tx.q('insert into refunds (payment_row, order_id, user_id, amount, why) values ($1,$2,$3,$4,$5)', [paymentRow, orderId, userId, amount, why]);
}

type RefundRow = { id: number; payment_row: number; order_id: string; user_id: number; amount: number; st: string; gateway_refund: string | null; tries: number; round: number; created_at: Date; payment_id: string };

/** Writes down what the gateway says about one refund. */
export async function applyRefund(db: Db, id: number, got: GatewayRefund) {
  await db.tx(async (tx) => {
    const r = await tx.one<RefundRow>('select * from refunds where id = $1 for update', [id]);
    if (!r || r.st === 'done' || r.st === 'wallet') return;
    if (got.status === 'processed') {
      await tx.q("update refunds set st = 'done', gateway_refund = $2, done_at = now(), note = '' where id = $1", [id, got.id]);
      await post(tx, r.order_id, 'Refund paid out', 'system', [
        { account: 'Refunds on the way', debit: r.amount },
        { account: 'Bank', credit: r.amount },
      ]);
    } else if (got.status === 'failed') {
      await tx.q("update refunds set st = 'failed', gateway_refund = $2, note = 'The gateway could not return this money.' where id = $1", [id, got.id]);
    } else {
      await tx.q("update refunds set st = 'sent', gateway_refund = $2, next_at = now() + interval '10 minutes' where id = $1", [id, got.id]);
    }
  });
}

/** The timer: sends queued refunds. The same key goes with every retry, so money cannot go back twice. */
export async function sendRefunds(ctx: Ctx) {
  const g = await razorpay(ctx);
  if (!g) return;
  const stop = Date.now() + 20_000;
  const due = await ctx.db.q<RefundRow>(
    "select r.*, p.payment_id from refunds r join payments p on p.id = r.payment_row where r.st in ('queued','sent') and r.next_at <= now() order by r.next_at limit 20",
  );
  for (const r of due) {
    if (Date.now() > stop) return;
    try {
      const got = r.gateway_refund
        ? await g.call<GatewayRefund>('GET', `/refunds/${encodeURIComponent(r.gateway_refund)}`)
        : await g.call<GatewayRefund>(
            'POST', `/payments/${encodeURIComponent(r.payment_id)}/refund`,
            { amount: r.amount * 100, speed: 'normal', receipt: `rf${r.id}-${r.round}`, notes: { order: r.order_id, refund: String(r.id) } },
            { 'x-refund-idempotency': `ayodhya-rf-${r.id}-${r.round}-${r.created_at.getTime()}` },
          );
      await applyRefund(ctx.db, r.id, got);
    } catch (e) {
      if (!(e instanceof GatewayError)) throw e;
      ctx.log(`[refunds] ${r.order_id}: ${e.status} ${e.message}`);
      if (e.retry) {
        // Never given up on: only a clear refusal stops the retries.
        const wait = Math.min(2 ** Math.min(r.tries, 9) * 30, 21_600);
        await ctx.db.q('update refunds set tries = tries + 1, note = $3, next_at = now() + make_interval(secs => $2) where id = $1', [r.id, wait, e.message]);
      } else {
        await ctx.db.q("update refunds set st = 'failed', note = $2 where id = $1", [r.id, e.message]);
      }
    }
  }
}

/** The team tries a refused refund again. */
export async function retryRefund(tx: Tx, id: number) {
  const hit = await tx.one("update refunds set st = 'queued', gateway_refund = null, round = round + 1, tries = 0, note = '', next_at = now() where id = $1 and st = 'failed' returning id", [id]);
  if (!hit) throw conflict('Only a failed refund can be tried again.');
}

/** The team gives a refused refund to the wallet instead. */
export async function refundToWallet(tx: Tx, id: number) {
  const r = await tx.one<RefundRow>('select * from refunds where id = $1 for update', [id]);
  if (!r || r.st !== 'failed') throw conflict('Only a failed refund can be moved to the wallet.');
  await moveMoney(tx, r.user_id, 'wallet', r.amount, 'Refund', r.order_id);
  await post(tx, r.order_id, 'Refund moved to wallet', 'system', [
    { account: 'Refunds on the way', debit: r.amount },
    { account: 'Customer wallets', party: `user:${r.user_id}`, credit: r.amount },
  ]);
  await tx.q("update refunds set st = 'wallet', done_at = now() where id = $1", [id]);
  await tell(tx, r.user_id, 'Refund in your wallet', `₹${r.amount} for ${r.order_id} is in your Ayodhya wallet.`, '/wallet');
}
