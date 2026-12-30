// Online payment, from the held stock to money sent back, with every way it can go wrong.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start, type Server } from './help.ts';
import { chores } from '../src/jobs.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

async function sole(id: string, price: number, stock: number, shopNo = 2) {
  const shopId = `shp_demo${shopNo}`;
  await s.db.q("insert into products (id, cat, name, img) values ($1,'accessories','Test Cable','x')", [id]);
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ($1,$2,$3,'Test Cable',$4,$5,$5)", [shopId, `IT-${id}`, stock, Math.round(price / 2), price]);
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ($1,$2,$3,$4,$5,$5,'live')", [`${id}-a`, id, shopId, `IT-${id}`, price]);
  return { pid: id, shopId, item: `IT-${id}` };
}
type C = Awaited<ReturnType<Server['newCustomer']>>;
const place = (c: C, pid: string, total: number, extra: object = {}) => s.ok('POST', '/orders', { token: c.token, body: { items: { [pid]: 1 }, addressId: c.addressId, payment: 'upi', expectedTotal: total, ...extra } });
const stock = async (p: { shopId: string; item: string }) => (await s.db.one('select qty, reserved from stock_items where shop_id = $1 and item_id = $2', [p.shopId, p.item]))!;
const shipments = (orderId: string) => s.db.q('select id, st from shipments where order_id = $1', [orderId]);
const seenByShop = async (orderId: string) => (await s.db.q("select 1 from records where book = 'orders' and data->>'order' = $1", [orderId])).length;
const account = async (name: string) => (await s.db.one<{ p: number }>('select coalesce(sum(debit_p - credit_p),0)::bigint as p from journal_lines where account = $1', [name]))!.p / 100;
const due = (sql: string) => s.db.q(sql);

test('an online order holds stock, stays hidden from the shop, and goes live once when paid', async () => {
  const p = await sole('pay1', 500, 3);
  const c = await s.newCustomer();
  await s.ok('PUT', '/bag', { token: c.token, body: { items: { pay1: 1 } } });
  const placed = await place(c, p.pid, 500);
  assert.equal(placed.st, 'paying');
  assert.equal(placed.paid, false);
  assert.equal(placed.due, 500);
  assert.equal(placed.code, '', 'no delivery code before the money');
  assert.equal(placed.pay.amount, 50_000, 'paise');
  assert.equal(placed.pay.keyId, 'rzp_test_FAKEKEY123456');
  assert.ok(!JSON.stringify(placed).includes('fake-key-secret'));
  assert.deepEqual(await stock(p), { qty: 3, reserved: 1 });
  assert.equal(await seenByShop(placed.id), 0);
  assert.equal((await s.ok('GET', '/bag', { token: c.token })).items.pay1, 1, 'the bag is kept until paid');
  assert.equal((await s.call('POST', `/chat/orders/${placed.id}`, { token: c.token, body: { text: 'hi' } })).status, 409);

  // Asking again gives the same gateway order.
  const again = await s.ok('POST', `/orders/${placed.id}/pay`, { token: c.token });
  assert.equal(again.pay.orderId, placed.pay.orderId);

  const receipt = s.gw.pay(placed.pay.orderId);
  const verify = (body: object, token = c.token) => s.call('POST', `/orders/${placed.id}/pay/verify`, { token, body });
  assert.equal((await verify({ ...receipt, razorpay_signature: 'a'.repeat(64) })).status, 400);
  assert.equal((await verify(receipt, (await s.newCustomer()).token)).status, 404, 'another person cannot confirm it');
  assert.equal(await seenByShop(placed.id), 0);

  // The app, the webhook and the timer all arrive together: it is booked once.
  const hook = s.gw.webhook('payment.captured', { payment: { entity: s.gw.payments.get(receipt.razorpay_payment_id) } }, 'evt_1');
  const bank = await account('Bank');
  const results = await Promise.all([
    verify(receipt), verify(receipt),
    s.app.inject({ method: 'POST', url: '/v1/webhooks/razorpay', headers: hook.headers, payload: hook.raw }),
    s.db.q("update payments set next_check = now() where order_id = $1", [placed.id]).then(() => chores.payments(s.ctx)),
  ]);
  assert.equal((results[0] as any).status, 200);
  assert.equal((results[2] as any).statusCode, 200);
  assert.equal((await account('Bank')) - bank, 500);
  const done = await s.ok('GET', `/orders/${placed.id}`, { token: c.token });
  assert.deepEqual([done.st, done.paid, done.due], ['live', true, 0]);
  assert.match(done.code, /^\d{4}$/);
  assert.equal(await seenByShop(placed.id), 1);
  assert.deepEqual((await shipments(placed.id)).map((x) => x.st), ['new']);
  assert.equal((await s.ok('GET', '/bag', { token: c.token })).items.pay1, undefined);
  assert.equal((await s.call('POST', `/orders/${placed.id}/pay`, { token: c.token })).status, 409);
  await s.balanced();
});

test('a webhook with a wrong signature changes nothing, and an authorised payment is captured', async () => {
  const p = await sole('pay2', 250, 2);
  const c = await s.newCustomer();
  const placed = await place(c, p.pid, 250);
  const receipt = s.gw.pay(placed.pay.orderId, 'authorized');
  const hook = s.gw.webhook('payment.authorized', { payment: { entity: s.gw.payments.get(receipt.razorpay_payment_id) } }, 'evt_2');
  const forged = await s.app.inject({ method: 'POST', url: '/webhooks/razorpay', headers: { ...hook.headers, 'x-razorpay-signature': '0'.repeat(64) }, payload: hook.raw });
  assert.equal(forged.statusCode, 401);
  const tampered = await s.app.inject({ method: 'POST', url: '/webhooks/razorpay', headers: hook.headers, payload: hook.raw.replace('authorized', 'captured') });
  assert.equal(tampered.statusCode, 401);
  assert.equal(await seenByShop(placed.id), 0);
  assert.equal((await s.app.inject({ method: 'POST', url: '/webhooks/razorpay', headers: hook.headers, payload: hook.raw })).statusCode, 200);
  assert.equal(s.gw.payments.get(receipt.razorpay_payment_id)!.status, 'captured');
  assert.equal((await s.ok('GET', `/orders/${placed.id}`, { token: c.token })).st, 'live');
});

test('an unpaid order gives everything back after the time limit, and a late payment is returned', async () => {
  const p = await sole('pay3', 800, 1);
  const c = await s.newCustomer();
  const userId = (await s.db.one<{ id: number }>('select id from users where phone = $1', [c.phone]))!.id;
  await s.db.q('update users set wallet = 100, coins = 500 where id = $1', [userId]);
  const placed = await place(c, p.pid, 650, { useWallet: true, useCoins: true });
  assert.equal(placed.due, 650, '800 less ₹50 of coins and ₹100 of wallet');
  assert.equal((await s.ok('GET', '/wallet', { token: c.token })).balance, 0);

  await due("update orders set created_at = now() - interval '25 minutes' where st = 'paying'");
  await chores.payments(s.ctx);
  const gone = await s.ok('GET', `/orders/${placed.id}`, { token: c.token });
  assert.deepEqual([gone.st, gone.paid, gone.due, gone.total], ['cancelled', false, 0, 0]);
  assert.deepEqual(await stock(p), { qty: 1, reserved: 0 });
  const wallet = await s.ok('GET', '/wallet', { token: c.token });
  assert.deepEqual([wallet.balance, wallet.coins], [100, 500]);
  await s.balanced();

  // The money lands after all: it goes straight back, once.
  s.gw.pay(placed.pay.orderId);
  await due('update payments set next_check = now() where next_check is not null');
  await chores.payments(s.ctx);
  await chores.payments(s.ctx);
  await chores.refunds(s.ctx);
  await chores.refunds(s.ctx);
  const back = [...s.gw.refunds.values()].filter((r) => r.amount === 65_000);
  assert.equal(back.length, 1);
  assert.equal((await s.db.one('select st from refunds where order_id = $1', [placed.id]))!.st, 'done');
  assert.equal((await s.ok('GET', `/orders/${placed.id}`, { token: c.token })).st, 'cancelled');
  assert.equal(await account('Refunds on the way'), 0);
  await s.balanced();
});

test('a second order lets go of the first unpaid one, and cancelling an unpaid order is clean', async () => {
  const p = await sole('pay4', 300, 1);
  const c = await s.newCustomer();
  const first = await place(c, p.pid, 300);
  const second = await place(c, p.pid, 300);
  assert.equal((await s.ok('GET', `/orders/${first.id}`, { token: c.token })).st, 'cancelled');
  assert.deepEqual(await stock(p), { qty: 1, reserved: 1 });
  const out = await s.ok('POST', `/orders/${second.id}/cancel`, { token: c.token });
  assert.equal(out.st, 'cancelled');
  assert.deepEqual(await stock(p), { qty: 1, reserved: 0 });
  assert.equal((await s.call('POST', `/orders/${second.id}/pay`, { token: c.token })).status, 409);
  await s.balanced();
});

test('a paid order that is cancelled is refunded the way it was paid, safely through failures', async () => {
  const p = await sole('pay5', 700, 3);
  const c = await s.newCustomer();
  const placed = await place(c, p.pid, 700);
  await s.payNow(c.token, placed);
  await s.ok('POST', `/orders/${placed.id}/cancel`, { token: c.token });
  assert.equal((await s.ok('GET', '/wallet', { token: c.token })).balance, 0, 'not to the wallet');
  const row = async () => (await s.db.one('select id, st, note, tries from refunds where order_id = $1', [placed.id]))!;
  assert.equal((await row()).st, 'queued');

  s.gw.state.down = true;
  await chores.refunds(s.ctx);
  s.gw.state.down = false;
  assert.deepEqual([(await row()).st, (await row()).tries], ['queued', 1]);

  s.gw.state.refundStatus = 'pending';
  await due('update refunds set next_at = now()');
  await chores.refunds(s.ctx);
  assert.equal((await row()).st, 'sent');
  const made = [...s.gw.refunds.values()].at(-1)!;
  made.status = 'processed';
  const hook = s.gw.webhook('refund.processed', { refund: { entity: made } }, 'evt_refund');
  for (let i = 0; i < 2; i++) assert.equal((await s.app.inject({ method: 'POST', url: '/webhooks/razorpay', headers: hook.headers, payload: hook.raw })).statusCode, 200);
  assert.equal((await row()).st, 'done');
  assert.equal(await account('Refunds on the way'), 0);
  s.gw.state.refundStatus = 'processed';
  await s.balanced();
});

test('a refused refund waits for the team, who can retry it or give it to the wallet', async () => {
  const p = await sole('pay6', 450, 3);
  const c = await s.newCustomer();
  const boss = await s.admin();
  const placed = await place(c, p.pid, 450);
  await s.payNow(c.token, placed);
  await s.ok('POST', `/orders/${placed.id}/cancel`, { token: c.token });
  s.gw.state.refuseRefunds = true;
  await chores.refunds(s.ctx);
  const failed = (await s.ok('GET', '/admin/refunds?st=failed', { token: boss })).items;
  assert.equal(failed.length, 1);
  assert.equal((await s.ok('GET', '/admin/stats', { token: boss })).refundsFailed, 1);
  await s.ok('POST', `/admin/refunds/${failed[0].id}/retry`, { token: boss });
  await chores.refunds(s.ctx);
  s.gw.state.refuseRefunds = false;
  await s.ok('POST', `/admin/refunds/${failed[0].id}/wallet`, { token: boss });
  assert.equal((await s.call('POST', `/admin/refunds/${failed[0].id}/wallet`, { token: boss })).status, 409);
  assert.equal((await s.ok('GET', '/wallet', { token: c.token })).balance, 450);
  assert.equal(await account('Refunds on the way'), 0);
  await s.balanced();
});

test('with the gateway unreachable or switched off, cash on delivery still works', async () => {
  const p = await sole('pay7', 200, 5);
  const c = await s.newCustomer();
  s.gw.state.down = true;
  const r = await s.call('POST', '/orders', { token: c.token, body: { items: { [p.pid]: 1 }, addressId: c.addressId, payment: 'upi', expectedTotal: 200 } });
  assert.equal(r.status, 409);
  assert.ok(r.body.id, 'the held order is named, so the app can try to pay it again');
  s.gw.state.down = false;
  assert.ok((await s.ok('POST', `/orders/${r.body.id}/pay`, { token: c.token })).pay.orderId);

  const boss = await s.admin();
  await s.ok('POST', '/admin/connectors/razorpay/enable', { token: boss, body: { on: false } });
  assert.equal((await s.ok('GET', '/config')).onlinePayments, false);
  assert.equal((await s.call('POST', '/orders', { token: c.token, body: { items: { [p.pid]: 1 }, addressId: c.addressId, payment: 'upi', expectedTotal: 200 } })).status, 400);
  await place(c, p.pid, 200, { payment: 'cod' });
  await s.ok('POST', '/admin/connectors/razorpay/enable', { token: boss, body: { on: true } });
  assert.equal((await s.ok('GET', '/config')).onlinePayments, true);
});
