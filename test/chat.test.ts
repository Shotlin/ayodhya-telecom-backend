// Chat about orders and returns, what buyers said about a product, and job cards made after a yes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start, type Server } from './help.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

const sync = (token: string, ops: object[] = []) => s.ok('POST', '/vendor/sync', { token, body: { ops } });
const shopNo = (id: string) => Number(id.replace('shp_demo', ''));

test('a customer and a shop talk about an order and then about its return', async () => {
  await s.db.q("insert into products (id, cat, name, img, extra) values ('ch1','mobile','Chat Phone','x','{\"options\":[\"256\"]}')");
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ('shp_demo2','IT-ch1',5,'Chat Phone',500,1000,1000)");
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ('ch1-a','ch1','shp_demo2','IT-ch1',1000,1000,'live')");
  assert.deepEqual((await s.ok('GET', '/products/ch1')).options, ['256'], 'the app is told what it may ask for');

  const c = await s.newCustomer();
  const vendor = await s.shop(2);
  const body = { items: { ch1: 1 }, addressId: c.addressId, payment: 'cod' };
  const asked = await s.call('POST', '/orders', { token: c.token, body: { ...body, expectedTotal: 0 } });
  const order = await s.ok('POST', '/orders', { token: c.token, body: { ...body, expectedTotal: asked.body.due } });
  const sh = (await s.db.one<{ id: string }>('select id from shipments where order_id = $1', [order.id]))!.id;

  await s.ok('POST', `/chat/orders/${order.id}`, { token: c.token, body: { text: 'Call me on 98765 43210 please' } });
  await s.ok('POST', `/vendor/chat/orders/${sh}`, { token: vendor, body: { text: 'Leaving in ten minutes' } });
  const thread = await s.ok('GET', `/chat/orders/${order.id}`, { token: c.token });
  assert.deepEqual(thread.map((m: any) => m.me), [true, false]);
  assert.ok(!thread[0].x.includes('43210'), 'numbers are hidden');
  const kept = (await sync(vendor)).changes.orders.find((o: any) => o.id === sh);
  assert.deepEqual(kept.msgs.map((m: any) => m.me), [false, true], 'the shop sees its own side as me');

  assert.equal((await s.call('POST', `/vendor/chat/orders/${sh}`, { token: await s.shop(1), body: { text: 'hi' } })).status, 404, "not another shop's order");
  const other = await s.newCustomer();
  assert.equal((await s.call('GET', `/chat/orders/${order.id}`, { token: other.token })).status, 404);

  const at = `/vendor/orders/${sh}`;
  await s.ok('POST', `${at}/accept`, { token: vendor });
  await s.ok('POST', `${at}/send`, { token: vendor, body: { by: 'Ayodhya Telecom rider' } });
  await s.ok('POST', `${at}/deliver`, { token: vendor, body: { code: order.code } });
  const back = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'return', order: order.id, reason: 'Not working', refundTo: 'wallet', slot: 'Today', photos: [] } });
  await s.ok('POST', `/chat/returns/${back.id}`, { token: c.token, body: { text: 'It does not charge' } });
  await s.ok('POST', `/vendor/chat/returns/${back.id}`, { token: vendor, body: { text: 'We will check it' } });
  assert.deepEqual((await s.ok('GET', `/chat/returns/${back.id}`, { token: c.token })).map((m: any) => [m.me, m.x]), [[true, 'It does not charge'], [false, 'We will check it']]);
  assert.equal((await s.call('GET', `/chat/returns/${back.id}`, { token: other.token })).status, 404);

  await s.ok('POST', '/reviews', { token: c.token, body: { order: order.id, product: 'ch1', stars: 4, text: 'Good' } });
  await s.db.q("update users set name = 'Asha Verma' where phone like $1", [`%${c.phone}`]);
  const said = await s.ok('GET', '/products/ch1/reviews');
  assert.deepEqual(said.counts, [0, 1, 0, 0, 0]);
  assert.deepEqual([said.items[0].name, said.items[0].stars, said.items[0].text], ['Asha', 4, 'Good']);
});

test('a job card made after the customer said yes is noted on the request', async () => {
  const c = await s.newCustomer();
  const booked = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'repair', brand: 'Apple', model: 'iPhone 11', issues: ['screen'], parts: 'Original', mode: 'Doorstep', quote: 0, slot: 'Today 5 pm', addressId: c.addressId, photos: [] } });
  const shopId = (await s.db.one<{ shop_id: string }>('select shop_id from bookings where id = $1', [booked.id]))!.shop_id;
  const vendor = await s.shop(shopNo(shopId));
  assert.equal((await sync(vendor)).changes.asks.find((a: any) => a.id === booked.id).mode, 'Doorstep');
  await s.ok('POST', `/vendor/repairs/${booked.id}/quote`, { token: vendor, body: { price: booked.quote + 500, why: 'Frame is bent' } });
  await s.ok('POST', `/bookings/${booked.id}/answer`, { token: c.token, body: { ok: true } });
  await sync(vendor, [{ c: 'jobs', rid: 'J-77', op: 'put', at: Date.now() + 1000, r: { ask: booked.id, stage: 1 } }]);
  await s.ok('POST', '/vendor/repairs/J-77/stage', { token: vendor, body: { stage: 4 } });
  assert.equal((await sync(vendor)).changes.asks.find((a: any) => a.id === booked.id).job, 'J-77');
});

test("an online repair's fee is owed to the team, not paid in cash", async () => {
  const c = await s.newCustomer();
  const booked = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'repair', brand: 'Apple', model: 'iPhone 11', issues: ['screen'], parts: 'Original', mode: 'Doorstep', quote: 0, slot: 'Today 5 pm', addressId: c.addressId, photos: [] } });
  const shopId = (await s.db.one<{ shop_id: string }>('select shop_id from bookings where id = $1', [booked.id]))!.shop_id;
  const vendor = await s.shop(shopNo(shopId));
  const balances = async () => {
    const lines = (await s.ok('GET', '/vendor/erp/reports/journal', { token: vendor })).entries.flatMap((e: any) => e.lines);
    return (account: string) => lines.filter((l: any) => l.account === account).reduce((a: number, l: any) => a + l.debit - l.credit, 0);
  };
  const before = await balances();
  const owedBefore = await s.dueToShop(shopId);
  await s.ok('POST', `/vendor/repairs/${booked.id}/accept`, { token: vendor, body: { job: 'J-88' } });
  await s.ok('POST', `/vendor/repairs/${booked.id}/done`, { token: vendor, body: { paid: 2000 } });
  const fee = owedBefore - (await s.dueToShop(shopId));
  assert.ok(fee > 0);
  await sync(vendor, [{ c: 'jobs', rid: 'J-88', op: 'put', at: Date.now() + 1000, r: { ask: booked.id, src: 'online', st: 'out', issues: [{ n: 'screen', p: 2000 }], paid: 2000, mode: 'Cash', fee } }]);
  const after = await balances();
  assert.equal(after('Online fees') - before('Online fees'), fee);
  assert.equal(after('Cash') - before('Cash'), 2000, 'the whole bill stays in the drawer');
  assert.equal(after('Ayodhya Telecom owes you') - before('Ayodhya Telecom owes you'), -fee);
});

test('cash a rider kept can leave the shop owing, and the books say so', async () => {
  const vendor = await s.shop(3);
  const owes = async () => {
    const lines = (await s.ok('GET', '/vendor/erp/reports/journal', { token: vendor })).entries.flatMap((e: any) => e.lines);
    return lines.filter((l: any) => l.account === 'Ayodhya Telecom owes you').reduce((a: number, l: any) => a + l.debit - l.credit, 0);
  };
  const before = await owes();
  // A delivered order as the server writes it: the rider kept 899, the shop's share was 854.
  const { Books } = await import('../src/books/store.ts');
  await s.db.tx((tx) => new Books(tx, s.ctx, 'shp_demo3', 'system').put('orders', 'SH-9001', { st: 'done', net: 854, fee: 45, cash: 899, items: [], at: Date.now() }));
  assert.equal((await owes()) - before, -45);
});

test('cash a rider kept on a returned order comes off the next payout', async () => {
  await s.db.q("insert into products (id, cat, name, img) values ('po1','mobile','Payout Phone','x')");
  await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ('shp_demo4','IT-po1',9,'Payout Phone',500,1000,1000)");
  await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ('po1-a','po1','shp_demo4','IT-po1',1000,1000,'live')");
  await s.db.q("update shops set fee_pct = 8 where id = 'shp_demo4'");
  const c = await s.newCustomer();
  const vendor = await s.shop(4);
  const admin = await s.admin();
  const deliver = async (by: string) => {
    const body = { items: { po1: 1 }, addressId: c.addressId, payment: 'cod' };
    const asked = await s.call('POST', '/orders', { token: c.token, body: { ...body, expectedTotal: 0 } });
    const order = await s.ok('POST', '/orders', { token: c.token, body: { ...body, expectedTotal: asked.body.due } });
    const sh = (await s.db.one<{ id: string; net: number }>('select id, net from shipments where order_id = $1', [order.id]))!;
    await s.ok('POST', `/vendor/orders/${sh.id}/accept`, { token: vendor });
    await s.ok('POST', `/vendor/orders/${sh.id}/send`, { token: vendor, body: { by, rider: 'Ram', phone: '9876500000' } });
    await s.ok('POST', `/vendor/orders/${sh.id}/deliver`, { token: vendor, body: { code: order.code } });
    return { ...sh, order: order.id as string, cash: by === 'Own rider' ? (order.total as number) : 0 };
  };
  const payable = async () => (await s.ok('GET', '/admin/payouts/due', { token: admin })).items.find((i: any) => i.shopId === 'shp_demo4')?.payable ?? 0;

  const returned = await deliver('Own rider');
  const back = await s.ok('POST', '/bookings', { token: c.token, body: { kind: 'return', order: returned.order, reason: 'Not working', refundTo: 'wallet', slot: 'Today', photos: [] } });
  for (const [step, body] of [['answer', { ok: true }], ['got', {}], ['check', { ok: true }]] as const) await s.ok('POST', `/vendor/returns/${back.id}/${step}`, { token: vendor, body });
  const owed = -(await s.dueToShop('shp_demo4'));
  assert.equal(owed, returned.cash, 'the whole cash the rider kept');

  const old = [await deliver('Ayodhya Telecom rider'), await deliver('Ayodhya Telecom rider')];
  await s.db.q("update shipments set done_at = now() - interval '30 days' where id = any($1)", [old.map((o) => o.id)]);
  const fresh = await deliver('Own rider'); // still returnable, and the shop holds more than its share
  const due = old[0].net + old[1].net - owed - (fresh.cash - fresh.net);
  assert.ok(fresh.cash > fresh.net && due > 0);
  assert.equal(await payable(), due);
  const paid = await s.ok('POST', '/admin/payouts', { token: admin, body: { shopId: 'shp_demo4' } });
  assert.equal(paid.amt, due);
  await s.balanced();
});

test("each sample shop sees the auction its sample phone is in", async () => {
  const rows = await s.db.q<{ id: string; shop_id: string; old_id: string }>("select id, shop_id, old_id from auctions where old_id like 'OP-au%' order by id");
  assert.ok(rows.length >= 5);
  const mine = rows.filter((r) => r.shop_id === 'shp_demo5');
  const seen = (await sync(await s.shop(5))).changes.auctions;
  for (const r of mine) assert.equal(seen.find((a: any) => a.id === r.id)?.old, r.old_id);
});

/** A phone sold only by the given sample shops. */
async function sold(id: string, price: number, shops: number[]) {
  await s.db.q("insert into products (id, cat, name, img) values ($1,'mobile','Swap Phone','x')", [id]);
  for (const n of shops) {
    await s.db.q("insert into stock_items (shop_id, item_id, qty, name, cost, price, mrp) values ($1,$2,2,'Swap Phone',500,$3,$3)", [`shp_demo${n}`, `IT-${id}`, price]);
    await s.db.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, st) values ($1,$2,$3,$4,$5,$5,'live')", [`${id}-${n}`, id, `shp_demo${n}`, `IT-${id}`, price]);
  }
}
const old = { brand: 'Apple', model: 'iPhone 11', storage: 64, on: true, screen: 0, body: 0, age: 0, battery: 0, faults: [], kit: [] };
const holder = async (id: string) => (await s.db.one<{ shop_id: string; st: string; order_id: string | null }>('select shop_id, st, order_id from bookings where id = $1', [id]))!;

test('one shop takes the old phone and delivers the new one', async () => {
  await sold('sw1', 40_000, [2, 3]);
  const c = await s.newCustomer();
  const book = () => s.call('POST', '/bookings', { token: c.token, body: { kind: 'exchange', ...old, quote: 0, new: 'sw1', slot: 'Today 5 pm', addressId: c.addressId, payment: 'cash', photos: [] } });
  const booked = (await book()).body;
  const first = (await holder(booked.id)).shop_id;
  const second = first === 'shp_demo2' ? 'shp_demo3' : 'shp_demo2';
  assert.ok(['shp_demo2', 'shp_demo3'].includes(first), 'only a seller is asked');
  const admin = await s.admin();
  assert.equal((await s.call('POST', `/admin/bookings/${booked.id}/assign`, { token: admin, body: { shopId: 'shp_demo1' } })).status, 409);

  // The shop that was asked sells out: it cannot take the exchange while another can.
  const vendor = await s.shop(shopNo(first));
  await s.db.q("update stock_items set qty = 0 where shop_id = $1 and item_id = 'IT-sw1'", [first]);
  assert.equal((await s.call('POST', `/vendor/leads/${booked.id}/accept`, { token: vendor, body: { offer: booked.quote } })).status, 409);

  // It sells out between a new price and the customer's yes: the exchange moves to the other shop.
  await s.db.q("update stock_items set qty = 2 where shop_id = $1 and item_id = 'IT-sw1'", [first]);
  await s.ok('POST', `/vendor/leads/${booked.id}/accept`, { token: vendor, body: { offer: booked.quote - 500, why: 'Scratches' } });
  await s.db.q("update stock_items set qty = 0 where shop_id = $1 and item_id = 'IT-sw1'", [first]);
  await s.ok('POST', `/bookings/${booked.id}/answer`, { token: c.token, body: { ok: true } });
  assert.deepEqual(await holder(booked.id), { shop_id: second, st: 'new', order_id: null });

  const other = await s.shop(shopNo(second));
  await s.ok('POST', `/vendor/leads/${booked.id}/accept`, { token: other, body: { offer: booked.quote } });
  const orderId = (await holder(booked.id)).order_id!;
  assert.equal((await s.db.one('select shop_id from shipments where order_id = $1', [orderId]))!.shop_id, second);

  // A phone that only a shop with no old-phone desk sells cannot be booked for exchange.
  await sold('sw2', 40_000, [5]);
  await s.db.q("update shops set does = '{Sell phones and accessories}' where id = 'shp_demo5'");
  const none = await s.call('POST', '/bookings', { token: c.token, body: { kind: 'exchange', ...old, quote: 0, new: 'sw2', slot: 'Today', addressId: c.addressId, payment: 'cash', photos: [] } });
  assert.equal(none.status, 409);
});

test('an old phone paid for by UPI comes out of the bank, not the drawer', async () => {
  const vendor = await s.shop(3);
  const moved = async (account: string) => {
    const lines = (await s.ok('GET', '/vendor/erp/reports/journal', { token: vendor })).entries.flatMap((e: any) => e.lines);
    return lines.filter((l: any) => l.account === account).reduce((a: number, l: any) => a + l.debit - l.credit, 0);
  };
  const [cash, bank] = [await moved('Cash'), await moved('Bank and UPI')];
  await sync(vendor, [{ c: 'olds', rid: 'OP-9', op: 'put', at: Date.now() + 1000, r: { name: 'Old Phone', buy: 700, paidBy: 'UPI', st: 'stock', spent: [] } }]);
  assert.equal((await moved('Bank and UPI')) - bank, -700);
  assert.equal((await moved('Cash')) - cash, 0);
  assert.equal((await sync(vendor)).changes.olds.find((o: any) => o.id === 'OP-9').paidBy, 'UPI');
});
