// Live bids. One auction row is locked per bid, so two bids can never both be "highest".
// The winner pays through POST /orders, like any other purchase.
import { z } from 'zod';
import { customer } from '../auth.ts';
import type { Ctx, Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { conflict, limit, missing, once, parse } from '../lib/http.ts';
import type { J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { moveMoney, post, tell } from './money.ts';

export type AuctionRow = {
  id: string; shop_id: string; old_id: string; product_id: string; name: string; img: string; grade: string; start: number; reserve: number; buy_now: number; inc: number; fee: number;
  bid: number; bids: number; top_user: number | null; start_at: Date; end_at: Date; st: 'on' | 'won' | 'unsold' | 'off' | 'paid';
};

/** The shop's view. Bidders are numbers, never names. */
export async function writeAuction(books: Books, a: AuctionRow) {
  const bids = await books.tx.q<{ user_id: number; amount: number; at: Date }>('select user_id, amount, at from bids where auction_id = $1 order by id', [a.id]);
  const who = [...new Set(bids.map((b) => b.user_id))];
  await books.put('auctions', a.id, {
    name: a.name, img: a.img, grade: a.grade, old: a.old_id, start: a.start, inc: a.inc, reserve: a.reserve, buyNow: a.buy_now, fee: a.fee, bid: a.bid, bids: a.bids,
    startAt: a.start_at.getTime(), endAt: a.end_at.getTime(), st: a.st === 'paid' ? 'won' : a.st === 'unsold' ? 'off' : a.st, paid: a.st === 'paid', at: a.start_at.getTime(),
    log: bids.slice(-30).reverse().map((b) => ({ by: `Bidder ${who.indexOf(b.user_id) + 1}`, amt: b.amount, at: b.at.getTime() })),
  });
}

async function refundDeposits(tx: Tx, auctionId: string, except: number | null) {
  const back = await tx.q<{ user_id: number; deposit: number }>(
    'update bids set refunded = true where auction_id = $1 and deposit > 0 and not refunded and ($2::bigint is null or user_id <> $2) returning user_id, deposit',
    [auctionId, except],
  );
  for (const r of back) {
    await moveMoney(tx, r.user_id, 'wallet', r.deposit, 'Auction deposit returned', auctionId);
    await post(tx, auctionId, 'Deposit returned', 'system', [
      { account: 'Auction deposits', party: `user:${r.user_id}`, debit: r.deposit },
      { account: 'Customer wallets', party: `user:${r.user_id}`, credit: r.deposit },
    ]);
  }
}

/** Ends an auction: the highest bid wins if it reached the reserve. */
export async function closeAuction(tx: Tx, ctx: Ctx, a: AuctionRow, st?: 'won' | 'off') {
  const won = st ? st === 'won' : a.top_user !== null && a.bid >= a.reserve;
  a.st = won ? 'won' : st === 'off' ? 'off' : 'unsold';
  await tx.q('update auctions set st = $2, end_at = least(end_at, now()) where id = $1', [a.id, a.st]);
  a.end_at = new Date(Math.min(a.end_at.getTime(), Date.now()));
  await refundDeposits(tx, a.id, won ? a.top_user : null);
  const books = new Books(tx, ctx, a.shop_id, 'system');
  await writeAuction(books, a);
  if (won) {
    await tell(tx, a.top_user!, 'You won the auction', `${a.name} is yours at ₹${a.bid}. Pay within 24 hours to get it.`, `/auction/${a.id}`);
    await books.note('Auction won', `${a.name} went for ₹${a.bid}.`, 'ic_auction', `/auction/${a.id}`);
  } else {
    await tx.q("update products set st = 'hidden' where id = $1 and st = 'auction'", [a.product_id]);
    if (st !== 'off') await books.note('Auction ended', `${a.name} did not reach its reserve.`, 'ic_auction', `/auction/${a.id}`);
  }
}

async function bid(tx: Tx, ctx: Ctx, userId: number, id: string, amount: number): Promise<J> {
  const peek = await tx.one<{ shop_id: string }>('select shop_id from auctions where id = $1', [id]);
  if (!peek) throw missing('This auction was not found.');
  await lockShops(tx, [peek.shop_id]);
  const a = (await tx.one<AuctionRow>('select * from auctions where id = $1 for update', [id]))!;
  const now = Date.now();
  if (a.st !== 'on' || a.end_at.getTime() <= now) throw conflict('This auction has ended.');
  if (a.start_at.getTime() > now) throw conflict('This auction has not started yet.');
  // The buy-now price ends the auction, so anyone may take it: the highest bidder too, and even when
  // it is less than one more step.
  const buys = a.buy_now > 0 && amount >= a.buy_now;
  if (!buys) {
    if (a.top_user === userId) throw conflict('You already have the highest bid.');
    const least = a.bids ? a.bid + a.inc : a.start;
    if (amount < least) throw conflict(`Bid ₹${least} or more.`, { least });
  }

  // The deposit is asked only when it is switched on: without a payment gateway a new customer has an empty wallet.
  let deposit = 0;
  if (ctx.config.auctionDeposit && !(await tx.one('select 1 from bids where auction_id = $1 and user_id = $2 and deposit > 0 and not refunded', [id, userId]))) {
    deposit = a.fee;
    await moveMoney(tx, userId, 'wallet', -deposit, 'Auction deposit', id);
    await post(tx, id, 'Auction deposit', `user:${userId}`, [
      { account: 'Customer wallets', party: `user:${userId}`, debit: deposit },
      { account: 'Auction deposits', party: `user:${userId}`, credit: deposit },
    ]);
  }
  const price = buys ? a.buy_now : amount;
  const before = a.top_user;
  await tx.q('insert into bids (auction_id, user_id, amount, deposit) values ($1,$2,$3,$4)', [id, userId, price, deposit]);
  // A bid in the last two minutes gives everyone two minutes more.
  const row = (await tx.one<AuctionRow>(
    "update auctions set bid = $2, bids = bids + 1, top_user = $3, end_at = greatest(end_at, now() + interval '2 minutes') where id = $1 returning *",
    [id, price, userId],
  ))!;
  if (before && before !== userId) await tell(tx, before, 'You were outbid', `${a.name} is now at ₹${price}.`, `/auction/${id}`);
  if (buys) await closeAuction(tx, ctx, row, 'won');
  else await writeAuction(new Books(tx, ctx, a.shop_id, 'system'), row);
  return { ok: true, bid: price, bids: row.bids, winning: true, won: buys };
}

export const auctionRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  app.post('/auctions/:id/bids', async (req) => {
    const me = await customer(ctx, req);
    const { amount } = parse(z.object({ amount: z.number().int().min(1).max(10_000_000) }), req.body);
    await limit(db, `bid:${me.userId}`, 40, 60, 'You are bidding very fast. Please wait a moment.');
    return once(db, req, me.label, (tx) => bid(tx, ctx, me.userId, (req.params as { id: string }).id, amount));
  });

  // Which auctions this person is in: the public list cannot say "winning".
  app.get('/me/auctions', async (req) => {
    const me = await customer(ctx, req);
    return db.q(
      `select a.id, a.product_id as pid, a.st, a.bid, (a.top_user = $1) as winning, a.end_at as "endAt"
         from auctions a where exists (select 1 from bids b where b.auction_id = a.id and b.user_id = $1) order by a.end_at desc limit 50`,
      [me.userId],
    );
  });
};
