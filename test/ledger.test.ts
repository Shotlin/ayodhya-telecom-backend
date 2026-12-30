// The account rules the app and the server must share: money on the day and in the mode it was paid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { balances, journal } from '../src/erp/ledger.ts';
import type { Data } from '../src/erp/data.ts';

const books = (rows: Record<string, any[]>, shop = {}): Data => ({ all: (b) => rows[b] ?? [], get: (b, id) => (rows[b] ?? []).find((x) => x.id === id), shop });
const DAY = 86_400_000;
const rs = (b: Record<string, number>, a: string) => (b[a] ?? 0) / 100;
const job = (id: string, st: string, extra: object) => ({ id, st, at: DAY, outAt: 3 * DAY, issues: [{ p: 1000 }], parts: [], paid: 0, ...extra });

test('each repair payment sits on its own day and in its own purse', () => {
  const d = books({ jobs: [job('R1', 'out', { paid: 1000, pays: [{ amt: 300, mode: 'UPI', at: DAY }, { amt: 700, mode: 'Cash', at: 3 * DAY }] })] });
  const early = balances(journal(d), 0, 2 * DAY);
  assert.deepEqual([rs(early, 'Bank and UPI'), rs(early, 'Advance from customers'), rs(early, 'Repair income')], [300, -300, 0]);
  const all = balances(journal(d));
  assert.deepEqual([rs(all, 'Cash'), rs(all, 'Bank and UPI'), rs(all, 'Advance from customers'), rs(all, 'Repair income')], [700, 300, 0, -1000]);
});

test('older cards are read from their totals, and money given back leaves the drawer', () => {
  const late = balances(journal(books({ jobs: [job('R2', 'out', { paid: 1000, paidLate: 600, advMode: 'UPI', mode: 'Cash' })] })));
  assert.deepEqual([rs(late, 'Bank and UPI'), rs(late, 'Cash')], [400, 600]);
  const back = balances(journal(books({ jobs: [job('R3', 'back', { refund: 200, advMode: 'UPI', mode: 'Cash', parts: [{ id: 'IT-1', cost: 150, qty: 2 }] })] })));
  assert.deepEqual([rs(back, 'Bank and UPI'), rs(back, 'Cash'), rs(back, 'Cost of goods'), rs(back, 'Advance from customers')], [200, -200, 300, 0]);
});

test('an old phone sold online is not counted twice out of stock', () => {
  const olds = [{ id: 'O1', at: 2 * DAY, buy: 500, paidBy: 'Cash', st: 'stock' }];
  const order = { id: 'S1', st: 'done', at: 3 * DAY, net: 900, fee: 0, items: [{ id: 'O1', cost: 500, qty: 1 }] };
  const b = balances(journal(books({ olds, orders: [order] })));
  assert.equal(rs(b, 'Stock'), 0, 'bought, then sold: nothing left and nothing negative');
});

test('parts on the bench are still stock; expenses and old phones follow their mode', () => {
  const d = books({
    jobs: [job('R4', 'work', { parts: [{ id: 'IT-1', cost: 250, qty: 1 }, { cost: 99 }] })],
    costs: [{ id: 'C1', at: DAY, amt: 80, mode: 'Card' }],
    olds: [{ id: 'O1', at: DAY, buy: 500, paidBy: 'Cash', spent: [{ amt: 120, mode: 'UPI', at: 2 * DAY }] }],
  });
  const b = balances(journal(d));
  assert.deepEqual([rs(b, 'Bank and UPI'), rs(b, 'Cash'), rs(b, 'Expenses')], [-200, -500, 80]);
  assert.equal(rs(b, 'Stock'), 250 + 500 + 120, 'bench part and the old phone, and nothing invented');
  assert.equal(Object.values(b).reduce((a, x) => a + x, 0), 0);
});
