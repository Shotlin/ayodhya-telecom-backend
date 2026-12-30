// Many people at once. Whatever the order things happen in: no piece is sold twice, no rupee is
// spent twice, the books balance, and nobody gets a server error.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { imei, start, type Server } from './help.ts';
import { post } from '../src/market/money.ts';

let s: Server;
let boss: string;
type C = Awaited<ReturnType<Server['newCustomer']>>;
let buyers: C[] = [];
before(async () => {
  s = await start();
  boss = await s.admin();
  for (let i = 0; i < 24; i++) buyers.push(await s.newCustomer());
});
after(async () => s.stop());

async function sole(id: string, price: number, stock: number, shopNo: number) {
  const shopId = `shp_demo${shopNo}`;
  await s.db.q("insert into products (id, cat, name, img) values ($1,'accessories','Stress Item','x')", [id]);
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ($1,$2,$3,'Stress Item',$4,$5,$5)", [shopId, `IT-${id}`, stock, Math.round(price / 2), price]);
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ($1,$2,$3,$4,$5,$5,'live')", [`${id}-a`, id, shopId, `IT-${id}`, price]);
  return { pid: id, shopId, item: `IT-${id}` };
}
const order = (c: C, items: Record<string, number>, total: number, extra: object = {}, key?: string) =>
  s.call('POST', '/orders', { token: c.token, key, body: { items, addressId: c.addressId, payment: 'cod', expectedTotal: total, ...extra } });
const count = (rs: { status: number }[]) => rs.reduce<Record<number, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
const noServerErrors = (rs: { status: number; body: unknown }[]) => assert.deepEqual(rs.filter((r) => r.status >= 500).map((r) => r.body), []);
const userId = async (c: C) => (await s.db.one<{ id: number }>('select id from users where phone = $1', [c.phone]))!.id;

test('24 buyers, 5 pieces: exactly 5 orders, and the shelf is never oversold', async () => {
  const p = await sole('st1', 300, 5, 1);
  const rs = await Promise.all(buyers.map((c) => order(c, { [p.pid]: 1 }, 300)));
  noServerErrors(rs);
  assert.deepEqual(count(rs), { 200: 5, 409: 19 });
  assert.deepEqual(await s.db.one('select qty, reserved from stock_items where shop_id = $1 and item_id = $2', [p.shopId, p.item]), { qty: 5, reserved: 5 });
  await s.balanced();
});

test('orders touching two shops in opposite order do not deadlock', async () => {
  await sole('st2', 100, 500, 1);
  await sole('st3', 100, 500, 2);
  const rs = await Promise.all(buyers.map((c, i) => order(c, i % 2 ? { st2: 1, st3: 1 } : { st3: 1, st2: 1 }, 200)));
  noServerErrors(rs);
  assert.deepEqual(count(rs), { 200: 24 });
  await s.balanced();
});

test('one wallet, many orders at once: never spent below zero', async () => {
  await sole('st4', 100, 500, 2);
  const c = buyers[0];
  const id = await userId(c);
  await s.ok('POST', `/admin/users/${id}/wallet`, { token: boss, key: 'stress-w', body: { kind: 'wallet', amount: 250, why: 'For the test' } });
  const rs = await Promise.all(Array.from({ length: 8 }, () => order(c, { st4: 1 }, 100, { useWallet: true })));
  noServerErrors(rs);
  const u = (await s.db.one<{ wallet: number }>('select wallet from users where id = $1', [id]))!;
  const spent = (await s.db.one<{ n: number }>("select coalesce(sum(wallet_used),0)::int as n from orders where user_id = $1 and items->>0 = 'st4' and st <> 'cancelled'", [id]))!.n;
  assert.equal(u.wallet + spent, 250);
  assert.ok(u.wallet >= 0);
  await s.balanced();
});

test('the same order sent 20 times with one key is placed once', async () => {
  await sole('st5', 150, 50, 1);
  const c = buyers[1];
  const rs = await Promise.all(Array.from({ length: 20 }, () => order(c, { st5: 1 }, 150, {}, 'same-order')));
  noServerErrors(rs);
  assert.equal(new Set(rs.map((r) => r.body.id)).size, 1);
  assert.equal((await s.db.one<{ reserved: number }>("select reserved from stock_items where item_id = 'IT-st5'"))!.reserved, 1);
});

test('bids arriving together: one winner at a time, one deposit held for each bidder', async () => {
  const vendor = await s.shop(4);
  await s.ok('POST', '/vendor/sync', { token: vendor, body: { ops: [{ c: 'olds', rid: 'OP-S1', op: 'put', at: Date.now(), r: { name: 'Stress Old Phone', buy: 3000, st: 'stock', cond: 'Good', spent: [], imei: imei(777) } }], since: '0' } });
  const made = await s.ok('POST', '/vendor/auctions', { token: vendor, body: { old: 'OP-S1', start: 4000, reserve: 4500, hours: 2 } });
  const id = made.changes.auctions[0].id;
  const rs = await Promise.all(buyers.map((c, i) => s.call('POST', `/auctions/${id}/bids`, { token: c.token, body: { amount: 4000 + i * 500 } })));
  noServerErrors(rs);
  const a = (await s.db.one<{ bid: number; bids: number; top_user: number }>('select bid, bids, top_user from auctions where id = $1', [id]))!;
  const rows = await s.db.q<{ user_id: number; amount: number }>('select user_id, amount from bids where auction_id = $1 order by id', [id]);
  assert.equal(a.bids, rows.length);
  assert.equal(a.bid, Math.max(...rows.map((r) => r.amount)));
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].amount > rows[i - 1].amount, 'each bid beats the one before');
  await s.balanced();
});

test('many payout presses at once make one payout', async () => {
  await sole('st6', 600, 10, 3);
  const vendor = await s.shop(3);
  const c = buyers[2];
  const real = (await order(c, { st6: 1 }, 600)).body;
  const parcel = (await s.db.one<{ id: string }>('select id from shipments where order_id = $1', [real.id]))!.id;
  for (const [step, body] of [['accept', {}], ['send', { by: 'Own rider' }], ['deliver', { code: real.code }]] as const) await s.ok('POST', `/vendor/orders/${parcel}/${step}`, { token: vendor, body });
  await s.db.q("update shipments set done_at = now() - interval '30 days' where id = $1", [parcel]);
  // Make sure something is owed to this shop: cash on delivery alone leaves the shop owing the fee.
  await s.db.tx((tx) => post(tx, 'stress', 'Money owed for the test', 'system', [{ account: 'Due to shops', party: 'shp_demo3', credit: 5000 }, { account: 'Bank', debit: 5000 }]));
  const rs = await Promise.all(Array.from({ length: 6 }, () => s.call('POST', '/admin/payouts', { token: boss, body: { shopId: 'shp_demo3' } })));
  noServerErrors(rs);
  assert.deepEqual(count(rs), { 200: 1, 409: 5 });
  const made = rs.find((r) => r.status === 200)!.body;
  const sent = await Promise.all(Array.from({ length: 4 }, (_, i) => s.call('POST', `/admin/payouts/${made.id}/sent`, { token: boss, body: { utr: `UTR${i}` } })));
  noServerErrors(sent);
  assert.deepEqual(count(sent), { 200: 1, 409: 3 });
  await s.balanced();
});

test('the same photo saved many times at once, and many readiness checks, all work', async () => {
  await Promise.all(Array.from({ length: 40 }, () => s.ctx.files.put('public/same.jpg', Buffer.from('photo'))));
  assert.equal((await s.ctx.files.get('public/same.jpg'))!.toString(), 'photo');
  const rs = await Promise.all(Array.from({ length: 40 }, () => s.call('GET', '/ready')));
  assert.deepEqual(count(rs), { 200: 40 });
});

test('sign-in guessing from many connections at once is still counted', async () => {
  await s.db.q('delete from rate_hits');
  const rs = await Promise.all(Array.from({ length: 40 }, () => s.call('POST', '/admin/login', { body: { username: 'owner', password: 'wrong-guess-password' } })));
  noServerErrors(rs);
  assert.ok((count(rs)[429] ?? 0) >= 20, JSON.stringify(count(rs)));
});
