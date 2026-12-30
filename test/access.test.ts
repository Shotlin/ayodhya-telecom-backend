// Who may do what, and the marketplace flows between customer, shop and team.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chores } from '../src/jobs.ts';
import { totpAt } from '../src/lib/secure.ts';
import { parseId, parseInvoice, parseLabel } from '../src/ocr/parse.ts';
import { imei, jpeg, start, type Server } from './help.ts';

let s: Server;
let boss: string;
before(async () => {
  s = await start();
  boss = await s.admin();
});
after(async () => s.stop());

const act = (token: string, path: string, body: object = {}) => s.call('POST', `/vendor/${path}`, { token, body });
const sync = (token: string, ops: object[] = [], cursor = '') => s.ok('POST', '/vendor/sync', { token, body: { cursor, ops } });
const put = (c: string, rid: string, r: object) => ({ c, rid, op: 'put', at: Date.now(), r });

test('sign-in codes: five wrong tries end a code, and only a few are sent', async () => {
  await s.db.q('delete from rate_hits');
  const phone = '9812345670';
  await s.ok('POST', '/auth/otp', { body: { phone, app: 'customer' } });
  const code = s.ctx.sms.sent!.at(-1)!.code;
  const wrong = code === '0000' ? '1111' : '0000';
  for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/auth/verify', { body: { phone, code: wrong, app: 'customer' } })).status, 400);
  assert.equal((await s.call('POST', '/auth/verify', { body: { phone, code, app: 'customer' } })).status, 400, 'the right code is spent too');
  await s.ok('POST', '/auth/otp', { body: { phone, app: 'customer' } });
  await s.ok('POST', '/auth/otp', { body: { phone, app: 'customer' } });
  assert.equal((await s.call('POST', '/auth/otp', { body: { phone, app: 'customer' } })).status, 429);
  assert.equal((await s.call('GET', '/orders')).status, 401);
  assert.equal((await s.call('GET', '/orders', { token: 'at_made_up' })).status, 401);
});

test('each kind of sign-in opens only its own doors', async () => {
  const c = await s.newCustomer();
  const vendor = await s.shop(1);
  const support = await s.admin('support');
  for (const [token, path] of [[c.token, '/vendor/erp/reports/stock'], [c.token, '/admin/stats'], [vendor, '/orders'], [vendor, '/admin/stats'], [boss, '/orders']] as const) {
    assert.equal((await s.call('GET', path, { token })).status, 403, path);
  }
  assert.equal((await s.call('POST', '/admin/shops/shp_demo1/suspend', { token: support, body: { why: 'x' } })).status, 403);
  assert.equal((await s.call('GET', '/admin/payouts', { token: support })).status, 403);
  await s.ok('POST', '/auth/logout', { token: c.token });
  assert.equal((await s.call('GET', '/orders', { token: c.token })).status, 401);
});

test('a team member with an authenticator needs its code', async () => {
  const { hashPassword, sealJson } = await import('../src/lib/secure.ts');
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  await s.db.q("insert into admins (username, pass_hash, role, totp_secret_enc) values ('two', $1, 'admin', $2)", [await hashPassword('a-long-test-password'), sealJson(s.ctx.config.dataKey, secret)]);
  const body = { username: 'two', password: 'a-long-test-password' };
  assert.equal((await s.call('POST', '/admin/login', { body })).status, 401);
  await s.ok('POST', '/admin/login', { body: { ...body, otp: totpAt(secret, Math.floor(Date.now() / 30_000)) } });
});

test('a new shop can sell only after the team approves it; its papers stay private', async () => {
  await s.db.q('delete from rate_hits');
  const me = await s.signIn('9111111111', 'vendor');
  const t = me.token as string;
  assert.equal(me.st, 'none');
  await s.ok('PUT', '/vendor/files/id1.jpg', { token: t, image: jpeg });
  await s.ok('POST', '/vendor/apply', { token: t, body: { name: 'Naya Mobiles', owner: 'Test Owner', addr: 'Main road, Faizabad', pin: '224001', does: ['Sell phones and accessories', 'Repair phones'], bank: { name: 'Test Owner', ac: '123456789012', ifsc: 'SBIN0000123' }, docs: [{ k: 'Owner ID proof', pic: 'id1.jpg' }] } });
  assert.equal((await act(t, 'listings', { id: 'IT-1', name: 'Case', cat: 'accessories', price: 100 })).status, 403);
  assert.equal((await s.call('POST', '/vendor/sync', { token: t, body: { ops: [put('items', 'IT-1', { name: 'x' })] } })).status, 400);

  const row = (await s.db.one('select id, bank_enc from shops where owner_phone = $1', ['9111111111']))!;
  assert.ok(!row.bank_enc.includes('123456789012'), 'bank details are encrypted');
  assert.equal((await s.call('GET', '/vendor/files/id1.jpg', { token: await s.shop(2) })).status, 404, 'another shop cannot see it');
  assert.equal((await s.call('GET', `/admin/shops/${row.id}/files/id1.jpg`, { token: boss })).status, 200);
  const seen = await s.ok('GET', `/admin/shops/${row.id}`, { token: boss });
  assert.equal(seen.bank.ac, '123456789012');
  assert.ok((await s.ok('GET', '/admin/audit', { token: boss })).items.some((a: any) => a.action === 'paper-viewed'));
  await assert.rejects(s.db.q('delete from audit_log'), 'the log cannot be erased');

  await s.ok('POST', `/admin/shops/${row.id}/approve`, { token: boss, body: {} });
  const books = await sync(t);
  assert.equal(books.changes.shop[0].st, 'approved');

  // A new product waits for approval, then customers see it without the shop's name.
  await sync(t, [put('items', 'IT-1', { name: 'Leather Case X', cat: 'accessories', price: 450, stock: 0 }), put('moves', 'M-1-A', { item: 'IT-1', by: 4, ref: 'A-1' })]);
  await s.ok('POST', '/vendor/listings', { token: t, body: { id: 'IT-1', name: 'Leather Case X', cat: 'accessories', price: 450, mrp: 600 } });
  const find = async () => (await s.ok('GET', '/products?q=leather+case+x')).items[0];
  assert.equal(await find(), undefined);
  const waiting = (await s.ok('GET', '/admin/listings', { token: boss })).items;
  await s.ok('POST', `/admin/listings/${waiting[0].id}/approve`, { token: boss, body: {} });
  const p = await find();
  assert.equal(p.price, 450);
  assert.equal(p.offers[0].stock, 4);
  assert.ok(!JSON.stringify(p).includes('Naya'));
  // A new price or a counter sale shows at once.
  await sync(t, [put('items', 'IT-1', { name: 'Leather Case X', cat: 'accessories', price: 400, stock: 4 }), put('moves', 'M-2-A', { item: 'IT-1', by: -3, ref: 'A-2' })]);
  assert.deepEqual([(await find()).price, (await find()).offers[0].stock], [400, 1]);

  await s.ok('POST', `/admin/shops/${row.id}/suspend`, { token: boss, body: { why: 'Test' } });
  assert.equal(await find(), undefined);
  assert.equal((await s.call('POST', '/vendor/sync', { token: t, body: {} })).status, 401);
});

test('a repair goes to a shop, a new price needs a yes, and numbers never cross over', async () => {
  const c = await s.newCustomer();
  const repairs = (await s.ok('GET', '/bootstrap')).repairs;
  const booked = await s.ok('POST', '/bookings', { token: c.token, key: 'b-1', body: { kind: 'repair', brand: 'Samsung', model: 'Galaxy Test', issues: [repairs[0].id], parts: 'Original', mode: 'Doorstep', quote: 1, addressId: c.addressId, slot: 'Today 6 pm', note: `call ${c.phone}` } });
  assert.match(booked.id, /^RP-\d+$/);
  const shopId = (await s.db.one<{ shop_id: string }>('select shop_id from bookings where id = $1', [booked.id]))!.shop_id;
  const vendor = await s.shop(Number(shopId.at(-1)));
  const seen = (await sync(vendor)).changes.asks.find((a: any) => a.id === booked.id);
  assert.ok(!JSON.stringify(seen).includes(c.phone));

  await s.ok('POST', `/vendor/repairs/${booked.id}/quote`, { token: vendor, body: { price: booked.quote + 500, why: 'Frame is bent' } });
  assert.equal((await act(vendor, `repairs/${booked.id}/done`, { paid: 0 })).status, 409);
  await s.ok('POST', `/bookings/${booked.id}/answer`, { token: c.token, body: { ok: true } });
  await s.ok('POST', `/chat/asks/${booked.id}`, { token: c.token, body: { text: `My number is ${c.phone}` } });
  assert.ok(!JSON.stringify(await s.ok('GET', `/chat/asks/${booked.id}`, { token: c.token })).includes(c.phone));
  await s.ok('POST', `/vendor/repairs/${booked.id}/done`, { token: vendor, body: { paid: 0 } });
  assert.equal(await s.dueToShop(shopId), -Math.round(((booked.quote + 500) * 5) / 100));
  assert.equal((await s.ok('GET', '/bookings', { token: c.token })).repairs[0].st, 7);
  await s.balanced();
});

test('selling an old phone: stolen numbers are refused and payment details stay sealed', async () => {
  const c = await s.newCustomer();
  const boot = await s.ok('GET', '/bootstrap');
  const brand = Object.keys(boot.baseValue)[0];
  const phone = { kind: 'sell', brand, model: boot.sellBrands[brand][0], storage: 128, on: true, screen: 0, body: 0, age: 1, battery: 0, quote: 0, slot: 'Tomorrow', addressId: c.addressId, payout: 'upi', payTo: 'buyer@upi' };
  await s.ok('POST', '/admin/stolen-imeis', { token: boss, body: { imei: imei(900) } });
  assert.equal((await s.call('POST', '/bookings', { token: c.token, body: { ...phone, imei: imei(900) } })).status, 409);
  const made = await s.ok('POST', '/bookings', { token: c.token, body: { ...phone, imei: imei(901) } });
  const row = (await s.db.one<{ shop_id: string; secret_enc: string }>('select shop_id, secret_enc from bookings where id = $1', [made.id]))!;
  assert.ok(!row.secret_enc.includes('buyer@upi'));
  const vendor = await s.shop(Number(row.shop_id.at(-1)));
  const lead = (await sync(vendor)).changes.leads.find((l: any) => l.id === made.id);
  assert.ok(!JSON.stringify(lead).includes('buyer@upi') && !JSON.stringify(lead).includes(c.phone));
  await s.ok('POST', `/vendor/leads/${made.id}/accept`, { token: vendor, body: { offer: made.quote } });
  await s.ok('POST', `/vendor/leads/${made.id}/bought`, { token: vendor, body: { paid: made.quote, imei: imei(901) } });
});

test('an auction: each bid must beat the last, and only the winner can buy', async () => {
  const vendor = await s.shop(4);
  await sync(vendor, [put('olds', 'OP-77', { name: 'Old Test Phone', buy: 3000, st: 'stock', cond: 'Good', spent: [] })]);
  const made = await s.ok('POST', '/vendor/auctions', { token: vendor, body: { old: 'OP-77', start: 4000, reserve: 4500, hours: 2 } });
  const id = made.changes.auctions[0].id;
  const a = await s.newCustomer();
  const b = await s.newCustomer();
  const bid = (who: { token: string }, amount: number) => s.call('POST', `/auctions/${id}/bids`, { token: who.token, body: { amount } });
  assert.equal((await bid(a, 3999)).status, 409);
  assert.equal((await bid(a, 4000)).status, 200);
  const next = (await s.db.one<{ inc: number }>('select inc from auctions where id = $1', [id]))!.inc;
  assert.equal((await bid(b, 4000)).status, 409);
  assert.equal((await bid(b, 4000 + next + 500)).status, 200);
  await s.db.q("update auctions set end_at = now() - interval '1 second' where id = $1", [id]);
  await chores.auctions(s.ctx);
  assert.equal((await s.db.one('select st from auctions where id = $1', [id]))!.st, 'won');
  assert.equal((await bid(a, 9000)).status, 409);
  const price = 4000 + next + 500;
  const item = { items: { [`x-${id}`]: 1 }, payment: 'cod', expectedTotal: price };
  assert.notEqual((await s.call('POST', '/orders', { token: a.token, body: { ...item, addressId: a.addressId } })).status, 200);
  const order = await s.ok('POST', '/orders', { token: b.token, body: { ...item, addressId: b.addressId } });
  assert.equal(order.total, price);
  await s.balanced();
});

test('the highest bidder can still take the buy-now price, even short of one more step', async () => {
  const vendor = await s.shop(4);
  await sync(vendor, [put('olds', 'OP-88', { name: 'Buy Now Phone', buy: 3000, st: 'stock', cond: 'Good', spent: [] })]);
  const made = await s.ok('POST', '/vendor/auctions', { token: vendor, body: { old: 'OP-88', start: 4000, reserve: 4500, buyNow: 6000, hours: 2 } });
  const id = made.changes.auctions.at(-1).id;
  const { buy_now: buy, inc } = (await s.db.one<{ buy_now: number; inc: number }>('select buy_now, inc from auctions where id = $1', [id]))!;
  assert.ok(buy > 0);
  const a = await s.newCustomer();
  const bid = (amount: number) => s.call('POST', `/auctions/${id}/bids`, { token: a.token, body: { amount } });
  const near = buy - Math.floor(inc / 2);
  assert.equal((await bid(near)).status, 200);
  assert.equal((await bid(near + 1)).status, 409, 'still not allowed to outbid themselves');
  const won = await bid(buy);
  assert.deepEqual([won.status, won.body.won, won.body.bid], [200, true, buy]);
  assert.equal((await s.db.one('select st from auctions where id = $1', [id]))!.st, 'won');
  assert.ok(!(await s.ok('GET', '/notifications', { token: a.token })).some((n: any) => n.t === 'You were outbid'));
  await s.balanced();
});

test('a waiting bag is shown to the shop without saying whose it is', async () => {
  const c = await s.newCustomer();
  const pid = (await s.ok('GET', '/bootstrap')).products.find((p: any) => p.offers[0]?.node === 'n2').id;
  await s.ok('PUT', '/bag', { token: c.token, body: { items: { [pid]: 1 } } });
  await s.db.q("update bags set updated_at = now() - interval '4 hours'");
  await chores.waitingBags(s.ctx);
  const shops = await s.db.q<{ shop_id: string; cart_id: string }>('select shop_id, cart_id from cart_owners');
  assert.ok(shops.length >= 1);
  const vendor = await s.shop(Number(shops[0].shop_id.at(-1)));
  const cart = (await sync(vendor)).changes.carts[0];
  assert.ok(!JSON.stringify(cart).includes(c.phone));
  await s.ok('POST', `/vendor/carts/${cart.id}/remind`, { token: vendor, body: { off: 10 } });
  assert.match((await s.ok('GET', '/notifications', { token: c.token }))[0].d, /BAG/);
  await chores.push(s.ctx);
  await chores.cleanup(s.ctx);
});

test('the document reader picks out the facts and never gives back a full Aadhaar number', async () => {
  const bill = parseInvoice(`Sharma Distributors\nTAX INVOICE\nGSTIN: 09AAACH7409R1ZZ\nInvoice No: SD/25-26/114\nDate: 03-Nov-2026\nIMEI ${imei(5)} ${imei(6)}\nGrand Total Rs 45,230.00`);
  assert.deepEqual([bill.supplier, bill.billNo, bill.date, bill.total, bill.imeis.length, bill.state], ['Sharma Distributors', 'SD/25-26/114', '2026-11-03', 45230, 2, 'Uttar Pradesh']);
  const label = parseLabel(`Model: Galaxy A99\nIMEI1: ${imei(7)}\nS/N: R58X90ABCDE\n128 GB\nMRP ₹24,999`);
  assert.deepEqual([label.imeis.length, label.serial, label.storage, label.mrp], [1, 'R58X90ABCDE', '128 GB', 24999]);
  const id = parseId('Government of India\nDOB: 04/05/1990\n2345 6789 0124');
  assert.ok(!JSON.stringify(id).includes('234567890124') && !JSON.stringify(id).includes('2345 6789'));

  const vendor = await s.shop(3);
  const c = await s.newCustomer();
  assert.equal((await s.call('POST', '/ocr/parse', { token: c.token, body: { type: 'label', text: 'x' } })).status, 403);
  assert.equal((await s.ok('POST', '/ocr/parse', { token: vendor, body: { type: 'label', text: `IMEI ${imei(8)}` } })).fields.imeis[0], imei(8));
  assert.equal((await s.call('POST', '/ocr/scan?type=label', { token: vendor, image: jpeg })).status, 503, 'reader switched off in this test');
});

test('bad input is answered politely, without inner details', async () => {
  const c = await s.newCustomer();
  const r = await s.call('POST', '/orders', { token: c.token, body: { items: 'all of it' } });
  assert.equal(r.status, 400);
  assert.equal(typeof r.body.message, 'string');
  assert.equal((await s.call('GET', '/nothing')).status, 404);
  assert.equal((await s.call('GET', '/v1/bootstrap')).status, 200);
});
