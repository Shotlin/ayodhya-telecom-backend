// GSTR-1 worked out from the bills and credit notes of one month (IST). A draft for the shop's
// accountant to check. Same rules as lib/data/erp.dart; notes to unregistered buyers that belong to
// large inter-state bills go to CDNUR, as the official form asks.
import { IST, int, months, states, type J } from '../lib/util.ts';
import { list, shopState, type Data } from './data.ts';
import { noteTax, taxOf, type TaxLine } from './ledger.ts';

export const monthRange = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return { from: Date.UTC(y, m - 1, 1) - IST, to: Date.UTC(y, m, 1) - IST };
};

export type Cell = string | number | { date: number };
export type Table = { head: string[]; rows: Cell[][] };
export type Gstr1 = Record<'b2b' | 'b2cl' | 'b2cs' | 'cdnr' | 'cdnur' | 'hsn_b2b' | 'hsn_b2c' | 'docs', Table>;

const LARGE = 100_000; // inter-state bills above this to unregistered buyers are listed one by one

export function gstr1(d: Data, month: string): Gstr1 {
  const { from, to } = monthRange(month);
  const inside = (x: J) => Number(x.at) >= from && Number(x.at) < to;
  const byTime = (a: J, b: J) => Number(a.at) - Number(b.at) || String(a.id).localeCompare(String(b.id));
  const home = shopState(d);
  const stateOf = (x: J) => String(x.state || home);
  const pos = (x: J) => `${stateOf(x)}-${states[stateOf(x)] ?? ''}`;
  const inter = (x: J) => stateOf(x) !== home;
  const rupees = (p: number) => Math.round(p) / 100;
  const day = (x: J): Cell => ({ date: Number(x.at) });
  const bills = d.all('sales').filter((s) => s.gst && inside(s)).sort(byTime);
  const notes = d.all('crn').filter((c) => c.gst && inside(c)).sort(byTime);

  const byRate = (lines: TaxLine[]) => {
    const m = new Map<number, number>();
    for (const t of lines) m.set(t.rate, (m.get(t.rate) ?? 0) + t.taxable);
    return [...m];
  };
  const out: Gstr1 = {
    b2b: { head: ['GSTIN/UIN of Recipient', 'Receiver Name', 'Invoice Number', 'Invoice date', 'Invoice Value', 'Place Of Supply', 'Reverse Charge', 'Applicable % of Tax Rate', 'Invoice Type', 'E-Commerce GSTIN', 'Rate', 'Taxable Value', 'Cess Amount'], rows: [] },
    b2cl: { head: ['Invoice Number', 'Invoice date', 'Invoice Value', 'Place Of Supply', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount', 'E-Commerce GSTIN'], rows: [] },
    b2cs: { head: ['Type', 'Place Of Supply', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount', 'E-Commerce GSTIN'], rows: [] },
    cdnr: { head: ['GSTIN/UIN of Recipient', 'Receiver Name', 'Note Number', 'Note Date', 'Note Type', 'Place Of Supply', 'Reverse Charge', 'Note Supply Type', 'Note Value', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount'], rows: [] },
    cdnur: { head: ['UR Type', 'Note Number', 'Note Date', 'Note Type', 'Place Of Supply', 'Note Value', 'Applicable % of Tax Rate', 'Rate', 'Taxable Value', 'Cess Amount'], rows: [] },
    hsn_b2b: { head: ['HSN', 'Description', 'UQC', 'Total Quantity', 'Total Value', 'Rate', 'Taxable Value', 'Integrated Tax Amount', 'Central Tax Amount', 'State/UT Tax Amount', 'Cess Amount'], rows: [] },
    hsn_b2c: { head: ['HSN', 'Description', 'UQC', 'Total Quantity', 'Total Value', 'Rate', 'Taxable Value', 'Integrated Tax Amount', 'Central Tax Amount', 'State/UT Tax Amount', 'Cess Amount'], rows: [] },
    docs: { head: ['Nature of Document', 'Sr. No. From', 'Sr. No. To', 'Total Number', 'Cancelled'], rows: [] },
  };

  const small = new Map<string, { pos: string; rate: number; value: number }>();
  const addSmall = (x: J, rate: number, value: number) => {
    const k = `${pos(x)}|${rate}`;
    const row = small.get(k) ?? { pos: pos(x), rate, value: 0 };
    row.value += value;
    small.set(k, row);
  };
  const hsn = { b2b: new Map<string, number[]>(), b2c: new Map<string, number[]>() };
  const addHsn = (bill: J, t: TaxLine, sign: 1 | -1) => {
    const m = bill.gstin ? hsn.b2b : hsn.b2c;
    const k = `${t.hsn}|${t.rate}`;
    const row = m.get(k) ?? [0, 0, 0, 0, 0, 0];
    const gst = t.value - t.taxable;
    const central = Math.trunc(gst / 2);
    [t.qty, t.value, t.taxable, inter(bill) ? gst : 0, inter(bill) ? 0 : central, inter(bill) ? 0 : gst - central].forEach((v, i) => (row[i] += sign * v));
    m.set(k, row);
  };
  const isLarge = (s: J) => !s.gstin && inter(s) && int(s.total) > LARGE;

  for (const s of bills) {
    const lines = taxOf(s);
    for (const t of lines) addHsn(s, t, 1);
    for (const [rate, v] of byRate(lines)) {
      if (s.gstin) out.b2b.rows.push([s.gstin, String(s.name ?? ''), s.id, day(s), int(s.total), pos(s), 'N', '', 'Regular B2B', '', rate, rupees(v), '']);
      else if (isLarge(s)) out.b2cl.rows.push([s.id, day(s), int(s.total), pos(s), '', rate, rupees(v), '', '']);
      else addSmall(s, rate, v);
    }
  }
  for (const c of notes) {
    const lines = noteTax(c);
    for (const t of lines) addHsn(c, t, -1);
    const bill = d.get('sales', String(c.sale ?? ''));
    for (const [rate, v] of byRate(lines)) {
      if (c.gstin) out.cdnr.rows.push([c.gstin, String(c.name ?? ''), c.id, day(c), 'C', pos(c), 'N', 'Regular B2B', int(c.amt), '', rate, rupees(v), '']);
      else if (bill && isLarge(bill)) out.cdnur.rows.push(['B2CL', c.id, day(c), 'C', pos(c), int(c.amt), '', rate, rupees(v), '']);
      else addSmall(c, rate, -v);
    }
  }
  for (const r of small.values()) out.b2cs.rows.push(['OE', r.pos, '', r.rate, rupees(r.value), '', '']);
  for (const [key, m] of [['hsn_b2b', hsn.b2b], ['hsn_b2c', hsn.b2c]] as const) {
    for (const [k, v] of m) {
      const [code, rate] = k.split('|');
      out[key].rows.push([code, '', 'NOS-NUMBERS', v[0], rupees(v[1]), Number(rate), rupees(v[2]), rupees(v[3]), rupees(v[4]), rupees(v[5]), '']);
    }
  }

  // Each run of numbers is its own series: every phone and the server number their own papers.
  const series = (nature: string, docs: J[]) => {
    const groups = new Map<string, { n: number; id: string }[]>();
    for (const x of docs) {
      const m = /^([A-Z]+)-(\d+)(?:-([A-Za-z0-9]+))?$/.exec(String(x.id));
      const key = m ? `${m[1]}|${m[3] ?? ''}` : String(x.id);
      (groups.get(key) ?? groups.set(key, []).get(key)!).push({ n: m ? Number(m[2]) : 0, id: String(x.id) });
    }
    for (const g of [...groups.values()]) {
      g.sort((a, b) => a.n - b.n);
      const span = g[g.length - 1].n - g[0].n + 1;
      const total = Math.max(span, g.length);
      // A number missing inside the run was a bill that was removed.
      out.docs.rows.push([nature, g[0].id, g[g.length - 1].id, total, total - g.length]);
    }
  };
  series('Invoices for outward supply', bills);
  series('Credit Note', notes);
  return out;
}

/** Bills that look wrong, listed for the shop before the file is filed. */
export function gstWarnings(d: Data, month: string): string[] {
  const { from, to } = monthRange(month);
  const out: string[] = [];
  if (!d.shop.gst) out.push('The shop has no GST number.');
  for (const s of d.all('sales')) {
    if (Number(s.at) < from || Number(s.at) >= to) continue;
    if (s.gst && String(s.id).length > 16) out.push(`Bill ${s.id}: the number is longer than 16 characters.`);
    if (s.clash) out.push(`Bill ${s.id}: it lists a phone that was sold on another bill.`);
    if (s.gst && list(s.items).some((x) => !x.hsn)) out.push(`Bill ${s.id}: a line has no HSN code, 8517 was used.`);
  }
  return out;
}

export const dateText = (ms: number) => {
  const d = new Date(ms + IST);
  return `${String(d.getUTCDate()).padStart(2, '0')}-${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};
