// The master dashboard's lists and switches, over one day of real trade.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { jpeg, start, type Server } from './help.ts';
import { istDay } from '../src/lib/util.ts';

let s: Server;
let boss: string;
let c: Awaited<ReturnType<Server['newCustomer']>>;
let vendor: string;
let orderId: string;
let parcel: string;
let userId: number;
const SHOP = 'shp_demo2';
before(async () => {
  s = await start();
  boss = await s.admin();
  vendor = await s.shop(2);
  c = await s.newCustomer();
  await s.db.q("insert into products (id, cat, name, img) values ('db1','accessories','Dash Cable','x')");
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ($1,'IT-db1',9,'Dash Cable',100,300,400)", [SHOP]);
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ('db1-a','db1',$1,'IT-db1',300,400,'live')", [SHOP]);
  const placed = await s.ok('POST', '/orders', { token: c.token, body: { items: { db1: 1 }, addressId: c.addressId, payment: 'cod', expectedTotal: 300 } });
  orderId = placed.id;
  parcel = (await s.db.one<{ id: string }>('select id from shipments where order_id = $1', [orderId]))!.id;
  for (const [step, body] of [['accept', {}], ['send', { by: 'Own rider' }], ['deliver', { code: placed.code }]] as const) await s.ok('POST', `/vendor/orders/${parcel}/${step}`, { token: vendor, body });
  await s.ok('POST', '/reviews', { token: c.token, body: { order: orderId, product: 'db1', stars: 4, text: 'Good cable' } });
  userId = (await s.db.one<{ id: number }>('select id from users where phone = $1', [c.phone]))!.id;
});
after(async () => s.stop());

const get = (path: string, token = boss) => s.ok('GET', `/admin/${path}`, { token });
const post = (path: string, body: object = {}, key?: string, token = boss) => s.call('POST', `/admin/${path}`, { token, body, key });

test('every list answers, with a page, a total and no secrets', async () => {
  const today = istDay();
  const lists = [
    'shops', 'listings', 'offers', 'customer-orders', 'orders', 'returns?st=all', 'bookings', 'bookings?st=all', 'tickets', 'stolen-imeis', 'products', 'reviews', 'coupons', 'users',
    'wallet/txns', 'carts?idleHours=0', 'messages', 'payments', 'refunds', 'payouts', 'ledger/entries', 'boosts', 'auctions', 'audit',
  ];
  for (const path of lists) {
    const join = path.includes('?') ? '&' : '?';
    const out = await get(`${path}${join}limit=2&q=&from=2020-01-01&to=${today}`);
    assert.ok(Array.isArray(out.items), path);
    assert.equal(typeof out.total, 'number', path);
    assert.ok(out.items.length <= 2 && (out.next === null || out.total > 2), path);
    await get(`${path}${join}q=zzzz-nothing&after=40`);
  }
  for (const path of ['me', 'stats', 'staff', 'settings', 'system', 'ledger', 'payouts/due', 'analytics', 'search?q=db1', `shops/${SHOP}`, `shops/${SHOP}/offers`, `shops/${SHOP}/staff`, `shops/${SHOP}/ledger`, 'products/db1', `users/${userId}`, `customer-orders/${orderId}`]) await get(path);
  assert.equal((await s.call('GET', '/admin/analytics?from=2020-01-01&to=2026-01-01', { token: boss })).status, 400, 'too long a range');

  const order = await get(`customer-orders/${orderId}`);
  assert.equal(order.code, undefined, 'the delivery code never leaves');
  assert.deepEqual([order.st, order.customer.phone, order.shipments[0].items[0].qty], ['delivered', c.phone, 1]);
  assert.ok(!JSON.stringify(order).includes('"cost"'));
  const list = await get(`customer-orders?q=${c.phone}`);
  assert.deepEqual([list.total, list.counts.delivered, list.items[0].parcels[0].shopId], [1, 1, SHOP]);
  const shop = (await get(`shops?q=${SHOP === 'shp_demo2' ? '9000000002' : ''}`)).items[0];
  assert.deepEqual([shop.id, shop.orders, shop.rating, shop.ratings], [SHOP, 1, 4, 1]);
  const totals = (await get('analytics')).totals;
  assert.deepEqual([totals.orders, totals.sales, totals.delivered], [1, 300, 1]);
  assert.equal((await get('stats')).salesToday, 300);
});

test('each role sees its own part only', async () => {
  const approver = await s.admin('approver');
  const support = await s.admin('support');
  const no = async (token: string, path: string) => assert.equal((await s.call('GET', `/admin/${path}`, { token })).status, 403, path);
  for (const path of ['users', 'payments', 'payouts', 'settings', 'analytics', 'staff', 'connectors']) await no(approver, path);
  for (const path of ['shops', 'products', 'payments', 'payouts', 'messages', 'staff']) await no(support, path);
  assert.equal((await post(`users/${userId}/wallet`, { kind: 'wallet', amount: 10, why: 'x' }, 'k', support)).status, 403);
  assert.equal((await get('search?q=db1', support)).products.length, 0);
  assert.equal((await s.call('PUT', '/admin/settings', { token: await s.admin('admin'), body: { returnDays: 1 } })).status, 403);
});

test('a wallet change happens once, is in the books and never goes below zero', async () => {
  assert.equal((await post(`users/${userId}/wallet`, { kind: 'wallet', amount: 50, why: 'Sorry for the delay' })).status, 400, 'a key is needed');
  const both = await Promise.all([1, 2, 3].map(() => post(`users/${userId}/wallet`, { kind: 'wallet', amount: 50, why: 'Sorry for the delay' }, 'w-1')));
  assert.deepEqual(both.map((r) => r.status), [200, 200, 200]);
  assert.equal((await s.ok('GET', '/wallet', { token: c.token })).balance, 50);
  assert.equal((await post(`users/${userId}/wallet`, { kind: 'wallet', amount: -51, why: 'x' }, 'w-2')).status, 409);
  assert.equal((await post(`users/${userId}/wallet`, { kind: 'wallet', amount: -50, why: 'Added by mistake' }, 'w-3')).status, 200);
  const held = (await s.db.one<{ p: number }>("select coalesce(sum(credit_p - debit_p),0)::bigint as p from journal_lines where account = 'Customer wallets' and party = $1", [`user:${userId}`]))!.p;
  assert.equal(held, 0);
  await s.balanced();
});

test('a listing or boost the team stopped stays stopped, however the shop saves it', async () => {
  assert.equal((await post('offers/db1-a', { st: 'off' })).status, 400, 'why?');
  assert.equal((await post('offers/db1-a', { st: 'off', why: 'Wrong photo' })).status, 200);
  const on = await s.call('POST', '/vendor/listings/IT-db1/state', { token: vendor, body: { st: 'live' } });
  assert.equal(on.status, 409);
  assert.match(on.body.message, /Wrong photo/);
  // Taking it off the list and adding it again does not get round it.
  await s.db.q("delete from offers where id = 'db1-a'");
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ('db1-a','db1',$1,'IT-db1',300,400,'live')", [SHOP]);
  assert.equal((await s.db.one('select st from offers where id = $1', ['db1-a']))!.st, 'off');
  assert.equal((await post('offers/db1-a', { st: 'live' })).status, 200);
  assert.equal((await s.db.one('select st from offers where id = $1', ['db1-a']))!.st, 'live');

  await s.db.q("insert into boosts (shop_id, id, item_id, day_cap) values ($1,'BS-t','IT-db1',50)", [SHOP]);
  assert.equal((await post(`boosts/${SHOP}/BS-t`, { active: false, why: 'Misleading' })).status, 200);
  assert.equal((await s.call('POST', '/vendor/boosts/BS-t', { token: vendor, body: { on: true } })).status, 409);
  assert.equal((await s.call('POST', '/vendor/boosts', { token: vendor, body: { id: 'BS-t', item: 'IT-db1', day: 100 } })).status, 409);
  await s.db.q("update boosts set active = true where id = 'BS-t'");
  assert.equal((await s.db.one('select active from boosts where id = $1', ['BS-t']))!.active, false);
});

test('a hidden review leaves the public page and the average', async () => {
  const id = (await get('reviews')).items[0].id;
  assert.equal((await s.ok('GET', '/products/db1/reviews')).items.length, 1);
  assert.equal((await post(`reviews/${id}`, { hidden: true, why: 'Abuse' })).status, 200);
  assert.equal((await s.ok('GET', '/products/db1/reviews')).items.length, 0);
  assert.equal((await s.db.one("select extra->>'reviews' as n from products where id = 'db1'"))!.n, null);
  assert.equal((await get('reviews?hidden=1')).total, 1);
});

test('the business numbers are really used', async () => {
  await s.ok('PUT', '/admin/settings', { token: boss, body: { returnDays: 0, payoutHoldDays: 0, boostMinPerDay: 80 } });
  assert.equal((await s.call('PUT', '/admin/settings', { token: boss, body: { returnDays: 9 } })).status, 409, 'payouts wait at least as long');
  assert.equal((await s.call('PUT', '/admin/settings', { token: boss, body: { nonsense: 1 } })).status, 400);
  const late = await s.call('POST', '/bookings', { token: c.token, body: { kind: 'return', order: orderId, reason: 'Not working', refundTo: 'wallet', slot: 'Today', photos: [] } });
  assert.equal(late.status, 409);
  const low = await s.call('POST', '/vendor/boosts', { token: vendor, body: { id: 'BS-u', item: 'IT-db1', day: 50 } });
  assert.match(low.body.message, /80/);
  await s.ok('PUT', '/admin/settings', { token: boss, body: { returnDays: 7, payoutHoldDays: 7, boostMinPerDay: 20 } });
});

test('content that prices things is checked before it is saved', async () => {
  const put = (k: string, data: unknown) => s.call('PUT', `/admin/content/${k}`, { token: boss, body: { data } });
  assert.equal((await put('store', { milestones: 'free' })).status, 400);
  assert.equal((await put('store', { milestones: [{ at: 100, off: 500 }] })).status, 400);
  assert.equal((await put('repairs', [{ id: 'screen', n: 'Screen', p: '999' }])).status, 400);
  assert.equal((await put('baseValue', { Apple: -1 })).status, 400);
  assert.equal((await put('store', await get('content/store'))).status, 200, 'what is there now is accepted');
  for (const k of ['repairs', 'baseValue', 'sellBrands']) assert.equal((await put(k, await get(`content/${k}`))).status, 200, k);
});

test('messages reach customers and shops once; photos and reminders work', async () => {
  const msg = { to: 'customers', title: 'Diwali offers', body: 'Visit us this week.' };
  const [a, b] = [await post('messages', msg, 'm-1'), await post('messages', msg, 'm-1')];
  assert.deepEqual(a.body, b.body);
  assert.equal((await s.ok('GET', '/notifications', { token: c.token })).filter((n: any) => n.t === 'Diwali offers').length, 1);
  assert.equal((await post('messages', { to: 'shops', title: 'Hello', body: 'New fees' }, 'm-2')).status, 200);
  assert.equal((await post('messages', { to: 'customer', id: 999999, title: 't', body: 'b' }, 'm-3')).status, 404);
  assert.equal((await get('messages')).total, 2);

  await s.ok('PUT', '/bag', { token: c.token, body: { items: { db1: 2 } } });
  const cart = (await get('carts?idleHours=0')).items[0];
  assert.deepEqual([cart.userId, cart.value, cart.items[0].name], [userId, 600, 'Dash Cable']);
  assert.equal((await post(`carts/${userId}/remind`)).status, 200);
  assert.equal((await post(`carts/${userId}/remind`)).status, 409);

  const put = await s.call('PUT', '/admin/files/banner-1.jpg', { token: boss, image: jpeg });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal((await s.call('GET', put.body.url)).status, 200);
  assert.equal((await s.call('PUT', '/admin/files/..%2Fx.jpg', { token: boss, image: jpeg })).status, 400);
});

test('the team cancels a booking and closes an enquiry', async () => {
  const made = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'repair', brand: 'Apple', model: 'iPhone 13', issues: ['screen'], parts: 'Premium', mode: 'Doorstep', quote: 0, slot: 'Today', addressId: c.addressId } });
  const one = await get(`bookings/${made.id}`);
  assert.deepEqual([one.kind, one.customer, one.secret_enc], ['repair', one.customer, undefined]);
  assert.ok((await get(`bookings/${made.id}/shops`)).items.length > 0);
  assert.equal((await post(`bookings/${made.id}/cancel`, { why: 'Asked on the phone' })).status, 200);
  assert.equal((await post(`bookings/${made.id}/cancel`, { why: 'again' })).status, 409);
  const biz = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'business', name: 'Test Traders', contact: '9876500000', units: 5 } });
  assert.equal((await post(`bookings/${biz.id}/close`, { note: 'Called back' })).status, 200);
});
