// Stock by the number, two tills, sync conflicts, GST and the account book.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readZip, unpack } from '../src/lib/zip.ts';
import { istDay } from '../src/lib/util.ts';
import { imei, start, type Server } from './help.ts';

let s: Server;
let owner: string;
const SHOP = 'shp_demo2';
before(async () => {
  s = await start();
  owner = await s.shop(2);
  const base = { name: 'Test Phone 5G', cat: 'mobile', kind: 'product', cost: 0, price: 11800, stock: 0 };
  const set = await sync([
    { c: 'shop', rid: 'shop', op: 'put', at: Date.now(), r: { name: 'Sample Shop 2', gstOn: true, gst: '09ABCDE1234F1Z5', capCash: 50_000 } },
    { c: 'items', rid: 'IT-500', op: 'put', at: 1, r: base },
    { c: 'items', rid: 'IT-501', op: 'put', at: 1, r: { ...base, name: 'Test Cable', cat: 'accessories', price: 236 } },
    { c: 'sups', rid: 'SP-1', op: 'put', at: 1, r: { name: 'Sample Supplier' } },
  ]);
  assert.equal(set.refused, undefined);
});
after(async () => s.stop());

type Op = { c: string; rid: string; op: 'put' | 'del'; at: number; r?: Record<string, unknown> };
const sync = (ops: Op[], cursor = '', token = owner) => s.ok('POST', '/vendor/sync', { token, body: { cursor, ops } });
const post = (path: string, body: object, key?: string, token = owner) => s.call('POST', `/vendor/erp/${path}`, { token, body, key });
const report = (path: string) => s.ok('GET', `/vendor/erp/reports/${path}`, { token: owner });
const qty = async (item: string) => (await s.db.one<{ qty: number }>('select qty from stock_items where shop_id = $1 and item_id = $2', [SHOP, item]))!.qty;
const phones = [imei(1), imei(2), imei(3)];

test('goods in: one record for each number, never the same number twice', async () => {
  const r = await post('receive', { item: 'IT-500', cost: 10000, price: 11800, serials: phones, sup: 'SP-1', billNo: 'B-77', paid: 10000, mode: 'UPI' }, 'rcv-1');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const again = await post('receive', { item: 'IT-500', cost: 10000, price: 11800, serials: phones, sup: 'SP-1', billNo: 'B-77', paid: 10000, mode: 'UPI' }, 'rcv-1');
  assert.equal(again.body.id, r.body.id);
  assert.equal(await qty('IT-500'), 3);
  assert.equal((await post('receive', { item: 'IT-500', cost: 10000, serials: [phones[0]] })).status, 409);
  assert.equal((await post('receive', { item: 'IT-500', cost: 10000, serials: ['356000000000001'] })).status, 400, 'a wrong IMEI');
  assert.equal(await qty('IT-500'), 3, 'a refused lot leaves nothing behind');
  await post('receive', { item: 'IT-501', cost: 100, qty: 10, mode: 'Cash' });
  assert.equal(await qty('IT-501'), 10);
});

test('two tills cannot sell the same phone', async () => {
  const bill = { items: [{ id: 'IT-500', price: 11800, serials: [phones[0]] }], mode: 'Cash' };
  const both = await Promise.all([post('bill', bill), post('bill', bill), post('bill', bill)]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409, 409]);
  assert.equal(await qty('IT-500'), 2);
  assert.equal((await post('bill', { items: [{ id: 'IT-500', price: 11800 }] })).status, 409, 'the number has to be picked');
  assert.equal((await post('bill', { items: [{ id: 'IT-501', price: 236, qty: 11 }] })).status, 409, 'more than there is');
});

test('a phone that billed offline for a sold number is told', async () => {
  const sale = { kind: 'pos', items: [{ id: 'IT-500', name: 'Test Phone 5G', price: 11800, qty: 1, cost: 10000, serials: [phones[0]], gst: 18, hsn: '8517' }], total: 11800, sum: 11800, paid: 11800, cost: 10000, mode: 'Cash', gst: true, at: Date.now() };
  const ops: Op[] = [
    { c: 'sales', rid: 'S-101-D2', op: 'put', at: Date.now(), r: sale },
    { c: 'moves', rid: 'M-101-D2', op: 'put', at: Date.now(), r: { item: 'IT-500', by: -1, ref: 'S-101-D2' } },
  ];
  const out = await sync(ops);
  assert.match(out.refused[0].why, /Already sold/);
  assert.equal(await qty('IT-500'), 2, 'the second sale of one phone takes nothing off the shelf');
  await sync([{ c: 'sales', rid: 'S-101-D2', op: 'del', at: Date.now() + 1 }, { c: 'moves', rid: 'M-101-D2', op: 'del', at: Date.now() + 1 }]);
  assert.equal(await qty('IT-500'), 2);
});

test('sync: sending again changes nothing, and an older copy does not win', async () => {
  const at = Date.now();
  const batch: Op[] = [{ c: 'moves', rid: 'M-7-D1', op: 'put', at, r: { item: 'IT-501', by: -2, ref: 'S-7-D1' } }];
  const first = await sync(batch);
  await sync(batch);
  await sync(batch);
  assert.equal(await qty('IT-501'), 8);
  assert.equal((await sync([], first.cursor)).changes.moves, undefined, 'nothing new after the cursor');
  const older = await sync([{ c: 'items', rid: 'IT-501', op: 'put', at: 0, r: { name: 'Old name' } }]);
  assert.equal(older.refused.length, 1);
  assert.equal(older.changes.items.find((i: any) => i.id === 'IT-501').name, 'Test Cable', 'the server sends its own copy back');
  const forged = await sync([{ c: 'payouts', rid: 'PO-9', op: 'put', at, r: { amt: 1_000_000, st: 'sent' } }]);
  assert.match(forged.refused[0].why, /Only the server/);
  assert.equal((await s.db.q("select 1 from records where shop_id = $1 and id = 'PO-9' and not deleted", [SHOP])).length, 0);
});

test('a credit note brings the phone back to be checked, once', async () => {
  const sold = await post('bill', { items: [{ id: 'IT-500', price: 11800, serials: [phones[1]] }, { id: 'IT-501', price: 236, qty: 2 }], off: 36, name: 'Test Buyer', phone: '9876500001', paid: 0 });
  assert.equal(sold.status, 200, JSON.stringify(sold.body));
  assert.equal(sold.body.total, 12236);
  assert.equal((await post('credit-note', { sale: sold.body.id, lines: [{ line: 0, qty: 1 }] })).status, 400, 'which phone?');
  const note = await post('credit-note', { sale: sold.body.id, lines: [{ line: 0, qty: 1, serials: [phones[1]] }] });
  assert.equal(note.status, 200, JSON.stringify(note.body));
  assert.equal((await post('credit-note', { sale: sold.body.id, lines: [{ line: 0, qty: 1, serials: [phones[1]] }] })).status, 409);
  const unit = await s.ok('GET', `/vendor/erp/units/${phones[1]}`, { token: owner });
  assert.equal(unit.unit.st, 'check');
  await s.ok('POST', `/vendor/erp/units/${unit.unit.id}/check`, { token: owner, body: { failed: [] } });
  assert.equal(await qty('IT-500'), 2);
  const count = await s.ok('POST', '/vendor/erp/count', { token: owner, body: { codes: [phones[1], phones[0], 'NOPE123'] } });
  assert.deepEqual([count.found, count.sold.length, count.unknown.length, count.missing.length], [1, 1, 1, 1]);
});

test('the books balance, and GST is worked out from the bills', async () => {
  const today = istDay();
  const trial = await report('trial-balance');
  assert.equal(trial.debit, trial.credit);
  const sheet = await report('balance-sheet');
  assert.equal(sheet.totalAssets, sheet.totalLiabilitiesAndCapital);
  const pl = await report(`profit-loss?from=${today}&to=${today}`);
  assert.ok(pl.totalIncome > 0 && pl.profit !== 0);
  for (const e of (await report('journal')).entries) {
    const sum = e.lines.reduce((a: number, l: any) => a + Math.round(l.debit * 100) - Math.round(l.credit * 100), 0);
    assert.equal(sum, 0, e.ref);
  }

  const month = today.slice(0, 7);
  const gst = await report(`gstr1?month=${month}`);
  const b2c = gst.tables.hsn_b2c.rows;
  const taxable = b2c.reduce((a: number, r: any) => a + r[6], 0);
  const tax = b2c.reduce((a: number, r: any) => a + r[7] + r[8] + r[9], 0);
  // Two phones billed, one of them returned: ₹11,800 + the second bill's cable, with 18% inside.
  assert.equal(Math.round((taxable + tax) * 100), Math.round((b2c.reduce((a: number, r: any) => a + r[4], 0)) * 100));
  assert.ok(taxable > 10_000 && Math.abs(tax - (taxable * 18) / 100) < 0.05);
  assert.equal(gst.tables.docs.rows.length, 2);

  const xlsx = await s.call('GET', `/vendor/erp/reports/gstr1.xlsx?month=${month}`, { token: owner });
  assert.equal(xlsx.status, 200);
  const sheets = readZip(xlsx.raw);
  const read = (n: string) => unpack(sheets.find((e) => e.name === `xl/worksheets/${n}.xml`)!).toString('utf8');
  assert.ok(read('sheet6').includes('09-Uttar Pradesh'), 'small sales by state and rate');
  assert.ok(read('sheet21').includes('Invoices for outward supply'));
  const zip = await s.call('GET', `/vendor/erp/reports/gstr1.zip?month=${month}`, { token: owner });
  assert.equal(readZip(zip.raw).length, 8);
});

test('the team sees only what the owner allows', async () => {
  await sync([{ c: 'staff', rid: 'E-9', op: 'put', at: Date.now(), r: { name: 'Counter', phone: '9123456780', can: ['sell'], rate: 9000 } }]);
  await s.db.q('delete from rate_hits');
  await s.ok('POST', '/auth/otp', { body: { phone: '9123456780', app: 'vendor' } });
  const staff = (await s.ok('POST', '/auth/staff', { body: { user: '9123456780', code: s.ctx.sms.sent!.at(-1)!.code } })).token;
  assert.equal((await s.call('GET', '/vendor/erp/reports/journal', { token: staff })).status, 403);
  assert.equal((await post('receive', { item: 'IT-501', cost: 1, qty: 1 }, undefined, staff)).status, 403);
  const seen = await sync([], '', staff);
  assert.equal(seen.changes.costs, undefined);
  assert.equal(seen.changes.shop[0].bank, undefined);
  const forbidden = await sync([{ c: 'staff', rid: 'E-9', op: 'put', at: Date.now() + 5, r: { can: ['money'] } }], '', staff);
  assert.equal(forbidden.refused.length, 1, 'nobody gives themselves more rights');
  await sync([{ c: 'staff', rid: 'E-9', op: 'del', at: Date.now() + 10 }]);
  assert.equal((await s.call('POST', '/vendor/sync', { token: staff, body: {} })).status, 401);
});
