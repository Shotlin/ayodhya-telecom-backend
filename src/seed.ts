// First data for an empty database. Always: the store's own settings and price lists.
// With demo: the sample catalogue, five sample shops, coupons and auctions (never in production).
import { readFile } from 'node:fs/promises';
import type { Ctx } from './context.ts';
import type { Tx } from './db.ts';
import { describeItem } from './books/stock.ts';
import { Books } from './books/store.ts';
import { writeAuction, type AuctionRow } from './market/auctions.ts';
import type { J } from './lib/util.ts';

// Claims such as ratings, bank offers and sale banners are sample text, so they come only with the demo.
const ALWAYS = ['store', 'modules', 'brands', 'kits', 'tutorials', 'repairStages', 'sellBrands', 'baseValue', 'repairs'];
const DEMO = ['bankOffers', 'promos', 'shop', 'banners', 'trust'];

const loadSeed = async (): Promise<J> => JSON.parse(await readFile(new URL('../seed/catalog.json', import.meta.url), 'utf8'));

async function putContent(tx: Tx, seed: J, keys: string[]) {
  for (const k of keys) {
    if (seed[k] !== undefined) await tx.q('insert into content (k, data) values ($1,$2) on conflict (k) do nothing', [k, JSON.stringify(seed[k])]);
  }
}

export const demoPhone = (n: number) => `900000000${n}`;

export async function seedDatabase(ctx: Ctx, demo = false) {
  if (demo && ctx.config.production) throw new Error('Sample data is not allowed in production.');
  const seed = await loadSeed();
  await ctx.db.tx(async (tx) => {
    await putContent(tx, seed, ALWAYS);
    if (!demo) return;
    await putContent(tx, seed, DEMO);
    if (await tx.one("select 1 from shops where id = 'shp_demo1'")) return;

    const areas = ['Civil Lines', 'Naya Ghat', 'Rikabganj', 'Devkali', 'Sahadatganj'];
    for (let n = 1; n <= 5; n++) {
      await tx.q(
        `insert into shops (id, owner_phone, node, st, name, owner_name, addr, pin, area, does, approved_at)
         values ($1,$2,$3,'approved',$4,$5,$6,'224001',$7,$8, now())`,
        [`shp_demo${n}`, demoPhone(n), `n${n}`, `Sample Shop ${n}`, `Sample Owner ${n}`, `${areas[n - 1]}, Ayodhya`, areas[n - 1], ['Sell phones and accessories', 'Repair phones', 'Buy old phones']],
      );
      await new Books(tx, ctx, `shp_demo${n}`).put('shop', 'shop', { name: `Sample Shop ${n}`, owner: `Sample Owner ${n}`, addr: `${areas[n - 1]}, Ayodhya`, pin: '224001', gstOn: false });
    }
    await tx.q("insert into content (k, data) values ('houseShop', $1) on conflict (k) do nothing", [JSON.stringify({ id: 'shp_demo1' })]);

    let sort = 0;
    for (const p of seed.products as J[]) {
      const { id, cat, sub, name, img, brand, spec, offers, ...extra } = p;
      if (cat === 'mobile') extra.options = ['256', '512', 'r'];
      await tx.q('insert into products (id, cat, sub, name, img, brand, spec, extra, sort) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (id) do nothing', [id, cat, sub ?? '', name, img ?? '', brand ?? '', spec ?? '', JSON.stringify(extra), ++sort]);
      for (const o of offers as J[]) {
        const shopId = `shp_demo${String(o.node).slice(1)}`;
        const item = { id: `IT-${id}`, name, spec: spec ?? '', cat, img: img ?? '', price: o.price, mrp: o.mrp, cost: Math.round(Number(o.price) * 0.85), pid: id, web: true, alert: 1, stock: o.stock };
        await describeItem(tx, shopId, item);
        await tx.q('update stock_items set qty = $3 where shop_id = $1 and item_id = $2', [shopId, item.id, o.stock]);
        await new Books(tx, ctx, shopId).put('items', item.id, item);
        await tx.q("insert into offers (id, product_id, shop_id, item_id, price, mrp, eta, st) values ($1,$2,$3,$4,$5,$6,$7,'live') on conflict do nothing", [o.id, id, shopId, item.id, o.price, o.mrp, o.eta ?? 30]);
      }
    }

    const promoCodes = (seed.promos as J[]).filter((p) => p.code);
    for (const c of seed.coupons as J[]) {
      const rule = c.code === 'AYODHYA10' ? ['accessories10', 999, false] : c.code === 'FIRST500' ? ['firstPhone', 9999, true] : ['combo', 0, false];
      await tx.q('insert into coupons (code, t, d, save, rule, min, first_only) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing', [c.code, c.t, c.d, c.save, ...rule]);
    }
    for (const p of promoCodes) {
      await tx.q(
        "insert into coupons (code, t, d, save, rule, ends_at) values ($1,$2,$3,$4,'flat', now() + make_interval(secs => $5)) on conflict do nothing",
        [p.code, p.t, String(p.off ?? ''), p.save ?? 0, p.ends ?? 86_400],
      );
    }

    for (const [i, a] of (seed.auctions as J[]).entries()) {
      const shopId = `shp_demo${(i % 5) + 1}`;
      const product = (seed.products as J[]).find((p) => p.id === a.pid)!;
      const oldId = `OP-${a.id}`;
      const books = new Books(tx, ctx, shopId);
      await books.put('olds', oldId, { name: product.name, img: product.img, buy: Math.round(Number(a.start) * 0.8), st: 'stock', spent: [] });
      await describeItem(tx, shopId, { id: oldId, name: product.name, kind: 'used', cat: 'mobile', price: a.start });
      await tx.q('update stock_items set qty = 1 where shop_id = $1 and item_id = $2', [shopId, oldId]);
      await tx.q(
        `insert into auctions (id, shop_id, old_id, product_id, name, img, grade, start, reserve, buy_now, inc, fee, end_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, now() + make_interval(secs => $13)) on conflict do nothing`,
        [a.id, shopId, oldId, a.pid, product.name, product.img, a.grade, a.start, a.reserve, a.buyNow ?? 0, a.inc, a.fee ?? 99, 3600 * 24 + Number(a.endsIn)],
      );
      // The shop must see the auction its phone is in, or the app offers to start another.
      await writeAuction(books, (await tx.one<AuctionRow>('select * from auctions where id = $1', [a.id]))!);
    }
  });
}
