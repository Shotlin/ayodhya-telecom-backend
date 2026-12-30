// Junk at every route, as every kind of caller. Whatever is sent, the answer is a plain refusal, never a crash.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start, type Server } from './help.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

const long = 'a'.repeat(5000);
const bodies: (string | undefined)[] = [
  undefined, '{}', '[]', 'null', '"text"', '12', '{', '\u0000', `{"__proto__":{"a":1},"constructor":{"prototype":{}}}`,
  JSON.stringify({ id: '\u0000', text: '\u0000', phone: '\u0000', name: '\u0000', why: '\u0000' }),
  JSON.stringify({ phone: long, code: long, id: long, text: long, why: long, name: long, q: long, items: long }),
  JSON.stringify({ amount: 1e308, expectedTotal: -1, qty: 9e15, price: 'NaN', fee: -5, offer: 1.5, paid: 1e21, stage: 99, data: null, cursor: 'x'.repeat(100), ops: [{}] }),
  JSON.stringify({ cursor: '999999999999999999999_1', ops: [{ c: 'items', rid: '\u0000', op: 'put', r: { up: 1e308 }, at: 1e308 }] }),
  JSON.stringify({ items: { '\u0000': 1 }, addressId: 'ad1', payment: 'cod', expectedTotal: 0, data: { a: '\u0000' }, values: { apiKey: '\u0000' }, ok: 'yes', shopId: "'; drop table users;--" }),
  '['.repeat(20_000) + ']'.repeat(20_000),
];
const params = ['x', '%00', '1e99', '-1', '99999999999999999999', encodeURIComponent("' or 1=1--"), '..%2F..%2Fetc', 'a'.repeat(100)];
const queries = ['', '?after=%00&q=%00&st=%00', '?cursor=abc_def&limit=1e9&before=-1', '?q[]=1&after[a]=2', '?month=%00&from=9999-99-99&to=x&on=x', `?q=${long.slice(0, 1000)}&at=${long.slice(0, 100)}`];

test('no route answers junk with a server error', async () => {
  const customer = (await s.newCustomer()).token;
  const vendor = await s.shop(2);
  const boss = await s.admin();
  const routes = (s.app as unknown as { routeList: { method: any; url: string }[] }).routeList.filter((r) => r.method !== 'OPTIONS');
  assert.ok(routes.length > 100, `${routes.length} routes`);
  const errors: string[] = [];
  let sent = 0;
  for (const r of routes) {
    // Signing the test's own sessions out would hide every check after it.
    if (/logout/.test(r.url)) continue;
    const kinds = r.url.startsWith('/admin') ? [undefined, customer, boss] : r.url.startsWith('/vendor') ? [undefined, customer, vendor] : [undefined, customer, vendor];
    const writes = r.method !== 'GET' && r.method !== 'DELETE';
    for (let i = 0; i < Math.max(params.length, writes ? bodies.length : queries.length); i++) {
      const url = r.url.replace(/:[A-Za-z]+/g, params[i % params.length]).replace('*', params[i % params.length]) + (writes ? '' : queries[i % queries.length]);
      // Limits would answer 429 before the input is ever looked at.
      await s.db.q('delete from rate_hits');
      for (const token of i < 2 ? kinds : kinds.slice(-1)) {
        const headers: Record<string, string> = { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(i % 5 === 4 ? { 'idempotency-key': 'k'.repeat(i * 20) } : {}) };
        const reply = await s.app.inject({ method: r.method, url, headers, payload: writes ? bodies[i % bodies.length] : undefined });
        sent++;
        if (reply.statusCode >= 500 && reply.statusCode !== 503) errors.push(`${r.method} ${r.url} → ${reply.statusCode} param=${params[i % params.length].slice(0, 20)} body=${String(bodies[i % bodies.length]).slice(0, 80)}`);
      }
    }
    // Someone signed out, blocked or suspended by junk would make the rest of the run meaningless.
    assert.equal((await s.call('GET', '/admin/me', { token: boss })).status, 200, `admin signed out after ${r.method} ${r.url}`);
  }
  assert.deepEqual([...new Set(errors)].slice(0, 30), [], `${errors.length} of ${sent} calls failed`);
  await s.balanced();
});
