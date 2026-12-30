// Chat about an online order or a return. A customer has one thread for each, whichever shops are
// involved; a shop sees only its own part. Long numbers are blanked on both sides.
import type { Ctx } from '../context.ts';
import type { Db, Tx } from '../db.ts';
import { conflict, missing } from '../lib/http.ts';
import { hidePhones, type J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { tell } from './money.ts';

/** `me` is true when the shop said it, which is how the vendor app draws its copy. */
type Msg = { me: boolean; x: string; at: number };
type Thread = 'orders' | 'returns';

const LIMIT = 200;

async function threads(tx: Tx, userId: number, book: Thread, id: string) {
  if (book === 'returns') {
    const rows = await tx.q<{ id: string; shop_id: string; st: string; msgs: Msg[] }>("select id, shop_id, '' as st, msgs from returns where id = $1 and user_id = $2", [id, userId]);
    if (!rows.length) throw missing('This return was not found.');
    return rows;
  }
  if (!(await tx.one('select 1 from orders where id = $1 and user_id = $2', [id, userId]))) throw missing('This order was not found.');
  return tx.q<{ id: string; shop_id: string; st: string; msgs: Msg[] }>('select id, shop_id, st, msgs from shipments where order_id = $1 order by shop_id, id', [id]);
}

export async function readChat(db: Db, userId: number, book: Thread, id: string): Promise<J[]> {
  // What the customer wrote is kept with every parcel it went to, and shown once.
  const seen = new Map<string, Msg>();
  for (const t of await threads(db, userId, book, id)) for (const m of t.msgs) seen.set(m.me ? `${t.id}:${m.at}:${m.x}` : `${m.at}:${m.x}`, m);
  return [...seen.values()].sort((a, b) => a.at - b.at).map((m) => ({ me: !m.me, x: m.x, at: m.at }));
}

export async function writeChat(tx: Tx, ctx: Ctx, me: { userId: number; label: string }, book: Thread, id: string, text: string) {
  const all = await threads(tx, me.userId, book, id);
  // An order still waiting for payment has not reached any shop.
  if (all.some((t) => t.st === 'hold')) throw conflict('You can write to the shop once the order is paid.');
  const open = all.filter((t) => t.st !== 'off');
  if (!open.length) throw conflict('This order was cancelled.');
  await lockShops(tx, open.map((t) => t.shop_id));
  const msg: Msg = { me: false, x: hidePhones(text), at: Date.now() };
  for (const t of open) {
    const hit = await tx.one<{ msgs: Msg[] }>(`update ${book === 'returns' ? 'returns' : 'shipments'} set msgs = msgs || $2::jsonb where id = $1 and jsonb_array_length(msgs) < $3 returning msgs`, [t.id, JSON.stringify([msg]), LIMIT]);
    if (!hit) throw conflict('This chat is full.');
    const books = new Books(tx, ctx, t.shop_id, me.label);
    await books.patch(book, t.id, { msgs: hit.msgs });
    await books.note('New message', `${book === 'returns' ? 'Return' : 'Order'} ${t.id}: ${msg.x}`, book === 'returns' ? 'ic_returns' : 'ic_orders', `/${book === 'returns' ? 'return' : 'order'}/${t.id}`);
  }
}

/** A shop's reply about one of its own parcels. */
export async function shopOrderChat(books: Books, shipmentId: string, text: string) {
  const tx = books.tx;
  const s = await tx.one<{ st: string; order_id: string; user_id: number; n: number }>(
    'select s.st, s.order_id, o.user_id, jsonb_array_length(s.msgs) as n from shipments s join orders o on o.id = s.order_id where s.id = $1 and s.shop_id = $2 for update of s',
    [shipmentId, books.shopId],
  );
  if (!s || s.st === 'off') throw missing('This order is no longer with your shop.');
  if (s.n >= LIMIT) throw conflict('This chat is full.');
  const msg: Msg = { me: true, x: hidePhones(text), at: Date.now() };
  const { msgs } = (await tx.one<{ msgs: Msg[] }>('update shipments set msgs = msgs || $2::jsonb where id = $1 returning msgs', [shipmentId, JSON.stringify([msg])]))!;
  await books.patch('orders', shipmentId, { msgs });
  await tell(tx, s.user_id, 'About your order', msg.x, `/order/${s.order_id}`);
}
