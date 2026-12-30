// What a used phone is worth (app/lib/data/quote.dart) and what a repair costs (models.dart).
// The server repeats the sum before anyone is paid; the number the app shows is never trusted.
import { round0 } from '../lib/util.ts';

const sizes = [64, 128, 256, 512];
const screens = [1, 0.88, 0.55];
const bodies = [1, 0.93, 0.74];
const ages = [1, 0.96, 0.89, 0.8];
const batteries = [1, 0.96, 0.86];
export const faultCuts: Record<string, number> = { touch: 0.2, camera: 0.15, network: 0.2, charge: 0.08, speaker: 0.06, unlock: 0.08, wifi: 0.1, buttons: 0.04 };
export const kitAdds: Record<string, number> = { charger: 0.01, box: 0.015, bill: 0.015 };

export type Answers = { brand: string; model: string; storage: number; on: boolean; screen: number; body: number; age: number; battery: number; faults: string[]; kit: string[] };
export type PriceBook = { sellBrands: Record<string, string[]>; baseValue: Record<string, number> };

export function usedValue(a: Answers, book: PriceBook): number {
  const best = book.baseValue[a.brand] ?? 0;
  const list = book.sellBrands[a.brand] ?? [];
  const idx = list.findIndex((label) => label.split(' · ')[0] === a.model);
  let v: number;
  if (idx < 0) v = Math.floor(best / 2); // a model we do not list starts from half the brand's best
  else {
    const own = Number(list[idx].split(' · ').at(-1)!.split(' ')[0]) || 128;
    v = round0(best * (1 - idx * 0.16) * (1 + 0.05 * (sizes.indexOf(a.storage) - sizes.indexOf(own))));
  }
  if (!a.on) v *= 0.25;
  else {
    v *= screens[a.screen] ?? 1;
    v *= bodies[a.body] ?? 1;
    v *= ages[a.age] ?? 1;
    v *= batteries[a.battery] ?? 1;
    for (const [id, cut] of Object.entries(faultCuts)) if (a.faults.includes(id)) v *= 1 - cut;
  }
  for (const [id, add] of Object.entries(kitAdds)) if (a.kit.includes(id)) v *= 1 + add;
  return v <= 0 ? 0 : v < 300 ? 300 : round0(v / 50) * 50;
}

/** "Like new" after two years is rare, so the rider looks twice. */
export const lookTwice = (a: Answers) => a.on && a.body === 0 && a.screen === 0 && a.age >= 2;

export const tiers = [
  { name: 'Original', mult: 1.35, months: 12 },
  { name: 'Premium', mult: 1, months: 6 },
  { name: 'Value', mult: 0.78, months: 3 },
];
export function repairCost(prices: number[], tier: number, mode: string): number {
  const sum = prices.reduce((a, p) => a + (tier === 1 ? p : round0((p * tiers[tier].mult) / 50) * 50 - 1), 0);
  return round0(sum * (mode === 'Walk in' ? 0.9 : 1));
}
