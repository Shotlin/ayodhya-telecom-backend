// Small chores on a timer. Each runs under a database lock, so only one copy of the server does it.
import type { Ctx } from './context.ts';
import type { Tx } from './db.ts';
import type { J } from './lib/util.ts';
import { Books, lockShops } from './books/store.ts';
import { closeAuction, type AuctionRow } from './market/auctions.ts';
import { writeBoost } from './market/ads.ts';
import { checkPayments, sendRefunds } from './pay/payments.ts';
import { tell } from './market/money.ts';

async function auctions(ctx: Ctx) {
  const due = await ctx.db.q<{ id: string; shop_id: string }>(
    "select id, shop_id from auctions where (st = 'on' and end_at <= now()) or (st = 'won' and end_at < now() - interval '24 hours') limit 100",
  );
  for (const d of due) {
    await ctx.db.tx(async (tx) => {
      await lockShops(tx, [d.shop_id]);
      const a = (await tx.one<AuctionRow>('select * from auctions where id = $1 for update', [d.id]))!;
      if (a.st === 'on' && a.end_at.getTime() <= Date.now()) return closeAuction(tx, ctx, a);
      if (a.st === 'won' && a.end_at.getTime() < Date.now() - 86_400_000) {
        // The winner did not pay: the sale is off and nothing is kept from them.
        await closeAuction(tx, ctx, a, 'off');
        await tell(tx, a.top_user!, 'Auction offer ended', `${a.name} was not paid for in time.`, '/auctions');
        await new Books(tx, ctx, a.shop_id, 'system').note('Auction not paid', `${a.name}: the winner did not pay. The phone is yours again.`, 'ic_auction', `/auction/${a.id}`);
      }
    });
  }
}

/** A bag left for some hours is shown to the shops whose goods are in it. They see an area, never a name. */
async function waitingBags(ctx: Ctx) {
  const bags = await ctx.db.q<{ user_id: number; items: Record<string, number> }>(
    `select user_id, items from bags where reminded_at is null and items <> '{}'
        and updated_at < now() - interval '3 hours' and updated_at > now() - interval '7 days' limit 100`,
  );
  for (const bag of bags) {
    await ctx.db.tx(async (tx) => {
      const byShop = new Map<string, J[]>();
      for (const [key, qty] of Object.entries(bag.items)) {
        const o = await tx.one<{ shop_id: string; name: string; img: string; price: number }>(
          `select o.shop_id, p.name, p.img, o.price from offers o
             join shops s on s.id = o.shop_id and s.st = 'approved' and s.open
             join stock_items i on i.shop_id = o.shop_id and i.item_id = o.item_id
             join products p on p.id = o.product_id and p.st in ('live','used')
            where o.product_id = $1 and o.st = 'live' and i.qty - i.reserved > 0 order by o.price, o.id limit 1`,
          [key.split('@')[0]],
        );
        if (o) byShop.set(o.shop_id, [...(byShop.get(o.shop_id) ?? []), { name: o.name, img: o.img, price: o.price, qty }]);
      }
      await lockShops(tx, [...byShop.keys()]);
      const area = (await tx.one<{ area: string }>('select area from addresses where user_id = $1 and not deleted order by created_at desc limit 1', [bag.user_id]))?.area ?? 'Ayodhya';
      for (const [shopId, items] of byShop) {
        if (await tx.one("select 1 from cart_owners where shop_id = $1 and user_id = $2 and at > now() - interval '7 days'", [shopId, bag.user_id])) continue;
        const id = `CT-${(await tx.one<{ n: number }>("select nextval('cart_no') as n"))!.n}`;
        await tx.q('insert into cart_owners (shop_id, cart_id, user_id) values ($1,$2,$3)', [shopId, id, bag.user_id]);
        await new Books(tx, ctx, shopId, 'system').put('carts', id, { area, items, st: '' });
      }
      await tx.q('update bags set reminded_at = now() where user_id = $1', [bag.user_id]);
    });
  }
  // Someone who went on to order is shown as bought.
  const bought = await ctx.db.q<{ shop_id: string; cart_id: string }>(
    `select c.shop_id, c.cart_id from cart_owners c
       join records r on r.shop_id = c.shop_id and r.book = 'carts' and r.id = c.cart_id and not r.deleted and r.data->>'st' is distinct from 'back'
      where c.at > now() - interval '7 days' and exists (
        select 1 from shipments s join orders o on o.id = s.order_id where s.shop_id = c.shop_id and o.user_id = c.user_id and o.created_at > c.at) limit 100`,
  );
  for (const b of bought) {
    await ctx.db.tx(async (tx) => {
      await lockShops(tx, [b.shop_id]);
      await new Books(tx, ctx, b.shop_id, 'system').patch('carts', b.cart_id, { st: 'back' });
    });
  }
}

/** Brings the shops' copies of their boosts up to the latest counts. */
async function ads(ctx: Ctx) {
  const stale = await ctx.db.q<{ shop_id: string; id: string }>('select shop_id, id from boosts where dirty limit 200');
  for (const b of stale) {
    await ctx.db.tx(async (tx) => {
      await lockShops(tx, [b.shop_id]);
      await writeBoost(new Books(tx, ctx, b.shop_id, 'system'), b.id);
    });
  }
}

export async function push(ctx: Ctx) {
  await ctx.db.tx(async (tx: Tx) => {
    const waiting = await tx.q<{ id: number; to_kind: string; to_id: string; title: string; body: string; go: string }>(
      'select id, to_kind, to_id, title, body, go from push_outbox where sent_at is null and tries < 5 order by id limit 100 for update skip locked',
    );
    for (const m of waiting) {
      const tokens = (await tx.q<{ token: string }>('select token from devices where to_kind = $1 and to_id = $2', [m.to_kind, m.to_id])).map((d) => d.token);
      try {
        if (tokens.length) await ctx.push.send(tokens, m.title, m.body, m.go);
        await tx.q('update push_outbox set sent_at = now() where id = $1', [m.id]);
      } catch {
        await tx.q('update push_outbox set tries = tries + 1 where id = $1', [m.id]);
      }
    }
  });
}

async function cleanup(ctx: Ctx) {
  for (const sql of [
    "delete from rate_hits where at < now() - interval '1 day'",
    "delete from otp_codes where expires_at < now() - interval '1 hour'",
    "delete from idempotency where created_at < now() - interval '3 days'",
    'delete from sessions where expires_at < now()',
    "delete from push_outbox where created_at < now() - interval '30 days'",
    "delete from boost_clicks where at < now() - interval '30 days'",
    "delete from webhook_events where at < now() - interval '30 days'",
    "delete from api_usage where day < current_date - 400",
  ]) await ctx.db.q(sql);
}

export const chores = { auctions, waitingBags, ads, push, cleanup, payments: checkPayments, refunds: sendRefunds };

/** Starts the timers and gives back the way to stop them. */
export function startJobs(ctx: Ctx, log: (s: string) => void): () => void {
  let stopped = false;
  const every = (name: keyof typeof chores, seconds: number) => {
    let busy = false;
    return setInterval(async () => {
      if (busy || stopped) return;
      busy = true;
      try {
        // Held on its own connection while the chore runs, and freed even if the server dies.
        await ctx.db.tx(async (tx) => {
          const got = await tx.one<{ ok: boolean }>('select pg_try_advisory_xact_lock(727100, hashtext($1)) as ok', [name]);
          if (got!.ok) await chores[name](ctx);
        });
      } catch (e) {
        log(`[job ${name}] ${(e as Error).message}`);
      } finally {
        busy = false;
      }
    }, seconds * 1000);
  };
  const timers = [every('auctions', 5), every('push', 10), every('waitingBags', 600), every('ads', 30), every('cleanup', 3600), every('payments', 10), every('refunds', 10)];
  return () => {
    stopped = true;
    timers.forEach(clearInterval);
  };
}
