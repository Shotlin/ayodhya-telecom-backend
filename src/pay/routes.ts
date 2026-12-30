// Paying for a held order, and Razorpay's webhook.
import { z } from 'zod';
import { customer } from '../auth.ts';
import type { Routes } from '../context.ts';
import { bad, conflict, Fail, limit, missing, need, parse } from '../lib/http.ts';
import type { J } from '../lib/util.ts';
import { orderForCustomer, type OrderRow } from '../market/shipments.ts';
import { applyRefund, captureAndSettle, payFor } from './payments.ts';
import { checkoutSigned, GatewayError, mustRazorpay, razorpay, webhookSigned, type GatewayPayment, type GatewayRefund } from './razorpay.ts';

export const paymentRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const orderOf = async (userId: number, id: string) => {
    const o = await db.one<OrderRow>('select * from orders where id = $1 and user_id = $2', [id, userId]);
    if (!o) throw missing('This order was not found.');
    return o;
  };

  // Opens checkout again for an order still waiting to be paid.
  app.post('/orders/:id/pay', async (req) => {
    const me = await customer(ctx, req);
    const { id } = req.params as { id: string };
    await limit(db, `pay:${me.userId}`, 30, 600);
    const pay = await payFor(ctx, me.userId, id);
    return { ...(await orderForCustomer(db, await orderOf(me.userId, id))), pay };
  });

  // What checkout handed the app after paying. Nothing here is believed until the signature and the gateway agree.
  app.post('/orders/:id/pay/verify', async (req) => {
    const me = await customer(ctx, req);
    const { id } = req.params as { id: string };
    const b = parse(z.object({ razorpay_order_id: need(60), razorpay_payment_id: need(60), razorpay_signature: need(200) }), req.body);
    await limit(db, `pay-verify:${me.userId}`, 60, 600);
    await orderOf(me.userId, id);
    const p = await db.one<{ gateway_order: string }>('select gateway_order from payments where order_id = $1 and gateway_order = $2', [id, b.razorpay_order_id]);
    if (!p) throw bad('This payment does not belong to this order.');
    const g = await mustRazorpay(ctx);
    if (!checkoutSigned(g, p.gateway_order, b.razorpay_payment_id, b.razorpay_signature)) throw bad('This payment could not be confirmed.');
    try {
      let got = await g.call<GatewayPayment>('GET', `/payments/${encodeURIComponent(b.razorpay_payment_id)}`);
      if (got.order_id !== p.gateway_order) throw bad('This payment does not belong to this order.');
      got = await captureAndSettle(ctx, g, got);
      if (got.status !== 'captured') throw conflict('The payment has not gone through yet. We will keep checking.');
    } catch (e) {
      if (!(e instanceof GatewayError)) throw e;
      ctx.log(`[payments] verify ${id}: ${e.status} ${e.message}`);
      throw new Fail(503, 'We could not confirm the payment yet. We will keep checking.');
    }
    return orderForCustomer(db, await orderOf(me.userId, id));
  });

  // Razorpay calls this. It may send the same message again, late, or out of order.
  app.post('/webhooks/razorpay', async (req, reply) => {
    const g = await razorpay(ctx);
    if (!g?.webhookSecret) throw new Fail(503, 'Webhooks are not set up.');
    const raw = (req as { rawBody?: Buffer }).rawBody;
    if (!raw || !webhookSigned(g.webhookSecret, raw, String(req.headers['x-razorpay-signature'] ?? ''))) throw new Fail(401, 'The signature is not right.');
    const eventId = String(req.headers['x-razorpay-event-id'] ?? '').slice(0, 100);
    if (eventId && (await db.one('select 1 from webhook_events where id = $1', [eventId]))) return reply.code(200).send();
    const body = req.body as J;
    const event = String(body.event ?? '');
    const payment = body.payload?.payment?.entity as GatewayPayment | undefined;
    const refund = body.payload?.refund?.entity as (GatewayRefund & { notes?: J }) | undefined;
    // Each of these does nothing the second time, so a failure part way is simply sent again by Razorpay.
    if (payment?.order_id && ['payment.authorized', 'payment.captured', 'order.paid'].includes(event)) await captureAndSettle(ctx, g, payment);
    if (refund?.id && event.startsWith('refund.')) {
      const row = await db.one<{ id: number }>('select id from refunds where gateway_refund = $1 or id = $2', [refund.id, Number(refund.notes?.refund) || 0]);
      if (row) await applyRefund(db, row.id, refund);
    }
    if (eventId) await db.q('insert into webhook_events (id, event) values ($1,$2) on conflict do nothing', [eventId, event.slice(0, 60)]);
    return reply.code(200).send();
  });
};
