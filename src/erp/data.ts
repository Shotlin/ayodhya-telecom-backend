// The shop's books read into memory, and the same small sums the app does (lib/data/books.dart).
// A shop's books are thousands of rows, not millions; very large shops would move reports to SQL.
import type { Tx } from '../db.ts';
import { gstinOk, int, type J } from '../lib/util.ts';

export type Data = { all(book: string): J[]; get(book: string, id: string): J | undefined; shop: J };

export async function loadData(tx: Tx, shopId: string): Promise<Data> {
  const rows = await tx.q<{ book: string; data: J }>('select book, data from records where shop_id = $1 and not deleted order by book, id', [shopId]);
  const books = new Map<string, Map<string, J>>();
  for (const r of rows) (books.get(r.book) ?? books.set(r.book, new Map()).get(r.book)!).set(String(r.data.id), r.data);
  // The shelf count is the server's: the number written on a product record may be out of date.
  for (const s of await tx.q<{ item_id: string; qty: number }>('select item_id, qty from stock_items where shop_id = $1', [shopId])) {
    const item = books.get('items')?.get(s.item_id);
    if (item && item.kind !== 'service') books.get('items')!.set(s.item_id, { ...item, stock: Math.max(0, s.qty) });
  }
  const server = await tx.one<{ gst: string; state_code: string; name: string; addr: string }>('select gst, state_code, name, addr from shops where id = $1', [shopId]);
  const own = books.get('shop')?.get('shop') ?? {};
  const shop = { ...own, gst: server?.gst || own.gst || '', name: server?.name || own.name || '', addr: server?.addr || own.addr || '' };
  return { all: (b) => [...(books.get(b)?.values() ?? [])], get: (b, id) => books.get(b)?.get(id), shop };
}

export const list = (v: unknown): J[] => (Array.isArray(v) ? (v as J[]) : []);
export const sum = (l: J[], f: (x: J) => number) => l.reduce((a, x) => a + f(x), 0);

export const shopState = (d: Data): string => String(d.shop.state || (gstinOk(String(d.shop.gst ?? '')) ? String(d.shop.gst).slice(0, 2) : '09'));

export const jobBill = (j: J) => Math.max(0, sum(list(j.issues), (x) => int(x.p)) - int(j.off));
export const jobCost = (j: J) => sum(list(j.parts), (x) => int(x.cost) * int(x.qty, 1)) + int(j.extra);
/** Cost of the parts on a repair that came out of the shop's stock. */
export const fitted = (j: J) => sum(list(j.parts).filter((p) => p.id), (p) => int(p.cost) * int(p.qty, 1));
/** Every payment on a repair with its day and mode. Cards without a list of payments are read from their totals. */
export function jobPays(j: J): J[] {
  const paid = int(j.paid), end = j.outAt ?? j.at, mode = String(j.mode || 'Cash'), adv = String(j.advMode || mode), pays = list(j.pays);
  const p = (amt: number, how: string, at: unknown): J => ({ amt, mode: how, at });
  if (!pays.length) {
    if (j.st === 'back') {
      const r = int(j.refund);
      return r > 0 ? [p(r, adv, j.at), p(-r, mode, end)] : [];
    }
    const late = j.st === 'out' ? Math.max(0, Math.min(int(j.paidLate), paid)) : 0;
    return [...(paid > late ? [p(paid - late, adv, j.at)] : []), ...(late > 0 ? [p(late, mode, end)] : [])];
  }
  const rest = paid - sum(pays, (x) => int(x.amt));
  return rest ? [...pays, p(rest, mode, j.st === 'out' || j.st === 'back' ? end : j.at)] : pays;
}
export const oldCost = (o: J) => int(o.buy) + sum(list(o.spent), (x) => int(x.amt));
export const stockWorth = (d: Data) => sum(d.all('items').filter((i) => i.kind !== 'service'), (i) => int(i.cost) * int(i.stock));
export const owes = (d: Data, who: string) => sum(d.all('credit').filter((c) => c.who === who), (c) => int(c.give) - int(c.got));
