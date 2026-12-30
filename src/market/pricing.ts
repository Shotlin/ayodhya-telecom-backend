// The money rules of the customer app (app/lib/state/state.dart and data/models.dart), repeated on the
// server, which decides. Pure functions, whole rupees.
import { round0 } from '../lib/util.ts';

export type Offer = { id: string; node: string; price: number; mrp: number; stock: number; eta: number };

/** In stock first, then the lowest price, where each minute past 30 counts as two rupees; ties go to the fuller shelf. */
export const offerCost = (o: Offer) => (o.stock > 0 ? 0 : 1e12) + o.price + Math.max(0, o.eta - 30) * 2;
export function bestOffer<T extends Offer>(list: T[]): T | undefined {
  let best: T | undefined;
  for (const o of list) if (!best || offerCost(o) < offerCost(best) || (offerCost(o) === offerCost(best) && o.stock > best.stock)) best = o;
  return best;
}

const OPTIONS: Record<string, { label: string; add: number }> = {
  '256': { label: '256 GB', add: 4000 }, '512': { label: '512 GB', add: 9000 }, fit: { label: 'with fitting', add: 199 },
  rosewood: { label: 'Rosewood', add: 0 }, jade: { label: 'Jade', add: 0 }, lilac: { label: 'Lilac', add: 0 },
};
const COLOURS = new Set(['rosewood', 'jade', 'lilac']);

/** Which options this product really comes in. Storage and refurbished only when the catalogue says so. */
export function optionAllowed(product: { cat: string; extra?: { options?: unknown } }, opt: string): boolean {
  if (COLOURS.has(opt)) return product.cat === 'mobile';
  if (opt === 'fit') return product.cat === 'parts';
  return Array.isArray(product.extra?.options) && product.extra.options.includes(opt);
}

export function withOptions(base: { name: string; price: number; mrp: number }, opts: string[]) {
  let { name, price, mrp } = base;
  if (opts.includes('r')) {
    price = round0((price * 0.62) / 10) * 10;
    name = `${name} · Refurbished`;
  }
  const labels: string[] = [];
  for (const o of opts) {
    const v = OPTIONS[o];
    if (!v) continue;
    labels.push(v.label);
    price += v.add;
    mrp += v.add;
  }
  return { name, price, mrp: Math.max(mrp, price), spec: labels.join(' · ') };
}

export type Line = { pid: string; cat: string; price: number; qty: number; shopId: string };
export type Coupon = { code: string; shopId: string | null; rule: 'flat' | 'accessories10' | 'firstPhone' | 'combo' | 'percent'; save: number; pct: number; min: number };

export function cartTotals(lines: Line[], milestones: { at: number; off: number }[], coupon?: Coupon) {
  const sub = lines.reduce((a, l) => a + l.price * l.qty, 0);
  const bonus = milestones.reduce((a, m) => (sub >= m.at && m.off > a ? m.off : a), 0);
  const acc = lines.filter((l) => l.cat === 'accessories');
  const accSum = acc.reduce((a, l) => a + l.price * l.qty, 0);
  const combo = acc.reduce((a, l) => a + l.qty, 0) >= 3 ? round0(accSum * 0.1) : 0;
  let off = 0;
  if (coupon) {
    const base = coupon.shopId ? lines.filter((l) => l.shopId === coupon.shopId).reduce((a, l) => a + l.price * l.qty, 0) : sub;
    if (base >= coupon.min && base > 0) {
      if (coupon.rule === 'accessories10') off = accSum >= 999 ? Math.min(round0(accSum * 0.1), coupon.save || 300) : 0;
      else if (coupon.rule === 'firstPhone') off = lines.some((l) => l.cat === 'mobile' && l.price > 9999) ? coupon.save : 0;
      else if (coupon.rule === 'percent') off = round0((base * coupon.pct) / 100);
      else if (coupon.rule === 'flat') off = coupon.save;
      // 'combo' adds nothing: the combo saving is applied on its own.
    }
  }
  const couponOff = Math.min(off, Math.max(0, sub - bonus - combo));
  return { sub, bonus, combo, couponOff, total: Math.max(0, sub - bonus - combo - couponOff) };
}

export function payable(t: { sub: number; total: number }, have: { wallet: number; coins: number }, use: { wallet: boolean; coins: boolean; tip: number }) {
  // Ten coins are worth one rupee, up to a tenth of the bag.
  const coinRupees = use.coins ? Math.max(0, Math.min(Math.floor(have.coins / 10), round0(t.sub * 0.1), t.total)) : 0;
  const due = t.total - coinRupees + use.tip;
  const wallet = use.wallet ? Math.max(0, Math.min(have.wallet, due)) : 0;
  return { coinRupees, coinsSpent: coinRupees * 10, wallet, pay: due - wallet };
}

/** Splits an amount across parts by size; the last part takes the remainder, so it adds up exactly. */
export function allocate(amount: number, weights: number[]): number[] {
  const all = weights.reduce((a, b) => a + b, 0);
  let left = amount;
  return weights.map((w, i) => {
    const part = i === weights.length - 1 ? left : all ? round0((amount * w) / all) : 0;
    left -= part;
    return part;
  });
}
