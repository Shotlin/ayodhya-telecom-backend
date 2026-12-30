// The calls made to Razorpay, and its two signatures. Amounts here are paise, as Razorpay counts.
// Docs: razorpay.com/docs/api (orders, payments, refunds, webhooks).
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Ctx } from '../context.ts';
import { connector } from '../connectors.ts';
import { Fail } from '../lib/http.ts';
import { reach } from '../lib/out.ts';
import type { J } from '../lib/util.ts';

const BASE = 'https://api.razorpay.com/v1';

export type GatewayPayment = { id: string; order_id: string; amount: number; currency: string; status: 'created' | 'authorized' | 'captured' | 'refunded' | 'failed' | string; method?: string };
export type GatewayRefund = { id: string; payment_id: string; amount: number; status: 'pending' | 'processed' | 'failed' | string };

/** `retry` is true when the same call may work later (network, 429, 5xx). */
export class GatewayError extends Error {
  status: number;
  retry: boolean;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.retry = status === 0 || status === 409 || status === 429 || status >= 500;
  }
}

export type Razorpay = {
  keyId: string;
  testMode: boolean;
  keySecret: string;
  webhookSecret: string;
  call<T = J>(method: 'GET' | 'POST', path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
};

/**
 * The gateway with the current keys, or null when there are none. Money already taken can still be checked and
 * refunded after the connector is switched off; `forNew` is for starting a new payment.
 */
export async function razorpay(ctx: Ctx, forNew = false): Promise<Razorpay | null> {
  if (ctx.config.payments === 'none') return null;
  const c = await connector(ctx, 'razorpay');
  if (!c.ready || (forNew && !c.enabled)) return null;
  const { keyId, keySecret, webhookSecret } = c.values;
  const testMode = !keyId.startsWith('rzp_live_');
  // A test key on the live server would take no money and still send the goods.
  if (ctx.config.production && testMode) return null;
  const auth = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  return {
    keyId, keySecret, webhookSecret, testMode,
    async call<T>(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}) {
      let r: Response;
      let json: J | null;
      try {
        // Which kind of call, without the ids in it.
        const what = `Razorpay ${method} ${path.replace(/\/(order|pay|rfnd)_[^/]+/g, '/:id')}`;
        [r, json] = await reach(ctx, what, BASE + path, {
          method, headers: { authorization: auth, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
          body: body ? JSON.stringify(body) : undefined,
        }, async (res) => [res, (await res.json().catch(() => null)) as J | null] as const);
      } catch {
        throw new GatewayError(0, 'Razorpay could not be reached.');
      }
      if (!r.ok || !json) throw new GatewayError(r.ok ? 502 : r.status, String(json?.error?.description ?? `Razorpay answered ${r.status}`).slice(0, 180));
      return json as T;
    },
  };
}

export const online = async (ctx: Ctx) => !!(await razorpay(ctx, true));

export async function mustRazorpay(ctx: Ctx, forNew = false): Promise<Razorpay> {
  const g = await razorpay(ctx, forNew);
  if (!g) throw new Fail(503, 'Online payment is not available just now. Please try cash on delivery.');
  return g;
}

const same = (want: string, got: string) => {
  const a = Buffer.from(want, 'utf8');
  const b = Buffer.from(got, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

/** What checkout hands back after a payment: HMAC of "order_id|payment_id" with the key secret. */
export const checkoutSigned = (g: Razorpay, orderId: string, paymentId: string, signature: string) =>
  same(createHmac('sha256', g.keySecret).update(`${orderId}|${paymentId}`).digest('hex'), signature);

/** A webhook: HMAC of the exact bytes received, with the webhook secret. */
export const webhookSigned = (secret: string, raw: Buffer, signature: string) => !!secret && same(createHmac('sha256', secret).update(raw).digest('hex'), signature);
