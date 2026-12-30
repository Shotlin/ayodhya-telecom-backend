// GST and the double-entry book, worked out from the books and never stored. A port of
// lib/data/erp.dart, so the phone and the server always show the same figures. Amounts in paise.
import { int, round0, type J } from '../lib/util.ts';
import { fitted, jobBill, jobCost, jobPays, list, oldCost, shopState, stockWorth, sum, type Data } from './data.ts';

/* ---------- GST: prices include tax ---------- */
export type TaxLine = { hsn: string; name: string; rate: number; qty: number; value: number; taxable: number };
const tax = (x: J, qty: number, value: number): TaxLine => {
  const rate = int(x.gst, 18);
  return { hsn: String(x.hsn || '8517'), name: String(x.name ?? ''), rate, qty, value, taxable: round0((value * 100) / (100 + rate)) };
};

/** The tax inside a bill; the discount is shared over the lines. */
export function taxOf(sale: J): TaxLine[] {
  if (!sale.gst) return [];
  const items = list(sale.items);
  const all = sum(items, (x) => int(x.price) * int(x.qty, 1));
  const total = int(sale.total);
  let left = total * 100;
  return items.map((x, i) => {
    const v = i === items.length - 1 ? left : all === 0 ? 0 : round0((int(x.price) * int(x.qty, 1) * total * 100) / all);
    left -= v;
    return tax(x, int(x.qty, 1), v);
  });
}
export const noteTax = (note: J): TaxLine[] => (note.gst ? list(note.items).map((x) => tax(x, int(x.qty), int(x.amt) * 100)) : []);
export const taxTotal = (l: TaxLine[]) => l.reduce((a, t) => a + t.value - t.taxable, 0);

/* ---------- the account book ---------- */
export type Kind = 'asset' | 'owed' | 'capital' | 'income' | 'expense';
export const accounts: Record<string, Kind> = {
  Cash: 'asset', 'Bank and UPI': 'asset', Stock: 'asset', 'Customers owe you': 'asset', 'Dealers owe you': 'asset', 'Ayodhya Telecom owes you': 'asset', 'Recharge load': 'asset', 'Advert money': 'asset',
  'You owe suppliers': 'owed', 'You owe dealers': 'owed', 'You owe for recharge load': 'owed', 'Advance from customers': 'owed', 'GST to pay': 'owed',
  'Money you put in': 'capital',
  Sales: 'income', 'Sales returned': 'income', 'Repair income': 'income', 'Recharge and SIM': 'income',
  'Cost of goods': 'expense', Expenses: 'expense', 'Online fees': 'expense',
};

/** A positive leg is a debit, a negative one a credit; a voucher's legs add to zero. */
export class Voucher {
  at: number;
  ref: string;
  what: string;
  legs: [string, number][] = [];
  constructor(at: number, ref: string, what: string) {
    this.at = at;
    this.ref = ref;
    this.what = what;
  }
  move(dr: string, cr: string, rupees: number) {
    this.paise(dr, cr, round0(rupees * 100));
  }
  paise(dr: string, cr: string, amount: number) {
    if (amount) this.legs.push([dr, amount], [cr, -amount]);
  }
}

const purse = (mode: unknown) => (!mode || mode === 'Cash' ? 'Cash' : 'Bank and UPI');

export function journal(d: Data, now = Date.now()): Voucher[] {
  const out: Voucher[] = [];
  const v = (at: unknown, ref: unknown, what: string) => {
    const x = new Voucher(Number(at) || 0, String(ref), what);
    out.push(x);
    return x;
  };
  const sales = new Set(d.all('sales').map((s) => s.id));
  const given = new Map<string, number>();
  for (const c of d.all('credit')) if (c.ref) given.set(c.ref, (given.get(c.ref) ?? 0) + int(c.give));

  for (const s of d.all('sales')) {
    const total = int(s.total) * 100;
    const paid = int(s.paid) * 100;
    const x = v(s.at, s.id, `Bill ${s.id}`);
    x.paise(purse(s.mode), 'Sales', paid);
    x.paise('Customers owe you', 'Sales', total - paid);
    x.paise('Sales', 'GST to pay', taxTotal(taxOf(s)));
    x.move('Cost of goods', 'Stock', int(s.cost));
  }
  for (const c of d.all('crn')) {
    const x = v(c.at, c.id, `Return ${c.id}`);
    x.move('Sales returned', 'Customers owe you', int(c.off));
    x.move('Sales returned', purse(c.mode), int(c.cash));
    x.paise('GST to pay', 'Sales returned', taxTotal(noteTax(c)));
    x.move('Stock', 'Cost of goods', int(c.cost));
  }
  for (const c of d.all('credit')) {
    if (int(c.got) > 0 && c.mode !== 'Return') v(c.at, c.id, String(c.note || 'Money received')).move(purse(c.mode), 'Customers owe you', int(c.got));
    // What a bill, a repair or an old phone left unpaid is booked with it; anything else is an old balance.
    const ref = String(c.ref ?? '');
    if (int(c.give) > 0 && !sales.has(ref) && !d.get('jobs', ref) && !d.get('olds', ref)) v(c.at, c.id, String(c.note || 'Old balance')).move('Customers owe you', 'Money you put in', int(c.give));
  }
  for (const j of d.all('jobs')) {
    if (j.trash) continue;
    // Money is entered on the day it was paid, the way it was paid; it is earned when the phone goes back.
    for (const p of jobPays(j)) v(p.at, j.id, `${int(p.amt) < 0 ? 'Money given back' : 'Money'} on ${j.id}`).move(purse(p.mode), 'Advance from customers', int(p.amt));
    // Parts put into a phone that went back unrepaired are used up.
    if (j.st === 'back') v(j.outAt ?? j.at, j.id, `Parts used on ${j.id}`).move('Cost of goods', 'Stock', fitted(j));
    if (j.st !== 'out') continue;
    const x = v(j.outAt ?? j.at, j.id, `Repair ${j.id}`);
    const bill = jobBill(j);
    const got = Math.min(int(j.paid), bill);
    x.move('Advance from customers', 'Repair income', got);
    x.move('Customers owe you', 'Repair income', bill - got);
    // Not paid in cash: the server takes it from the next payout.
    x.move('Online fees', 'Ayodhya Telecom owes you', int(j.fee));
    x.move('Cost of goods', 'Stock', jobCost(j) - int(j.extra));
    x.move('Cost of goods', 'Cash', int(j.extra));
  }
  const swapped = new Set(d.all('leads').filter((l) => l.swap && l.st === 'bought').map((l) => String(l.old)));
  for (const o of d.all('olds')) {
    const x = v(o.at, o.id, `Bought ${o.name ?? ''}`);
    // A phone taken in an exchange was paid for by the new phone, not from the till.
    x.move('Stock', swapped.has(String(o.id)) ? 'Ayodhya Telecom owes you' : purse(o.paidBy), int(o.buy));
    for (const p of list(o.spent)) v(p.at ?? o.at, o.id, `Spent on ${o.name ?? ''}`).move('Stock', purse(p.mode), int(p.amt));
    if (o.st !== 'sold') continue;
    const y = v(o.soldAt ?? o.at, o.id, `Sold ${o.name ?? ''}`);
    const due = Math.min(given.get(o.id) ?? 0, int(o.sell));
    y.move(purse(o.mode), 'Sales', int(o.sell) - due);
    y.move('Customers owe you', 'Sales', due);
    y.move('Cost of goods', 'Stock', oldCost(o));
  }
  for (const o of d.all('orders')) {
    // A returned order is no sale, but cash its own rider took is still in the shop's drawer.
    if (o.st === 'back' && int(o.cash)) v(o.doneAt ?? o.at, o.id, `Cash of returned order ${o.id}`).move('Cash', 'Ayodhya Telecom owes you', int(o.cash));
    if (o.st !== 'done') continue;
    const x = v(o.doneAt ?? o.at, o.id, `Online order ${o.id}`);
    x.move('Ayodhya Telecom owes you', 'Sales', int(o.net));
    x.move('Online fees', 'Sales', int(o.fee));
    x.move('Cost of goods', 'Stock', sum(list(o.items), (i) => int(i.cost) * int(i.qty, 1)));
    // Cash the shop's own rider brought back is already the shop's.
    x.move('Cash', 'Ayodhya Telecom owes you', int(o.cash));
  }
  for (const p of d.all('payouts')) if (p.st === 'sent') v(p.at, p.id, `Payout ${p.id}`).move('Bank and UPI', 'Ayodhya Telecom owes you', int(p.amt));
  for (const r of d.all('supbook')) {
    const x = v(r.at, r.id, String(r.note || 'Supplier'));
    x.move('Stock', 'You owe suppliers', int(r.buy));
    x.move('You owe suppliers', purse(r.mode), int(r.pay));
  }
  for (const c of d.all('costs')) v(c.at, c.id, String(c.title || 'Expense')).move('Expenses', purse(c.mode), int(c.amt));
  for (const p of d.all('spays')) v(p.at, p.id, 'Staff pay').move('Expenses', purse(p.mode), int(p.amt));
  for (const r of d.all('rloads')) {
    const x = v(r.at, r.id, 'Recharge load bought');
    x.move('Recharge load', 'You owe for recharge load', int(r.load));
    x.move('You owe for recharge load', purse(r.mode), int(r.pay));
  }
  for (const k of ['rech', 'sims']) {
    for (const r of d.all(k)) {
      const x = v(r.at, r.id, `${k === 'rech' ? 'Recharge' : 'SIM'} ${r.op ?? ''}`);
      x.move(purse(r.mode), 'Recharge and SIM', int(r.amt));
      x.move('Cost of goods', 'Recharge load', int(r.cost));
    }
  }
  for (const j of d.all('djobs')) {
    if (j.st === 'no') continue;
    if (j.dir === 'in') {
      v(j.at, j.id, 'Dealer advance').move('Cash', 'Dealers owe you', int(j.adv));
      if (j.st !== 'out') continue;
      const x = v(j.outAt ?? j.at, j.id, `Dealer repair ${j.model ?? ''}`);
      x.move('Dealers owe you', 'Repair income', int(j.amt));
      x.move('Cost of goods', 'Cash', int(j.cost));
    } else {
      const x = v(j.at, j.id, `Sent out ${j.model ?? ''}`);
      x.move('Cost of goods', 'You owe dealers', int(j.amt));
      x.move('You owe dealers', 'Cash', int(j.adv));
    }
  }
  for (const p of d.all('dpay')) {
    const x = v(p.at, p.id, 'Dealer payment');
    if (p.dir === 'in') x.move(purse(p.mode), 'Dealers owe you', int(p.amt));
    else x.move('You owe dealers', purse(p.mode), int(p.amt));
  }
  for (const w of d.all('adbook')) {
    const x = v(w.at, w.id, String(w.why || 'Adverts'));
    // Clicks charged by the server come out of the next payout.
    if (w.from === 'payout') x.move('Expenses', 'Ayodhya Telecom owes you', -int(w.amt));
    else if (int(w.amt) > 0) x.move('Advert money', 'Bank and UPI', int(w.amt));
    else x.move('Expenses', 'Advert money', -int(w.amt));
  }

  const kept = out.filter((x) => x.legs.length).sort((a, b) => a.at - b.at);
  const balance = (acc: string) => kept.reduce((a, x) => a + x.legs.reduce((b, [n, amt]) => b + (n === acc ? amt : 0), 0), 0);
  // What the books started with: money put in, and whatever stock was on the shelf before the first entry.
  const open = new Voucher(kept.length ? kept[0].at - 1 : now, 'OPEN', 'Opening balance');
  open.move('Cash', 'Money you put in', int(d.shop.capCash));
  open.move('Bank and UPI', 'Money you put in', int(d.shop.capBank));
  // An old phone sold online stays 'stock' in the olds book; its delivered order already took the cost out.
  const gone = new Set(d.all('orders').filter((o) => o.st === 'done').flatMap((o) => list(o.items).map((i) => String(i.id))));
  // Parts inside a phone still on the bench are still the shop's.
  const shelf = 100 * (stockWorth(d)
    + sum(d.all('jobs').filter((j) => j.st === 'work' || j.st === 'ready'), fitted)
    + sum(d.all('units').filter((u) => u.st === 'check' || u.st === 'repair'), (u) => int(u.cost))
    + sum(d.all('olds').filter((o) => o.st !== 'sold' && !gone.has(String(o.id))), oldCost));
  open.paise('Stock', 'Money you put in', shelf - balance('Stock'));
  // The app's sample books start with a payout for orders they do not hold. Real books may go below zero:
  // the shop then owes Ayodhya Telecom, and it comes off the next payout.
  const early = balance('Ayodhya Telecom owes you');
  if (early < 0 && d.shop.sample) open.paise('Ayodhya Telecom owes you', 'Money you put in', -early);
  return open.legs.length ? [open, ...kept] : kept;
}

/** Balances in paise, debit positive; with a range, only the entries inside it. */
export function balances(vouchers: Voucher[], from = -Infinity, to = Infinity): Record<string, number> {
  const m: Record<string, number> = {};
  for (const v of vouchers) {
    if (v.at < from || v.at >= to) continue;
    for (const [a, x] of v.legs) m[a] = (m[a] ?? 0) + x;
  }
  for (const k of Object.keys(m)) if (!m[k]) delete m[k];
  return m;
}

const rupees = (p: number) => p / 100;

export function trialBalance(vouchers: Voucher[], to = Infinity) {
  const b = balances(vouchers, -Infinity, to);
  const rows = Object.keys(accounts).filter((a) => b[a]).map((a) => ({ account: a, debit: rupees(Math.max(0, b[a])), credit: rupees(Math.max(0, -b[a])) }));
  return { rows, debit: rupees(Object.values(b).reduce((s, x) => s + Math.max(0, x), 0)), credit: rupees(Object.values(b).reduce((s, x) => s + Math.max(0, -x), 0)) };
}

export function profitAndLoss(vouchers: Voucher[], from: number, to: number) {
  const b = balances(vouchers, from, to);
  const pick = (kind: Kind, sign: 1 | -1) => Object.keys(accounts).filter((a) => accounts[a] === kind && b[a]).map((a) => ({ account: a, amount: rupees(sign * b[a]) }));
  const income = pick('income', -1);
  const expense = pick('expense', 1);
  const total = (l: { amount: number }[]) => Math.round(l.reduce((s, x) => s + x.amount * 100, 0)) / 100;
  return { income, expense, totalIncome: total(income), totalExpense: total(expense), profit: Math.round((total(income) - total(expense)) * 100) / 100 };
}

export function balanceSheet(vouchers: Voucher[], to = Infinity) {
  const b = balances(vouchers, -Infinity, to);
  const pick = (kind: Kind, sign: 1 | -1) => Object.keys(accounts).filter((a) => accounts[a] === kind && b[a]).map((a) => ({ account: a, amount: rupees(sign * b[a]) }));
  const owned = pick('asset', 1);
  const owed = pick('owed', -1);
  const capital = pick('capital', -1);
  // Profit not yet taken out belongs to the owner.
  const profit = -Object.keys(b).filter((a) => accounts[a] === 'income' || accounts[a] === 'expense').reduce((s, a) => s + b[a], 0);
  if (profit) capital.push({ account: 'Profit kept in the shop', amount: rupees(profit) });
  const total = (l: { amount: number }[]) => Math.round(l.reduce((s, x) => s + x.amount * 100, 0)) / 100;
  return { assets: owned, liabilities: owed, capital, totalAssets: total(owned), totalLiabilitiesAndCapital: Math.round((total(owed) + total(capital)) * 100) / 100 };
}

export { shopState };
