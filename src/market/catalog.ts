// The public catalogue: /bootstrap, /products and product photos. Nothing here is personal,
// so it is cached and safe to put behind a CDN. No seller is ever named.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import type { Db, Tx } from '../db.ts';
import { idText, limit, missing, parse } from '../lib/http.ts';
import { hmac, open, sha256 } from '../lib/secure.ts';
import { dayName, hidePhones, type J } from '../lib/util.ts';
import { actorOf } from '../auth.ts';
import { bestOffer, type Offer } from './pricing.ts';
import { AD_SLOTS, adClick, runningAds, seen, type Ad } from './ads.ts';

export async function content<T = J>(tx: Tx, k: string, or: T): Promise<T> {
  const r = await tx.one<{ data: T }>('select data from content where k = $1', [k]);
  return r ? r.data : or;
}

/** The product page shows the average of the real reviews that are not hidden. */
export async function rateProduct(tx: Tx, productId: string) {
  await tx.q(
    `update products p set extra = case when x.n = 0 then p.extra - 'rating' - 'reviews' else p.extra || jsonb_build_object('rating', to_char(x.avg, 'FM9.0'), 'reviews', x.n) end
       from (select avg(stars) as avg, count(*)::int as n from reviews where product_id = $1 and not hidden) x where p.id = $1`,
    [productId],
  );
}

export type LiveOffer = Offer & { productId: string; shopId: string; itemId: string };

/** Listings a customer can buy from now: approved, open shops only. */
export async function liveOffers(tx: Tx, productIds: string[]): Promise<LiveOffer[]> {
  return tx.q<LiveOffer>(
    `select o.id, s.node, o.price, o.mrp, greatest(i.qty - i.reserved, 0) as stock, o.eta,
            o.product_id as "productId", o.shop_id as "shopId", o.item_id as "itemId"
       from offers o
       join shops s on s.id = o.shop_id and s.st = 'approved' and s.open
       join stock_items i on i.shop_id = o.shop_id and i.item_id = o.item_id
      where o.product_id = any($1) and o.st = 'live'
      order by o.id`,
    [productIds],
  );
}

type ProductRow = { id: string; cat: string; sub: string; name: string; img: string; brand: string; spec: string; extra: J; sort: number };

/** `ads` are the boosted products among these; they are marked so the app can say so and report an opening. */
export async function productsForClient(tx: Tx, rows: ProductRow[], ads: Map<string, Ad> = new Map()): Promise<J[]> {
  const offers = await liveOffers(tx, rows.map((r) => r.id));
  const by = new Map<string, LiveOffer[]>();
  for (const o of offers) (by.get(o.productId) ?? by.set(o.productId, []).get(o.productId)!).push(o);
  const out: J[] = [];
  for (const p of rows) {
    const list = by.get(p.id) ?? [];
    const best = bestOffer(list);
    if (!best) continue; // nobody sells it just now
    const clean = list.map(({ id, node, price, mrp, stock, eta }) => ({ id, node, price, mrp, stock, eta }));
    clean.sort((a, b) => (a.id === best.id ? -1 : b.id === best.id ? 1 : 0));
    out.push({ ...p.extra, id: p.id, cat: p.cat, sub: p.sub, name: p.name, img: p.img, brand: p.brand, spec: p.spec, price: best.price, mrp: best.mrp, stock: best.stock, offers: clean, ...(ads.has(p.id) ? { ad: true } : {}) });
  }
  return out;
}

export const bootstrap = async (db: Db): Promise<J> => (await storefront(db)).data;

async function storefront(db: Db): Promise<{ data: J; ads: Ad[] }> {
  const rows = await db.q<{ k: string; data: unknown }>('select k, data from content');
  const c = Object.fromEntries(rows.map((r) => [r.k, r.data])) as J;
  const running = await db.q<J>(
    `select a.id, a.product_id as pid, a.grade, a.start, a.bid, a.inc, a.bids, a.reserve, a.buy_now as "buyNow", a.fee,
            greatest(0, extract(epoch from a.start_at - now()))::int as "startsIn",
            greatest(0, extract(epoch from a.end_at - greatest(a.start_at, now())))::int as "endsIn",
            case when a.st in ('won','paid') then a.bid else 0 end as sold
       from auctions a join shops s on s.id = a.shop_id and s.st = 'approved'
      where a.st = 'on' or (a.st in ('won','paid') and a.end_at > now() - interval '1 day')
      order by a.st = 'on' desc, a.end_at limit 40`,
  );
  const products = await db.q<ProductRow>("select id, cat, sub, name, img, brand, spec, extra, sort from products where st in ('live','used') order by sort, id limit 400");
  const extra = await db.q<ProductRow>('select id, cat, sub, name, img, brand, spec, extra, sort from products where id = any($1) and not (id = any($2))', [running.map((a) => a.pid), products.map((p) => p.id)]);
  const running_ = await runningAds(db);
  const found = await productsForClient(db, products, running_);
  // Boosted products come first; a few at a time, so the shelf stays a shelf.
  const top = [...running_.keys()].map((id) => found.find((p) => p.id === id)).filter((p): p is J => !!p).slice(0, AD_SLOTS);
  const list = [...top, ...found.filter((p) => !top.includes(p))];
  const ads = top.map((p) => running_.get(String(p.id))!);
  // An auctioned phone has no listing: the app still needs its name and picture.
  for (const p of extra) {
    const mine = running.find((a) => a.pid === p.id)!;
    const price = mine.buyNow || Math.max(mine.bid, mine.start);
    list.push({ ...p.extra, id: p.id, cat: p.cat, sub: p.sub, name: p.name, img: p.img, brand: p.brand, spec: p.spec, price, mrp: price, stock: 1, offers: [{ id: `${p.id}-a`, node: 'auction', price, mrp: price, stock: 1, eta: 30 }] });
  }
  const coupons = await db.q("select code, t, d, save from coupons where shop_id is null and user_id is null and active and (ends_at is null or ends_at > now()) order by code");
  const promoEnds = new Map(
    (await db.q<{ code: string; left: number }>('select code, extract(epoch from ends_at - now())::int as left from coupons where ends_at > now() and active')).map((r) => [r.code, r.left]),
  );
  const promos = ((c.promos ?? []) as J[]).filter((p) => promoEnds.has(p.code)).map((p) => ({ ...p, ends: promoEnds.get(p.code) }));
  const data = {
    store: c.store ?? {}, modules: c.modules ?? [], brands: c.brands ?? [], products: list,
    bankOffers: c.bankOffers ?? [], kits: c.kits ?? [], promos, tutorials: c.tutorials ?? [], repairStages: c.repairStages ?? [], shop: c.shop ?? {}, banners: c.banners ?? [],
    auctions: running.map((a) => ({ ...a, winning: false, by: '' })), sellBrands: c.sellBrands ?? {}, baseValue: c.baseValue ?? {}, repairs: c.repairs ?? [], coupons, trust: c.trust ?? [],
    // Personal lists are never part of the public catalogue; a signed-in app reads them from their own addresses.
    repairJobs: [], wallet: { balance: 0, coins: 0, txns: [] }, orders: [], notifications: [], addresses: [],
  };
  return { data, ads };
}

const like = (s: string) => `%${s.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;

export const catalogRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  let kept: { at: number; body: string; etag: string; ads: Ad[] } | undefined;
  let building: Promise<void> | undefined;
  const fresh = async () => {
    if (kept && Date.now() - kept.at < (ctx.config.env === 'test' ? 0 : 30_000)) return kept;
    building ??= (async () => {
      const { data, ads } = await storefront(db);
      const body = JSON.stringify(data);
      kept = { at: Date.now(), body, ads, etag: `"${sha256(body).toString('base64url').slice(0, 27)}"` };
    })().finally(() => (building = undefined));
    await building;
    return kept!;
  };

  app.get('/bootstrap', async (req, reply) => {
    const { body, etag, ads } = await fresh();
    reply.header('cache-control', 'public, max-age=30, stale-while-revalidate=60').header('etag', etag);
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    await seen(db, ads);
    return reply.type('application/json; charset=utf-8').send(body);
  });

  app.get('/products', async (req, reply) => {
    const q = parse(z.object({ cat: z.string().max(30).optional(), sub: z.string().max(40).optional(), q: z.string().max(60).optional(), cursor: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(60).default(24) }), req.query);
    const where = ["st in ('live','used')", "exists (select 1 from offers o join shops s on s.id = o.shop_id and s.st = 'approved' and s.open where o.product_id = products.id and o.st = 'live')"];
    const args: unknown[] = [];
    const add = (sql: (n: number) => string, v: unknown) => where.push(sql(args.push(v)));
    if (q.cat) add((n) => `cat = $${n}`, q.cat);
    if (q.sub && q.sub !== 'All') add((n) => `sub = $${n}`, q.sub);
    if (q.q?.trim()) for (const word of q.q.trim().split(/\s+/).slice(0, 6)) add((n) => `search like $${n}`, like(word));
    const running_ = await runningAds(db);
    const slots = Math.min(AD_SLOTS, q.limit - 1);
    const boosted = running_.size && slots
      ? await db.q<ProductRow>(`select id, cat, sub, name, img, brand, spec, extra, sort from products where ${where.join(' and ')} and id = any($${args.length + 1}) order by array_position($${args.length + 1}, id) limit $${args.length + 2}`, [...args, [...running_.keys()], slots])
      : [];
    if (boosted.length) add((n) => `not (id = any($${n}))`, boosted.map((p) => p.id));
    if (q.cursor) {
      let at: unknown;
      try {
        at = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8'));
      } catch {}
      if (Array.isArray(at) && Number.isInteger(at[0]) && typeof at[1] === 'string') {
        args.push(at[0], at[1]);
        where.push(`(sort, id) > ($${args.length - 1}, $${args.length})`);
      }
    }
    const lead = q.cursor ? [] : boosted;
    const room = q.limit - lead.length;
    args.push(room + 1);
    const rows = await db.q<ProductRow>(`select id, cat, sub, name, img, brand, spec, extra, sort from products where ${where.join(' and ')} order by sort, id limit $${args.length}`, args);
    const page = rows.slice(0, room);
    const last = page.at(-1);
    await seen(db, lead.map((p) => running_.get(p.id)!));
    reply.header('cache-control', 'public, max-age=30, stale-while-revalidate=60');
    return { items: await productsForClient(db, [...lead, ...page], running_), next: rows.length > room && last ? Buffer.from(JSON.stringify([last.sort, last.id])).toString('base64url') : null };
  });

  app.get('/products/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const rows = await db.q<ProductRow>("select id, cat, sub, name, img, brand, spec, extra, sort from products where id = $1 and st in ('live','used')", [id]);
    const [p] = await productsForClient(db, rows, await runningAds(db, [id]));
    if (!p) throw missing('This product is not available.');
    reply.header('cache-control', 'public, max-age=30, stale-while-revalidate=60');
    return p;
  });

  // The app reports that a product marked `ad` was opened. Signed in or not; the shop pays once a day for each visitor.
  app.post('/products/:id/open', async (req, reply) => {
    const id = parse(idText, (req.params as { id: string }).id).split('@')[0];
    await limit(db, `open:${req.ip}`, 300, 3600);
    const who = await actorOf(db, req);
    if (!who || who.kind === 'customer') {
      await adClick(ctx, id, who ? `u:${who.userId}` : `ip:${hmac(ctx.config.otpSecret, req.ip).toString('base64url').slice(0, 22)}`, who?.userId ?? null);
    }
    return reply.code(200).send();
  });

  // What buyers said. A first name only, and never which shop it was.
  app.get('/products/:id/reviews', async (req) => {
    const id = parse(idText, (req.params as { id: string }).id).split('@')[0];
    const rows = await db.q<{ name: string; stars: number; body: string; at: Date }>(
      `select u.name, r.stars, r.body, r.at from reviews r join users u on u.id = r.user_id where r.product_id = $1 and not r.hidden order by r.at desc, r.id limit 50`,
      [id],
    );
    const counts = await db.q<{ stars: number; n: number }>('select stars, count(*)::int as n from reviews where product_id = $1 and not hidden group by stars', [id]);
    return {
      items: rows.map((r) => ({ name: r.name.trim().split(/\s+/)[0] || 'Customer', stars: r.stars, text: hidePhones(r.body), date: dayName(r.at.getTime()) })),
      counts: [5, 4, 3, 2, 1].map((s) => counts.find((c) => c.stars === s)?.n ?? 0),
    };
  });

  // Photos of listed products are public; every other file stays with its owner.
  app.get('/media/:name', async (req, reply) => {
    const { name } = req.params as { name: string };
    const f = await db.one<{ encrypted: boolean }>("select encrypted from files where owner = 'public' and name = $1", [name]);
    const data = f && (await ctx.files.get(`public/${name}`));
    if (!data) throw missing();
    reply.header('cache-control', 'public, max-age=86400').header('x-content-type-options', 'nosniff');
    return reply.type('image/jpeg').send(f.encrypted ? open(ctx.config.dataKey, data) : data);
  });
};
