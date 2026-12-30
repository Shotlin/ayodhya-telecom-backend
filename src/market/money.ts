// Customer money (wallet, coins), messages, and Ayodhya Telecom's own double-entry book.
import type { Tx } from '../db.ts';
import { conflict } from '../lib/http.ts';
import { istDay } from '../lib/util.ts';
import { queueRefund } from '../pay/payments.ts';

/** Never goes below zero: the database refuses, and the person is told. */
export async function moveMoney(tx: Tx, userId: number, kind: 'wallet' | 'coins', amount: number, title: string, ref: string) {
  if (!amount) return;
  const col = kind === 'wallet' ? 'wallet' : 'coins';
  const hit = await tx.one(`update users set ${col} = ${col} + $2 where id = $1 and ${col} + $2 >= 0 returning id`, [userId, amount]);
  if (!hit) throw conflict(kind === 'wallet' ? 'Not enough money in your wallet.' : 'Not enough coins.');
  await tx.q('insert into money_txns (user_id, kind, amount, title, ref) values ($1,$2,$3,$4,$5)', [userId, kind, amount, title, ref]);
}

export async function tell(tx: Tx, userId: number, t: string, d: string, go = '') {
  await tx.q('insert into notifications (user_id, t, d, go) values ($1,$2,$3,$4)', [userId, t, d, go]);
  await tx.q("insert into push_outbox (to_kind, to_id, title, body, go) values ('user',$1,$2,$3,$4)", [String(userId), t, d, go]);
}

export type JLine = { account: string; party?: string; debit?: number; credit?: number };

/** Amounts in whole rupees; stored in paise. The database refuses an entry that does not balance. */
export async function post(tx: Tx, ref: string, memo: string, actor: string, lines: JLine[], day = istDay()) {
  const real = lines.filter((l) => (l.debit ?? 0) !== 0 || (l.credit ?? 0) !== 0);
  if (!real.length) return;
  const e = await tx.one<{ id: number }>('insert into journal (day, ref, memo, actor) values ($1,$2,$3,$4) returning id', [day, ref, memo, actor]);
  for (const l of real) {
    let debit = Math.round((l.debit ?? 0) * 100);
    let credit = Math.round((l.credit ?? 0) * 100);
    // A negative amount belongs on the other side.
    if (debit < 0) [debit, credit] = [0, -debit];
    else if (credit < 0) [debit, credit] = [-credit, 0];
    await tx.q('insert into journal_lines (entry_id, account, party, debit_p, credit_p) values ($1,$2,$3,$4,$5)', [e!.id, l.account, l.party ?? '', debit, credit]);
  }
}

/**
 * Gives money back to the customer: what came through the gateway goes back the same way (queued here, sent by
 * the refund job), the rest to the wallet.
 */
export async function refundToCustomer(tx: Tx, userId: number, amount: number, how: 'wallet' | 'source', ref: string, orderId: string, paidOnline: number) {
  let source = 0;
  if (how === 'source' && paidOnline > 0) {
    const p = await tx.one<{ id: number; amount: number }>("select id, amount from payments where order_id = $1 and st = 'paid' order by id limit 1 for update", [orderId]);
    if (p) {
      const used = await tx.one<{ n: number }>("select coalesce(sum(amount), 0)::int as n from refunds where payment_row = $1 and st <> 'wallet'", [p.id]);
      source = Math.max(0, Math.min(amount, paidOnline, p.amount - used!.n));
      if (source > 0) await queueRefund(tx, p.id, orderId, userId, source, ref === orderId ? 'Order cancelled' : `Return ${ref}`);
    }
  }
  if (amount - source > 0) await moveMoney(tx, userId, 'wallet', amount - source, 'Refund', ref);
  await post(tx, ref, 'Refund to customer', 'system', [
    { account: 'Customer money', party: `user:${userId}`, debit: amount },
    { account: 'Refunds on the way', credit: source },
    { account: 'Customer wallets', party: `user:${userId}`, credit: amount - source },
  ]);
}
