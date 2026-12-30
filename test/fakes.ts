// Razorpay and Ola Maps as far as the server can tell, so no test ever calls the real ones.
import { createHmac } from 'node:crypto';

export const KEYS = {
  RAZORPAY_KEY_ID: 'rzp_test_FAKEKEY123456',
  RAZORPAY_KEY_SECRET: 'fake-key-secret-for-tests',
  RAZORPAY_WEBHOOK_SECRET: 'fake-webhook-secret',
  OLA_MAPS_API_KEY: 'fake-ola-key-for-tests',
  SMS_URL: '',
  SMS_TOKEN: '',
  FCM_SERVICE_ACCOUNT: '',
};

type Pay = { id: string; order_id: string; amount: number; currency: string; status: string; method: string };
type Refund = { id: string; payment_id: string; amount: number; status: string; key: string };

export function fakeServices() {
  const orders = new Map<string, { id: string; amount: number; receipt: string }>();
  const payments = new Map<string, Pay>();
  const refunds = new Map<string, Refund>();
  const calls: string[] = [];
  let n = 0;
  const state = {
    /** The gateway cannot be reached. */
    down: false,
    /** New refunds answer with this status. */
    refundStatus: 'processed',
    /** New refunds are refused outright. */
    refuseRefunds: false,
    mapsStatus: 200,
  };

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const no = (status: number, description: string) => json({ error: { description } }, status);

  function razorpay(method: string, path: string, body: any, headers: Record<string, string>) {
    if (headers.authorization !== `Basic ${Buffer.from(`${KEYS.RAZORPAY_KEY_ID}:${KEYS.RAZORPAY_KEY_SECRET}`).toString('base64')}`) return no(401, 'Authentication failed');
    let m;
    if (method === 'POST' && path === '/orders') {
      const o = { id: `order_T${++n}`, amount: body.amount, receipt: body.receipt };
      orders.set(o.id, o);
      return json(o);
    }
    if (path.startsWith('/orders?')) return json({ items: [] });
    if ((m = /^\/orders\/([^/]+)\/payments$/.exec(path))) return json({ items: [...payments.values()].filter((p) => p.order_id === m![1]) });
    if ((m = /^\/payments\/([^/]+)$/.exec(path))) return payments.has(m[1]) ? json(payments.get(m[1])) : no(400, 'The id provided does not exist');
    if ((m = /^\/payments\/([^/]+)\/capture$/.exec(path))) {
      const p = payments.get(m[1])!;
      if (p.status !== 'authorized') return no(400, 'This payment has already been captured');
      p.status = 'captured';
      return json(p);
    }
    if (method === 'POST' && (m = /^\/payments\/([^/]+)\/refund$/.exec(path))) {
      if (state.refuseRefunds) return no(400, 'The payment has been fully refunded already');
      const key = headers['x-refund-idempotency'];
      const same = [...refunds.values()].find((r) => r.key === key);
      if (same) return json(same);
      const back = [...refunds.values()].filter((r) => r.payment_id === m![1]).reduce((a, r) => a + r.amount, 0);
      if (back + body.amount > payments.get(m[1])!.amount) return no(400, 'The refund amount is greater than the payment');
      const r = { id: `rfnd_T${++n}`, payment_id: m[1], amount: body.amount, status: state.refundStatus, key };
      refunds.set(r.id, r);
      return json(r);
    }
    if ((m = /^\/refunds\/([^/]+)$/.exec(path))) return json(refunds.get(m[1]));
    return no(404, 'no such path');
  }

  function ola(url: URL) {
    if (url.searchParams.get('api_key') !== KEYS.OLA_MAPS_API_KEY) return json({ message: 'no' }, 401);
    if (state.mapsStatus !== 200) return json({ message: 'no' }, state.mapsStatus);
    const p = url.pathname;
    const base = 'https://api.olamaps.io/tiles/vector/v1';
    if (p.endsWith('autocomplete')) return json({ predictions: [{ place_id: 'p1', description: 'Civil Lines, Ayodhya, Uttar Pradesh, 224001, India', structured_formatting: { main_text: 'Civil Lines', secondary_text: 'Ayodhya' }, geometry: { location: { lat: 26.77, lng: 82.14 } }, distance_meters: 900 }] });
    if (p.endsWith('reverse-geocode')) {
      const part = (type: string, name: string) => ({ types: [type], long_name: name, short_name: name });
      return json({ results: [{ formatted_address: '12 Lane, Sai Nagar, Ayodhya, Uttar Pradesh, 224123, India', address_components: [part('sublocality', 'Sai Nagar'), part('locality', 'Ayodhya'), part('administrative_area_level_1', 'Uttar Pradesh'), part('postal_code', '224123')] }] });
    }
    if (p.endsWith('directions/basic')) return json({ routes: [{ overview_polyline: 'abc', legs: [{ distance: 6752, duration: 1105 }] }] });
    if (p.endsWith('style.json')) return json({ version: 8, sources: { a: { type: 'vector', url: `${base}/data/planet.json` } }, glyphs: `${base}/fonts/{fontstack}/{range}.pbf`, sprite: `${base}/styles/default-light-standard/sprite?api_key=${KEYS.OLA_MAPS_API_KEY}` });
    if (p.endsWith('planet.json')) return json({ tiles: [`${base}/data/planet/{z}/{x}/{y}.pbf`] });
    if (p.endsWith('.pbf')) return new Response('tile', { headers: { 'content-type': 'application/x-protobuf' } });
    if (p.endsWith('.png')) return new Response('png', { headers: { 'content-type': 'image/png' } });
    return json({ message: 'no' }, 404);
  }

  const http = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push(`${init.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (state.down) throw new TypeError('fetch failed');
    if (url.host === 'api.razorpay.com') {
      return razorpay(init.method ?? 'GET', url.pathname.replace(/^\/v1/, '') + url.search, init.body ? JSON.parse(String(init.body)) : undefined, (init.headers ?? {}) as Record<string, string>);
    }
    if (url.host === 'api.olamaps.io') return ola(url);
    throw new TypeError(`unexpected call to ${url.host}`);
  }) as typeof fetch;

  return {
    http, state, calls, orders, payments, refunds,
    /** The person pays at checkout: what the app would be handed back. */
    pay(orderId: string, status = 'captured') {
      const o = orders.get(orderId)!;
      const p: Pay = { id: `pay_T${++n}`, order_id: orderId, amount: o.amount, currency: 'INR', status, method: 'upi' };
      payments.set(p.id, p);
      return { razorpay_order_id: orderId, razorpay_payment_id: p.id, razorpay_signature: createHmac('sha256', KEYS.RAZORPAY_KEY_SECRET).update(`${orderId}|${p.id}`).digest('hex') };
    },
    /** A webhook as Razorpay would send it. */
    webhook(event: string, payload: object, id: string) {
      const raw = JSON.stringify({ entity: 'event', event, payload });
      return { raw, headers: { 'content-type': 'application/json', 'x-razorpay-event-id': id, 'x-razorpay-signature': createHmac('sha256', KEYS.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex') } };
    },
  };
}
export type Fakes = ReturnType<typeof fakeServices>;
