// Exchanges that order the new phone, paid boosts, and loyalty coins on bills made on the server.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chores } from '../src/jobs.ts';
import { imei, start, type Server } from './help.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

type Buyer = { token: string; addressId: string };

/** A new phone that only one sample shop sells, so the test knows who gets the order. */
async function newPhone(id: string, price: number, stock: number, shopNo = 2) {
  const shopId = `shp_demo${shopNo}`;
  await s.db.q("insert into products (id, cat, name, img) values ($1,'mobile','Test Phone','x')", [id]);
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ($1,$2,$3,'Test Phone',$4,$5,$5)", [shopId, `IT-${id}`, stock, Math.round(price / 2), price]);
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ($1,$2,$3,$4,$5,$5,'live')", [`${id}-a`, id, shopId, `IT-${id}`, price]);
  return { pid: id, shopId, item: `IT-${id}` };
}
const stockOf = async (p: { shopId: string; item: string }) => (await s.db.one<{ qty: number; reserved: number }>('select qty, reserved from stock_items where shop_id = $1 and item_id = $2', [p.shopId, p.item]))!;
/** Buys one for cash at whatever the server says the bag costs. */
async function buy(c: Buyer, pid: string) {
  const body = { items: { [pid]: 1 }, addressId: c.addressId, payment: 'cod' };
  const asked = await s.call('POST', '/orders', { token: c.token, body: { ...body, expectedTotal: 0 } });
  return s.ok('POST', '/orders', { token: c.token, body: { ...body, expectedTotal: asked.body.due } });
}
const balance = async (c: Buyer) => (await s.ok('GET', '/wallet', { token: c.token })).balance as number;

const oldPhone = { brand: 'Apple', model: 'iPhone 11', storage: 64, on: true, screen: 0, body: 0, age: 0, battery: 0, faults: [], kit: [] };
const exchange = (c: Buyer, pid: string, extra: object = {}) => s.ok('POST', '/bookings', { token: c.token, body: { kind: 'exchange', ...oldPhone, quote: 0, new: pid, slot: 'Today 5 pm', addressId: c.addressId, payment: 'cash', photos: [], ...extra } });
const trade = async (c: Buyer, id: string) => (await s.ok('GET', '/bookings', { token: c.token })).trades.find((t: any) => t.id === id);
const orderOf = async (bookingId: string) => (await s.db.one<{ order_id: string | null }>('select order_id from bookings where id = $1', [bookingId]))!.order_id;
const shipmentOf = async (orderId: string) => (await s.db.one<{ id: string; shop_id: string; net: number }>("select id, shop_id, net from shipments where order_id = $1 and st <> 'off'", [orderId]))!;
const lead = (shopNo: number, token: string, id: string, step: string, body: object = {}) => s.call('POST', `/vendor/leads/${id}/${step}`, { token, body });

test('an agreed exchange orders the new phone, and it is handed over only for the old one', async () => {
  const p = await newPhone('xp1', 30_000, 3);
  const c = await s.newCustomer();
  const vendor = await s.shop(2);
  const booked = await exchange(c, p.pid);
  assert.match(booked.id, /^EX-/);
  const value = booked.quote as number;
  assert.equal(booked.due, 30_000 - value - 3000);
  assert.equal((await s.db.one('select shop_id from bookings where id = $1', [booked.id]))!.shop_id, p.shopId, 'the shop that can also deliver is asked');
  assert.equal(await orderOf(booked.id), null, 'nothing is ordered before the price is agreed');

  assert.equal((await lead(2, vendor, booked.id, 'accept', { offer: value })).status, 200);
  const orderId = (await orderOf(booked.id))!;
  const order = await s.ok('GET', `/orders/${orderId}`, { token: c.token });
  assert.equal(order.total, 30_000 - value - 3000);
  assert.equal(order.due, order.total, 'paid at the door');
  assert.equal(order.exchange, booked.id);
  assert.deepEqual(await stockOf(p), { qty: 3, reserved: 1 });
  assert.equal((await trade(c, booked.id)).order, orderId);

  const sh = await shipmentOf(orderId);
  const books = await s.ok('POST', '/vendor/sync', { token: vendor, body: {} });
  const mine = books.changes.orders.find((o: any) => o.id === sh.id);
  assert.equal(mine.swap, booked.id);
  assert.equal(mine.total, order.total, 'the shop collects only the balance');
  assert.equal(books.changes.leads.find((l: any) => l.id === booked.id).swap, true);

  const at = `/vendor/orders/${sh.id}`;
  await s.ok('POST', `${at}/accept`, { token: vendor });
  await s.ok('POST', `${at}/send`, { token: vendor, body: { by: 'Ayodhya Telecom rider' } });
  assert.equal((await s.call('POST', `${at}/deliver`, { token: vendor, body: { code: order.code } })).status, 409, 'old phone first');
  assert.equal((await lead(2, vendor, booked.id, 'bought', { paid: value - 500, imei: imei(20) })).status, 409, 'not the agreed price');
  assert.equal((await lead(2, vendor, booked.id, 'bought', { paid: value, imei: imei(20), old: 'OP-1' })).status, 200);
  await s.ok('POST', `${at}/deliver`, { token: vendor, body: { code: order.code } });

  await s.balanced();
  assert.equal(await s.dueToShop(p.shopId), sh.net - value, 'paid for the new phone, less the old one it kept');
  const given = (await s.db.one<{ p: number }>("select coalesce(sum(debit_p - credit_p),0)::bigint as p from journal_lines where account = 'Discounts given'"))!.p / 100;
  assert.equal(given, 3000, 'only the bonus is a discount');

  // Returned: the cash paid and the old phone's value come back, not the bonus.
  const asked = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'return', order: orderId, reason: 'Not working', refundTo: 'wallet', slot: 'Today', photos: [] } });
  for (const [step, body] of [['answer', { ok: true }], ['got', {}], ['check', { ok: true }]] as const) await s.ok('POST', `/vendor/returns/${asked.id}/${step}`, { token: vendor, body });
  assert.equal(await balance(c), 27_000);
  await s.balanced();
});

test('a changed price waits for a yes; at the door it can change again', async () => {
  const p = await newPhone('xp2', 30_000, 2);
  const c = await s.newCustomer();
  const vendor = await s.shop(2);
  const booked = await exchange(c, p.pid);
  const lower = booked.quote - 1000;
  assert.equal((await lead(2, vendor, booked.id, 'accept', { offer: lower, why: 'Scratches' })).status, 200);
  assert.equal(await orderOf(booked.id), null);
  assert.equal((await trade(c, booked.id)).due, 30_000 - lower - 3000);
  const yes = await s.ok('POST', `/bookings/${booked.id}/answer`, { token: c.token, body: { ok: true } });
  assert.equal((await s.ok('GET', `/orders/${yes.order}`, { token: c.token })).total, 30_000 - lower - 3000);

  const lowest = lower - 1000;
  assert.equal((await lead(2, vendor, booked.id, 'accept', { offer: lowest, why: 'Battery swollen' })).status, 200);
  assert.equal((await s.ok('GET', `/orders/${yes.order}`, { token: c.token })).st, 'cancelled');
  assert.deepEqual(await stockOf(p), { qty: 2, reserved: 0 });
  assert.equal((await trade(c, booked.id)).waiting, true);
  const again = await s.ok('POST', `/bookings/${booked.id}/answer`, { token: c.token, body: { ok: true } });
  assert.notEqual(again.order, yes.order);
  assert.deepEqual(await stockOf(p), { qty: 2, reserved: 1 });

  await s.ok('POST', `/bookings/${booked.id}/cancel`, { token: c.token });
  assert.equal((await s.ok('GET', `/orders/${again.order}`, { token: c.token })).st, 'cancelled');
  assert.deepEqual(await stockOf(p), { qty: 2, reserved: 0 });
  await s.balanced();
});

test('cancelling the order ends the exchange; a phone already collected becomes wallet money', async () => {
  const p = await newPhone('xp3', 30_000, 3);
  const c = await s.newCustomer();
  const vendor = await s.shop(2);
  const first = await exchange(c, p.pid);
  await lead(2, vendor, first.id, 'accept', { offer: first.quote });
  await s.ok('POST', `/orders/${await orderOf(first.id)}/cancel`, { token: c.token });
  assert.equal((await trade(c, first.id)).off, true);
  assert.equal(await balance(c), 0);

  const second = await exchange(c, p.pid);
  await lead(2, vendor, second.id, 'accept', { offer: second.quote });
  const orderId = await orderOf(second.id);
  assert.equal((await lead(2, vendor, second.id, 'bought', { paid: second.quote, imei: imei(21) })).status, 200);
  await s.ok('POST', `/orders/${orderId}/cancel`, { token: c.token });
  assert.equal(await balance(c), second.quote);
  assert.deepEqual(await stockOf(p), { qty: 3, reserved: 0 });
  await s.balanced();
});

test('an old phone worth more than the new one puts the difference in the wallet', async () => {
  const p = await newPhone('xp4', 12_000, 1);
  const c = await s.newCustomer();
  const vendor = await s.shop(2);
  const booked = await exchange(c, p.pid);
  const over = booked.quote + 3000 - 12_000;
  assert.ok(over > 0);
  await lead(2, vendor, booked.id, 'accept', { offer: booked.quote });
  const orderId = (await orderOf(booked.id))!;
  const order = await s.ok('GET', `/orders/${orderId}`, { token: c.token });
  assert.equal(order.total, 0);
  assert.equal(order.paid, true);
  assert.equal(await balance(c), 0, 'nothing before the old phone is in hand');
  await lead(2, vendor, booked.id, 'bought', { paid: booked.quote, imei: imei(22) });
  assert.equal(await balance(c), over);
  await s.balanced();
});

test('the last new phone gone before the price is agreed calls the exchange off', async () => {
  const p = await newPhone('xp5', 30_000, 1);
  const c = await s.newCustomer();
  const other = await s.newCustomer();
  const vendor = await s.shop(2);
  const booked = await exchange(c, p.pid);
  await buy(other, p.pid);
  assert.equal((await lead(2, vendor, booked.id, 'accept', { offer: booked.quote })).status, 200);
  const t = await trade(c, booked.id);
  assert.equal(t.off, true);
  assert.match(t.why, /no longer in stock/);
  assert.equal(await orderOf(booked.id), null);
});

test('a boosted product leads the list and the shop pays once for each visitor', async () => {
  const shopId = 'shp_demo1';
  const vendor = await s.shop(1);
  const start = (id: string, item: string, day: number) => s.call('POST', '/vendor/boosts', { token: vendor, body: { id, item, day } });
  assert.equal((await start('F-1', 'IT-m2', 5)).status, 400, 'under the least a day');
  assert.equal((await start('F-1', 'IT-nothing', 50)).status, 409);
  assert.equal((await start('F-1', 'IT-m2', 20)).status, 200);
  assert.equal((await start('F-2', 'IT-m2', 20)).status, 409, 'one boost for a product');

  const boot = await s.ok('GET', '/bootstrap');
  assert.equal(boot.products[0].id, 'm2');
  assert.equal(boot.products[0].ad, true);
  const seen: string[] = [];
  let cursor = '';
  do {
    const page = await s.ok('GET', `/products?cat=mobile&limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    seen.push(...page.items.map((x: any) => x.id));
    cursor = page.next ?? '';
  } while (cursor);
  assert.equal(seen[0], 'm2');
  assert.equal(new Set(seen).size, seen.length, 'no product twice');
  assert.equal(seen.length, (await s.ok('GET', '/products?cat=mobile&limit=60')).items.length, 'none left out');

  const before = await s.dueToShop(shopId);
  await s.ok('POST', '/products/m2/open');
  await s.ok('POST', '/products/m2/open');
  const c = await s.newCustomer();
  await s.ok('POST', '/products/m2/open', { token: c.token });
  await s.ok('POST', '/products/m2/open', { token: vendor });
  assert.equal(await s.dueToShop(shopId), before - 4, 'two visitors; a shop does not count');
  await s.balanced();

  await buy(c, 'm2');
  await chores.ads(s.ctx);
  const books = await s.ok('POST', '/vendor/sync', { token: vendor, body: {} });
  const rec = books.changes.boosts.find((b: any) => b.id === 'F-1');
  assert.equal(rec.clicks, 2);
  assert.equal(rec.spent, 4);
  assert.equal(rec.orders, 1);
  assert.ok(rec.views >= 2);
  assert.deepEqual(books.changes.adbook.map((w: any) => [w.amt, w.from]), [[-4, 'payout']]);
  const trial = await s.ok('GET', '/vendor/erp/reports/trial-balance', { token: vendor });
  assert.ok(!JSON.stringify(trial).includes('Advert money'));

  // The day's money is spent: it stops showing and stops charging.
  await s.db.q("update boosts set day_spent = day_cap where id = 'F-1'");
  assert.equal((await s.ok('GET', '/products/m2')).ad, undefined);
  await s.ok('POST', '/products/m2/open', { token: (await s.newCustomer()).token });
  assert.equal(await s.dueToShop(shopId), before - 4, 'no more charges today');
});

test('a boost runs only while that shop is the one selling', async () => {
  const four = await s.shop(4); // m1 is cheaper at another shop
  await s.ok('POST', '/vendor/boosts', { token: four, body: { id: 'F-9', item: 'IT-m1', day: 50 } });
  assert.equal((await s.ok('GET', '/products/m1')).ad, undefined);
  await s.ok('POST', '/vendor/boosts/F-9', { token: four, body: { on: false } });
  assert.equal((await s.db.one<{ active: boolean }>("select active from boosts where id = 'F-9'"))!.active, false);
});

test('a bill made on the server gives loyalty coins by the shop rule', async () => {
  const vendor = await s.shop(3);
  const bill = (body: object) => s.ok('POST', '/vendor/erp/bill', { token: vendor, body: { items: [{ name: 'Screen guard', price: 250, qty: 2 }], mode: 'Cash', ...body } });
  const first = await bill({ name: 'Counter Buyer', phone: '9812345670' });
  assert.equal(first.coins, 25, '5 for the bill and 20 to welcome');
  const second = await bill({ phone: '9812345670' });
  assert.equal(second.coins, 5);
  assert.equal((await bill({})).coins, undefined, 'a walk-in has nowhere to keep them');
  const sync = await s.ok('POST', '/vendor/sync', { token: vendor, body: {} });
  assert.deepEqual(sync.changes.coins.map((x: any) => x.n).sort((a: number, b: number) => a - b), [5, 25]);
  await s.ok('POST', '/vendor/sync', { token: vendor, body: { ops: [{ c: 'shop', rid: 'shop', op: 'put', at: Date.now() + 1000, r: { coins: { on: false } } }] } });
  assert.equal((await bill({ phone: '9812345670' })).coins, undefined);
});
