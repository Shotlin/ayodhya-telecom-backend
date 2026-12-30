// The business numbers the owner can change from the dashboard. Sample values until the business settles them.
import type { Tx } from '../db.ts';
import { content } from './catalog.ts';

export const DEFAULT_SETTINGS = {
  /** Percent kept from a sale by a new shop. */
  defaultFeePct: 5,
  /** Days after delivery before an order's money can be paid out. */
  payoutHoldDays: 7,
  /** Days after delivery in which a return can be asked. */
  returnDays: 7,
  /** Rupees a shop pays when a customer opens a boosted product. */
  boostPricePerOpen: 2,
  /** Least a shop may set as a day's boost limit, in rupees. */
  boostMinPerDay: 20,
};
export type Settings = typeof DEFAULT_SETTINGS;

export async function settings(tx: Tx): Promise<Settings> {
  return { ...DEFAULT_SETTINGS, ...(await content<Partial<Settings>>(tx, 'settings', {})) };
}
