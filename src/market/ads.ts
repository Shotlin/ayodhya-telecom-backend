// Paid boosts. A boosted product is shown first, and the shop pays when a customer opens it. The money
// comes out of the shop's next payout. A boost counts only while that shop's listing is the one customers
// get, so nobody pays for another shop's sale.
import type { Ctx } from '../context.ts';
import type { Db, Tx } from '../db.ts';
import { istDay } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { liveOffers } from './catalog.ts';
import { post } from './money.ts';
import { settings } from './settings.ts';
import { bestOffer } from './pricing.ts';

/* Sample values: the business has to settle these. The price of an opening is in the settings. */
export const AD_CREDIT_LIMIT = 500; // boosts pause when a shop would owe more than this
export const AD_SLOTS = 4; // boosted products put first on a page

export type Ad = { shopId: string; id: string; productId: string };

type Row = { shop_id: string; id: string; item_id: string; day_cap: number; active: boolean; views: number; clicks: number; orders: number; spent: number; created_at: Date };

/** Boosts that can show and charge right now, by product, least shown first. */
export async function runningAds(tx: Tx, productIds?: string[]): Promise<Map<string, Ad>> {
  const price = (await settings(tx)).boostPricePerOpen;
  const rows = await tx.q<{ shop_id: string; id: string; item_id: string; product_id: string }>(
    `select b.shop_id, b.id, b.item_id, o.product_id from boosts b
       join offers o on o.shop_id = b.shop_id and o.item_id = b.item_id and o.st = 'live'
       join products p on p.id = o.product_id and p.st in ('live','used')
      where b.active
        and (case when b.day = $1::date then b.day_spent else 0 end) + $2 <= b.day_cap
        and coalesce((select sum(l.credit_p - l.debit_p) from journal_lines l where l.account = 'Due to shops' and l.party = b.shop_id), 0) >= $3
        and ($4::text[] is null or o.product_id = any($4))
      order by b.views, b.created_at, b.id`,
    [istDay(), price, (price - AD_CREDIT_LIMIT) * 100, productIds ?? null],
  );
  const out = new Map<string, Ad>();
  if (!rows.length) return out;
  const offers = await liveOffers(tx, [...new Set(rows.map((r) => r.product_id))]);
  for (const r of rows) {
    if (out.has(r.product_id)) continue;
    const best = bestOffer(offers.filter((o) => o.productId === r.product_id));
    if (best && best.stock > 0 && best.shopId === r.shop_id && best.itemId === r.item_id) out.set(r.product_id, { shopId: r.shop_id, id: r.id, productId: r.product_id });
  }
  return out;
}

/** The boosted products were handed to someone's screen. */
export async function seen(db: Db, ads: Ad[]) {
  if (!ads.length) return;
  await db.q('update boosts set views = views + 1, dirty = true where (shop_id, id) in (select * from unnest($1::text[], $2::text[]))', [ads.map((a) => a.shopId), ads.map((a) => a.id)]);
}

/** Writes the shop's copy of a boost, in the shape the vendor app draws. */
export async function writeBoost(books: Books, id: string) {
  const r = (await books.tx.one<Row>('update boosts set dirty = false where shop_id = $1 and id = $2 returning *', [books.shopId, id]))!;
  const item = await books.get('items', r.item_id);
  const had = await books.get('boosts', id);
  await books.put('boosts', id, {
    item: r.item_id, name: item?.name ?? '', img: item?.img ?? '', day: r.day_cap, clicks: r.clicks, views: r.views, orders: r.orders, spent: r.spent, on: r.active,
    at: had?.at ?? r.created_at.getTime(),
  });
}

/** A customer opened a boosted product: charged once per visitor per day, never past the day's limit. */
export async function adClick(ctx: Ctx, productId: string, who: string, userId: number | null) {
  const ad = (await runningAds(ctx.db, [productId])).get(productId);
  if (!ad) return;
  const day = istDay();
  await ctx.db.tx(async (tx) => {
    await lockShops(tx, [ad.shopId]);
    const price = (await settings(tx)).boostPricePerOpen;
    const b = await tx.one<{ active: boolean; day_cap: number; today: number }>('select active, day_cap, case when day = $3::date then day_spent else 0 end as today from boosts where shop_id = $1 and id = $2 for update', [ad.shopId, ad.id, day]);
    if (!b?.active || b.today + price > b.day_cap) return;
    const fresh = await tx.one('insert into boost_clicks (shop_id, boost_id, day, who, user_id) values ($1,$2,$3,$4,$5) on conflict do nothing returning who', [ad.shopId, ad.id, day, who, userId]);
    if (!fresh) return;
    await tx.q('update boosts set clicks = clicks + 1, spent = spent + $3, day = $4::date, day_spent = $5 where shop_id = $1 and id = $2', [ad.shopId, ad.id, price, day, b.today + price]);
    await post(tx, `AD-${ad.id}`, 'Advert click', 'system', [
      { account: 'Due to shops', party: ad.shopId, debit: price },
      { account: 'Advert income', credit: price },
    ]);
    const books = new Books(tx, ctx, ad.shopId, 'system');
    await writeBoost(books, ad.id);
    // One line a day in the advert book. `from: payout` says the money was never paid from the shop's bank.
    const name = (await books.get('boosts', ad.id))?.name ?? '';
    await books.put('adbook', `AD-${ad.id}-${day.replaceAll('-', '')}`, { amt: -(b.today + price), why: `Clicks on ${name}`, from: 'payout', at: Date.now() });
  });
}

/** An order for something the buyer had opened from a boost, within a week. Callers hold the shop's lock. */
export async function creditOrder(tx: Tx, shopId: string, itemId: string, userId: number) {
  await tx.q(
    `update boosts b set orders = orders + 1, dirty = true where b.shop_id = $1 and b.item_id = $2
       and exists (select 1 from boost_clicks c where c.shop_id = b.shop_id and c.boost_id = b.id and c.user_id = $3 and c.at > now() - interval '7 days')`,
    [shopId, itemId, userId],
  );
}
