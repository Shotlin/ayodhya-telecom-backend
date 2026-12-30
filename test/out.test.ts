// A second try for outside services, but never one that could make an order or a refund twice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reach } from '../src/lib/out.ts';
import type { Ctx } from '../src/context.ts';

function world(...failures: (string | null)[]) {
  const logs: string[] = [];
  let calls = 0;
  const http = (async () => {
    const code = failures[calls++] ?? null;
    if (code) throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
    return new Response('ok');
  }) as typeof fetch;
  return { ctx: { http, log: (s: string) => logs.push(s) } as unknown as Ctx, logs, calls: () => calls };
}
const go = (ctx: Ctx, method: string, repeatable = false) => reach(ctx, 'Test call', 'https://example.invalid/?api_key=SECRET', { method }, (r) => r.text(), repeatable);

test('a read is tried again once, and the reason is written down without the address', async () => {
  const once = world('ECONNRESET');
  assert.equal(await go(once.ctx, 'GET'), 'ok');
  assert.equal(once.calls(), 2);
  assert.match(once.logs[0], /Test call failed \(ECONNRESET\).*trying once more/);
  assert.ok(!once.logs.join().includes('SECRET'));
  const twice = world('ECONNRESET', 'ECONNRESET');
  await assert.rejects(go(twice.ctx, 'GET'));
  assert.equal(twice.calls(), 2);
});

test('a write is sent again only when it certainly never arrived', async () => {
  const lost = world('ECONNRESET');
  await assert.rejects(go(lost.ctx, 'POST'));
  assert.equal(lost.calls(), 1, 'it may have arrived');
  const never = world('UND_ERR_CONNECT_TIMEOUT');
  assert.equal(await go(never.ctx, 'POST'), 'ok');
  assert.equal(never.calls(), 2);
  const asking = world('ECONNRESET');
  assert.equal(await go(asking.ctx, 'POST', true), 'ok');
});
