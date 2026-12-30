// The money path: price, stock, delivery, return, payout.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start, type Server } from './help.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

/** A product with one shop selling it, so the test knows who gets the order. */
async function sole(price: number, stock: number, shopNo = 2, id = 'tp1') {
  const shopId = `shp_demo${shopNo}`;
  await s.db.q("insert into products (id, cat, name, img) values ($1,'accessories','Test Charger','x')", [id]);
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ($1,$2,$3,'Test Charger',$4,$5,$5)", [shopId, `IT-${id}`, stock, Math.round(price / 2), price]);
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ($1,$2,$3,$4,$5,$5,'live')", [`${id}-a`, id, shopId, `IT-${id}`, price]);
  return { pid: id, shopId, item: `IT-${id}` };
}
const stockOf = async (shopId: string, item: string) => (await s.db.one<{ qty: number; reserved: number }>('select qty, reserved from stock_items where shop_id = $1 and item_id = $2', [shopId, item]))!;
const order = (c: { token: string; addressId: string }, pid: string, qty: number, total: number, extra: object = {}) => ({ token: c.token, body: { items: { [pid]: qty }, addressId: c.addressId, payment: 'cod', expectedTotal: total, ...extra } });

test('customers never see a shop name or phone', async () => {
  const boot = await s.ok('GET', '/bootstrap');
  assert.ok(boot.products.length > 10);
  const text = JSON.stringify(boot);
  assert.ok(!text.includes('Sample Shop') && !text.includes('900000000'));
  assert.deepEqual(Object.keys(boot.products[0].offers[0]).sort(), ['eta', 'id', 'mrp', 'node', 'price', 'stock']);
});

test('an order goes from bag to delivered, and the money adds up', async () => {
  const p = await sole(600, 5);
  const c = await s.newCustomer();
  const vendor = await s.shop(2);

  const wrong = await s.call('POST', '/orders', order(c, p.pid, 2, 1));
  assert.equal(wrong.status, 409);
  assert.equal(wrong.body.total, 1150, 'two at 600 less the ₹50 step above ₹999');

  const placed = await s.ok('POST', '/orders', { ...order(c, p.pid, 2, 1150), key: 'k-1' });
  const again = await s.ok('POST', '/orders', { ...order(c, p.pid, 2, 1150), key: 'k-1' });
  assert.equal(again.id, placed.id, 'sent twice, ordered once');
  assert.equal((await s.call('POST', '/orders', { ...order(c, p.pid, 1, 600), key: 'k-1' })).status, 422);
  assert.deepEqual(await stockOf(p.shopId, p.item), { qty: 5, reserved: 2 });
  assert.equal((await s.ok('GET', '/orders', { token: c.token })).items.length, 1);

  const books = await s.ok('POST', '/vendor/sync', { token: vendor, body: {} });
  const mine = books.changes.orders.find((o: any) => o.items[0].name === 'Test Charger');
  assert.ok(!JSON.stringify(mine).includes(c.phone) && !JSON.stringify(mine).includes(placed.code));
  const path = `/vendor/orders/${mine.id}`;

  await s.ok('POST', `${path}/accept`, { token: vendor });
  assert.deepEqual(await stockOf(p.shopId, p.item), { qty: 3, reserved: 0 });
  await s.ok('POST', `${path}/pack`, { token: vendor, body: {} });
  assert.equal((await s.call('POST', `${path}/deliver`, { token: vendor, body: { code: placed.code } })).status, 409, 'not sent out yet');
  await s.ok('POST', `${path}/send`, { token: vendor, body: { by: 'Ayodhya Telecom rider' } });
  const bad = placed.code === '0000' ? '1111' : '0000';
  assert.equal((await s.call('POST', `${path}/deliver`, { token: vendor, body: { code: bad } })).status, 400);
  await s.ok('POST', `${path}/deliver`, { token: vendor, body: { code: placed.code } });

  const done = await s.ok('GET', `/orders/${placed.id}`, { token: c.token });
  assert.equal(done.st, 'delivered');
  await s.balanced();
  // 1150 sold, 5% of the ₹1200 goods kept as fee, the ₹50 step shared.
  const ship = (await s.db.one('select total, fee, net from shipments where id = $1', [mine.id]))!;
  assert.equal(await s.dueToShop(p.shopId), ship.net);
  assert.equal(ship.net, ship.total - ship.fee);
  const user = (await s.db.one('select coins from users where phone = $1', [c.phone]))!;
  assert.equal(user.coins, 11);
});

test('a return gives the money back once and takes it from the shop', async () => {
  const p = await sole(300, 4, 3, 'tp2');
  const c = await s.newCustomer();
  const vendor = await s.shop(3);
  const placed = await s.ok('POST', '/orders', order(c, p.pid, 1, 300));
  const sh = (await s.db.one<{ id: string }>('select id from shipments where order_id = $1', [placed.id]))!.id;
  for (const [step, body] of [['accept', {}], ['send', { by: 'Own rider' }], ['deliver', { code: placed.code }]] as const) {
    await s.ok('POST', `/vendor/orders/${sh}/${step}`, { token: vendor, body });
  }
  // The shop's own rider took the ₹300 in cash, so the shop owes the platform its fee.
  assert.equal(await s.dueToShop(p.shopId), -15);

  const asked = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'return', order: placed.id, reason: 'Not working', refundTo: 'wallet', slot: 'Today 5 pm', photos: [] } });
  assert.equal((await s.call('POST', '/bookings', { token: c.token, body: { kind: 'return', order: placed.id, reason: 'Again', refundTo: 'wallet', slot: 'x', photos: [] } })).status, 409);
  const ret = `/vendor/returns/${asked.id}`;
  await s.ok('POST', `${ret}/answer`, { token: vendor, body: { ok: true } });
  await s.ok('POST', `${ret}/got`, { token: vendor });
  await s.ok('POST', `${ret}/check`, { token: vendor, body: { ok: true } });
  assert.equal((await s.call('POST', `${ret}/check`, { token: vendor, body: { ok: true } })).status, 409);
  assert.equal((await s.ok('GET', '/wallet', { token: c.token })).balance, 300);
  assert.deepEqual(await stockOf(p.shopId, p.item), { qty: 4, reserved: 0 });
  await s.balanced();
  assert.equal(await s.dueToShop(p.shopId), -300, 'the shop holds the cash of goods that came back');
  const books = await s.ok('POST', '/vendor/sync', { token: vendor, body: {} });
  assert.equal(books.changes.orders.find((o: any) => o.id === sh).st, 'back', 'the shop sees it came back');
});

test('cancelling gives the stock back; a paid order is refunded', async () => {
  const p = await sole(400, 2, 4, 'tp3');
  const c = await s.newCustomer();
  const placed = await s.ok('POST', '/orders', order(c, p.pid, 2, 800, { payment: 'upi' }));
  assert.equal((await s.payNow(c.token, placed)).paid, true);
  await s.ok('POST', `/orders/${placed.id}/cancel`, { token: c.token });
  assert.deepEqual(await stockOf(p.shopId, p.item), { qty: 2, reserved: 0 });
  await s.balanced();
  assert.equal((await s.call('POST', `/orders/${placed.id}/cancel`, { token: c.token })).status, 409);
});

test('payout sends what is owed once, after the return window', async () => {
  const p = await sole(1000, 3, 5, 'tp4');
  const c = await s.newCustomer();
  const vendor = await s.shop(5);
  const boss = await s.admin();
  const held = await s.ok('POST', '/orders', order(c, p.pid, 1, 950, { payment: 'upi' }));
  const placed = await s.payNow(c.token, held);
  const sh = (await s.db.one<{ id: string }>('select id from shipments where order_id = $1', [placed.id]))!.id;
  for (const [step, body] of [['accept', {}], ['send', { by: 'Courier', awb: 'T1' }], ['deliver', { code: placed.code }]] as const) {
    await s.ok('POST', `/vendor/orders/${sh}/${step}`, { token: vendor, body });
  }
  const early = await s.call('POST', '/admin/payouts', { token: boss, body: { shopId: p.shopId } });
  assert.equal(early.status, 409, 'still inside the return window');
  await s.db.q("update shipments set done_at = now() - interval '8 days' where id = $1", [sh]);
  const made = await s.ok('POST', '/admin/payouts', { token: boss, body: { shopId: p.shopId } });
  assert.equal(made.amt, await s.dueToShop(p.shopId));
  assert.equal((await s.call('POST', '/admin/payouts', { token: boss, body: { shopId: p.shopId } })).status, 409);
  await s.ok('POST', `/admin/payouts/${made.id}/sent`, { token: boss, body: { utr: 'UTR123' } });
  assert.equal((await s.call('POST', `/admin/payouts/${made.id}/sent`, { token: boss, body: { utr: 'UTR123' } })).status, 409);
  assert.equal(await s.dueToShop(p.shopId), 0);
  await s.balanced();
  const books = await s.ok('POST', '/vendor/sync', { token: vendor, body: {} });
  assert.equal(books.changes.payouts[0].amt, made.amt);
});

test('refusing as out of stock empties the shelf and cancels what nobody else has', async () => {
  const p = await sole(250, 5, 2, 'tp6');
  const c = await s.newCustomer();
  const vendor = await s.shop(2);
  const placed = await s.ok('POST', '/orders', order(c, p.pid, 1, 250));
  const sh = (await s.db.one<{ id: string }>('select id from shipments where order_id = $1', [placed.id]))!.id;
  await s.ok('POST', `/vendor/orders/${sh}/refuse`, { token: vendor, body: { why: 'Out of stock' } });
  assert.deepEqual(await stockOf(p.shopId, p.item), { qty: 0, reserved: 0 });
  assert.equal((await s.ok('GET', `/orders/${placed.id}`, { token: c.token })).st, 'cancelled');
});

test('a map point on an address is kept and comes back with the order', async () => {
  const p = await sole(200, 3, 1, 'tp7');
  const c = await s.newCustomer();
  const body = { tag: 'Home', line: '4 Map Road', area: 'Civil Lines', pin: '224001' };
  assert.equal((await s.call('POST', '/addresses', { token: c.token, body: { ...body, lat: 26.79 } })).status, 400, 'both or neither');
  assert.equal((await s.call('POST', '/addresses', { token: c.token, body: { ...body, lat: 126, lng: 82 } })).status, 400);
  const a = await s.ok('POST', '/addresses', { token: c.token, body: { ...body, lat: 26.7922, lng: 82.1998 } });
  assert.deepEqual([a.lat, a.lng], [26.7922, 82.1998]);
  const placed = await s.ok('POST', '/orders', order({ token: c.token, addressId: a.id }, p.pid, 1, 200));
  const got = await s.ok('GET', `/orders/${placed.id}`, { token: c.token });
  assert.deepEqual(got.to, { tag: 'Home', line: '4 Map Road', area: 'Civil Lines', lat: 26.7922, lng: 82.1998 });
  assert.equal((await s.ok('GET', '/orders', { token: c.token })).items[0].to.lat, 26.7922);
  const moved = await s.ok('PUT', `/addresses/${a.id}`, { token: c.token, body });
  assert.equal(moved.lat, undefined, 'a changed address drops the old point');
});

test('two buyers reaching for the last piece: one gets it', async () => {
  const p = await sole(200, 1, 1, 'tp5');
  const buyers = [await s.newCustomer(), await s.newCustomer(), await s.newCustomer(), await s.newCustomer()];
  const results = await Promise.all(buyers.map((c) => s.call('POST', '/orders', order(c, p.pid, 1, 200))));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  assert.deepEqual(await stockOf(p.shopId, p.item), { qty: 1, reserved: 1 });
});
