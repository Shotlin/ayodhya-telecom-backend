// The one stock truth. Counter sales, online orders and the ERP all go through these, always
// after lockShops(), so two tills or two buyers can never take the same last piece.
import type { Tx } from '../db.ts';
import { int, type J } from '../lib/util.ts';
import type { Books } from './store.ts';

export async function ensureItem(tx: Tx, shopId: string, itemId: string) {
  await tx.q('insert into stock_items (shop_id, item_id) values ($1,$2) on conflict do nothing', [shopId, itemId]);
}

/** Keeps the stock row and a live listing in step with the product record from the books. */
export async function describeItem(tx: Tx, shopId: string, r: J) {
  await tx.q(
    `insert into stock_items (shop_id, item_id, kind, name, spec, cat, img, cost, price, mrp) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     on conflict (shop_id, item_id) do update set kind=$3, name=$4, spec=$5, cat=$6, img=$7, cost=$8, price=$9, mrp=$10`,
    [shopId, r.id, String(r.kind ?? ''), String(r.name ?? ''), String(r.spec ?? ''), String(r.cat ?? ''), String(r.img || r.photo || ''), int(r.cost), int(r.price), int(r.mrp)],
  );
  const price = int(r.price);
  if (price > 0) await tx.q('update offers set price = $3, mrp = greatest($4, $3), updated_at = now() where shop_id = $1 and item_id = $2 and (price <> $3 or mrp <> greatest($4, $3))', [shopId, r.id, price, int(r.mrp)]);
}

/** Adds to (or takes from) the shelf. The phones are told the new number. */
export async function shift(books: Books, itemId: string, by: number) {
  if (!by) return;
  await ensureItem(books.tx, books.shopId, itemId);
  await books.tx.q('update stock_items set qty = qty + $3 where shop_id = $1 and item_id = $2', [books.shopId, itemId, by]);
  if (await books.get('items', itemId)) await books.touch('items', itemId);
}

export async function freeStock(tx: Tx, shopId: string, itemId: string): Promise<number> {
  const r = await tx.one<{ free: number }>('select qty - reserved as free from stock_items where shop_id = $1 and item_id = $2 for update', [shopId, itemId]);
  return r?.free ?? 0;
}

/** Holds pieces for an online order. False when there are not enough. */
export async function reserve(tx: Tx, shipmentId: string, shopId: string, itemId: string, qty: number): Promise<boolean> {
  const hit = await tx.one('update stock_items set reserved = reserved + $3 where shop_id = $1 and item_id = $2 and qty - reserved >= $3 returning item_id', [shopId, itemId, qty]);
  if (!hit) return false;
  await tx.q(
    `insert into reservations (shipment_id, shop_id, item_id, qty) values ($1,$2,$3,$4)
     on conflict (shipment_id, item_id) do update set qty = reservations.qty + excluded.qty`,
    [shipmentId, shopId, itemId, qty],
  );
  return true;
}

/** The shop accepted: the held pieces leave the shelf. */
export async function take(books: Books, shipmentId: string) {
  const held = await books.tx.q<{ item_id: string; qty: number }>("update reservations set st = 'taken' where shipment_id = $1 and st = 'held' returning item_id, qty", [shipmentId]);
  for (const h of held) {
    await books.tx.q('update stock_items set reserved = reserved - $3, qty = qty - $3 where shop_id = $1 and item_id = $2', [books.shopId, h.item_id, h.qty]);
    if (await books.get('items', h.item_id)) await books.touch('items', h.item_id);
  }
}

/** The order did not go ahead: whatever it held or took comes back. */
export async function giveBack(books: Books, shipmentId: string) {
  const rows = await books.tx.q<{ item_id: string; qty: number; st: string }>("select item_id, qty, st from reservations where shipment_id = $1 and st <> 'released' for update", [shipmentId]);
  for (const r of rows) {
    await books.tx.q(
      r.st === 'held' ? 'update stock_items set reserved = reserved - $3 where shop_id = $1 and item_id = $2' : 'update stock_items set qty = qty + $3 where shop_id = $1 and item_id = $2',
      [books.shopId, r.item_id, r.qty],
    );
    if (await books.get('items', r.item_id)) await books.touch('items', r.item_id);
  }
  await books.tx.q("update reservations set st = 'released' where shipment_id = $1", [shipmentId]);
}
