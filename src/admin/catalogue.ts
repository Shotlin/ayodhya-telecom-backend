// Products, the team's own photos, reviews and coupons.
import { z } from 'zod';
import { admin } from '../auth.ts';
import type { Routes } from '../context.ts';
import { audit, bad, missing, parse, text } from '../lib/http.ts';
import { saveFile } from '../files.ts';
import { Books, lockShops } from '../books/store.ts';
import { rateProduct } from '../market/catalog.ts';
import { approvers, bosses, Filter, listQuery, page, param, support, tally, tools } from './list.ts';

const OFFERS = "offers o join stock_items i on i.shop_id = o.shop_id and i.item_id = o.item_id where o.product_id = p.id and o.st = 'live'";
const flag = z.enum(['', '0', '1']).default('');

export const catalogueRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const { read, change } = tools(app, ctx);

  read('products', approvers, async (req) => {
    const q = parse(listQuery.extend({ cat: z.string().max(30).default(''), brand: z.string().max(40).default('') }), req.query);
    const f = new Filter().when(q.q, "p.search like '%' || lower(?) || '%' or p.id = ?", q.q, q.q).when(q.cat, 'p.cat = ?', q.cat).when(q.brand, 'p.brand = ?', q.brand);
    const counts = await tally(db, 'products p', 'p.st', f);
    f.when(q.st, 'p.st = ?', q.st);
    const out = await page(db, `select p.id, p.cat, p.sub, p.name, p.brand, p.spec, p.img, p.sort, p.st, p.extra, p.extra->>'photo' as photo,
        (select count(*)::int from ${OFFERS}) as offers, (select min(o.price) from ${OFFERS}) as price, (select coalesce(sum(greatest(i.qty - i.reserved, 0)), 0)::int from ${OFFERS}) as stock
        from products p {where}`, f, 'sort, id', q);
    return { ...out, counts };
  });

  read('products/:id', approvers, async (req) => {
    const p = await db.one("select id, cat, sub, name, brand, spec, img, sort, st, extra, extra->>'photo' as photo from products where id = $1", [param(req)]);
    if (!p) return undefined;
    const offers = await db.q(
      `select o.id, o.shop_id as "shopId", s.name as shop, o.price, o.mrp, i.qty, o.st, o.eta from offers o join shops s on s.id = o.shop_id join stock_items i on i.shop_id = o.shop_id and i.item_id = o.item_id
        where o.product_id = $1 order by o.price, o.id`,
      [p.id],
    );
    const r = (await db.one<{ rating: number | null; reviews: number }>('select round(avg(stars), 1)::float as rating, count(*)::int as reviews from reviews where product_id = $1 and not hidden', [p.id]))!;
    return { ...p, offers, ...r };
  });

  // Public at once: for products and banners only. A new photo needs a new name, since apps keep photos for a day.
  app.put('/admin/files/:name', { bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    const who = await admin(ctx, req, bosses);
    const name = param(req, 'name');
    if (!name.endsWith('.jpg')) throw bad('Name the photo something.jpg');
    await db.tx(async (tx) => {
      await saveFile(ctx, tx, 'public', name, req.body as Buffer);
      await audit(tx, who.label, 'photo-uploaded', name, {}, null, req.ip);
    });
    return { url: `/media/${name}` };
  });

  /* ---------- reviews ---------- */
  read('reviews', support, async (req) => {
    const q = parse(listQuery.extend({ stars: z.coerce.number().int().min(0).max(5).default(0), hidden: flag, shopId: z.string().max(40).default(''), productId: z.string().max(80).default('') }), req.query);
    const from = 'reviews r join users u on u.id = r.user_id join shops s on s.id = r.shop_id';
    const f = new Filter()
      .when(q.q, "r.body ilike '%' || ? || '%' or r.about ilike '%' || ? || '%' or u.name ilike '%' || ? || '%'", q.q, q.q, q.q)
      .when(q.stars, 'r.stars = ?', q.stars).when(q.hidden, 'r.hidden = ?', q.hidden === '1').when(q.shopId, 'r.shop_id = ?', q.shopId).when(q.productId, 'r.product_id = ?', q.productId)
      .days('r.at', q);
    return page(db, `select r.id, r.product_id as "productId", r.about as product, r.shop_id as "shopId", s.name as shop, u.name as customer, r.stars, r.about, r.body, r.reply, r.hidden, r.at from ${from} {where}`, f, 'at desc, id', q);
  });

  change('post', 'reviews/:id', support, z.object({ hidden: z.boolean(), why: text(300).default('') }), async ({ tx, who, body, req }) => {
    const peek = await tx.one<{ shop_id: string }>('select shop_id from reviews where id = $1', [param(req)]);
    if (!peek) throw missing('This review was not found.');
    await lockShops(tx, [peek.shop_id]);
    const r = (await tx.one<{ id: string; product_id: string }>('update reviews set hidden = $2 where id = $1 returning id, product_id', [param(req), body.hidden]))!;
    await rateProduct(tx, r.product_id);
    const books = new Books(tx, ctx, peek.shop_id, who.label);
    if (await books.get('reviews', r.id)) await books.patch('reviews', r.id, { hidden: body.hidden });
  });

  /* ---------- coupons ---------- */
  read('coupons', bosses, async (req) => {
    const q = parse(listQuery.extend({ active: flag }), req.query);
    const f = new Filter().when(q.q, "c.code ilike '%' || ? || '%' or c.t ilike '%' || ? || '%'", q.q, q.q).when(q.active, 'c.active = ?', q.active === '1');
    return page(db, `select c.code, c.t, c.d, c.save, c.pct, c.min, c.rule, c.first_only as "firstOnly", c.ends_at as "endsAt", c.active, c.used, c.shop_id as "shopId", s.name as shop, c.user_id as "userId"
      from coupons c left join shops s on s.id = c.shop_id {where}`, f, 'active desc, code', q);
  });
};
