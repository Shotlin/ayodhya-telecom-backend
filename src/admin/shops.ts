// Shops, what they list, and what they sell online. Decisions on shops and papers are in routes.ts.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import { audit, conflict, missing, parse, text } from '../lib/http.ts';
import { openJson } from '../lib/secure.ts';
import type { J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { approvers, bosses, Filter, listQuery, listShape, page, param, tally, tools } from './list.ts';
import { payable } from './money.ts';

const RATING = (column: string) => `(select round(avg(stars), 1)::float from reviews r where r.shop_id = ${column} and not r.hidden) as rating,
       (select count(*)::int from reviews r where r.shop_id = ${column} and not r.hidden) as ratings`;
/** Photo names to load from /admin/shops/:shopId/files/:name. */
const photosOf = (d: J) => [d.photo, ...(Array.isArray(d.photos) ? d.photos : []), ...Object.values((d.pics as object | undefined) ?? {})].filter((v): v is string => typeof v === 'string' && !!v);

export const shopRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const { read, change } = tools(app, ctx);

  read('shops', approvers, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().add("s.st <> 'none'").when(q.q, "s.name ilike '%' || ? || '%' or s.owner_name ilike '%' || ? || '%' or s.owner_phone = ? or s.pin = ?", q.q, q.q, q.q, q.q);
    const counts = await tally(db, 'shops s', 's.st', f);
    f.when(q.st, 's.st = ?', q.st).days('s.created_at', q);
    const out = await page(db, `select s.id, s.st, s.name, s.owner_name as owner, s.owner_phone as phone, s.addr, s.pin, s.area, s.gst, s.does, s.fee_pct as fee, s.open, s.approved_at as "approvedAt", s.created_at as "createdAt",
       ${RATING('s.id')}, (select count(*)::int from shipments p where p.shop_id = s.id and p.st = 'done') as orders from shops s {where}`, f, '"createdAt" desc, id', q);
    return { ...out, counts };
  });

  read('shops/:id', approvers, async (req, who) => {
    const s = await db.one('select * from shops where id = $1', [param(req)]);
    if (!s) return undefined;
    const docs = await db.q('select k, pic, st, why from shop_docs where shop_id = $1 order by k', [s.id]);
    const stats = await db.one(
      `select count(*)::int as orders, coalesce(sum(total), 0)::int as sales, coalesce(sum(fee), 0)::int as fee,
              (select count(*)::int from returns where shop_id = $1) as returns,
              (select count(*)::int from bookings where shop_id = $1 and st in ('new','quote','yes')) as "openBookings",
              (select count(*)::int from offers where shop_id = $1 and st = 'live') as "liveOffers", ${RATING('$1')}
         from shipments where shop_id = $1 and st = 'done'`,
      [s.id],
    );
    const sees = who.role === 'owner' || who.role === 'admin';
    if (sees && s.bank_enc) await audit(db, who.label, 'bank-viewed', s.id, {}, s.id, req.ip);
    const { bank_enc, ...shop } = s;
    return { ...shop, docs, stats, bank: sees && bank_enc ? openJson(ctx.config.dataKey, bank_enc) : null };
  });

  const exists = async (id: string) => {
    if (!(await db.one('select 1 from shops where id = $1', [id]))) throw missing('This shop was not found.');
    return id;
  };
  const offerColumns = `o.id, o.product_id as "productId", o.item_id as "itemId", p.name, o.price, o.mrp, i.qty, i.reserved, o.st, o.why, o.updated_at as "updatedAt",
      exists (select 1 from offer_holds h where h.shop_id = o.shop_id and h.item_id = o.item_id) as held`;
  const offerJoins = 'offers o join products p on p.id = o.product_id join stock_items i on i.shop_id = o.shop_id and i.item_id = o.item_id';

  read('shops/:id/offers', approvers, async (req) => ({
    items: await db.q(`select ${offerColumns} from ${offerJoins} where o.shop_id = $1 order by o.updated_at desc limit 500`, [await exists(param(req))]),
  }));

  read('shops/:id/staff', approvers, async (req) => ({
    items: (await db.q<{ id: string; data: J }>("select id, data from records where shop_id = $1 and book = 'staff' and not deleted order by id", [await exists(param(req))]))
      .map((r) => ({ id: r.id, name: r.data.name ?? '', phone: r.data.phone ?? '', can: Array.isArray(r.data.can) ? r.data.can : [] })),
  }));

  read('shops/:id/ledger', bosses, async (req) => {
    const id = await exists(param(req));
    const p = await db.tx((tx) => payable(tx, id));
    const items = await db.q(
      `select j.day::text as day, j.ref, j.memo, l.debit_p / 100.0 as debit, l.credit_p / 100.0 as credit
         from journal_lines l join journal j on j.id = l.entry_id where l.account = 'Due to shops' and l.party = $1 order by j.id desc limit 200`,
      [id],
    );
    return { balance: p.balance, held: p.held, payable: Math.max(0, p.amt), items };
  });

  /* ---------- listings waiting for the team ---------- */
  read('listings', approvers, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.q, "s.name ilike '%' || ? || '%' or r.data->>'name' ilike '%' || ? || '%'", q.q, q.q);
    const counts = await tally(db, 'listing_requests r join shops s on s.id = r.shop_id', 'r.st', f);
    f.when(q.st !== 'all', 'r.st = ?', q.st || 'review').days('r.created_at', q);
    // The oldest waits longest, so it comes first.
    const out = await page(db, 'select r.id, r.shop_id as "shopId", s.name as shop, r.item_id as "itemId", r.kind, r.st, r.why, r.data, r.created_at as "createdAt" from listing_requests r join shops s on s.id = r.shop_id {where}', f, '"createdAt", id', q);
    return { ...out, items: out.items.map((r) => ({ ...r, photos: photosOf(r.data as J) })), counts };
  });

  /* ---------- listings on sale ---------- */
  read('offers', bosses, async (req) => {
    const q = parse(listQuery.extend({ shopId: z.string().max(40).default('') }), req.query);
    const from = `${offerJoins} join shops s on s.id = o.shop_id`;
    const f = new Filter().when(q.shopId, 'o.shop_id = ?', q.shopId).when(q.q, "p.name ilike '%' || ? || '%' or s.name ilike '%' || ? || '%' or o.id = ?", q.q, q.q, q.q);
    const counts = await tally(db, from, 'o.st', f);
    f.when(q.st, 'o.st = ?', q.st);
    const out = await page(db, `select ${offerColumns}, p.name as product, o.shop_id as "shopId", s.name as shop from ${from} {where}`, f, '"updatedAt" desc, id', q);
    return { ...out, counts };
  });

  change('post', 'offers/:id', bosses, z.object({ st: z.enum(['live', 'off']), why: text(300).default('') }).refine((b) => b.st === 'live' || b.why, 'Write why it is being taken off.'), async ({ tx, who, body, req }) => {
    const peek = await tx.one<{ shop_id: string }>('select shop_id from offers where id = $1', [param(req)]);
    if (!peek) throw missing('This listing was not found.');
    await lockShops(tx, [peek.shop_id]);
    const o = (await tx.one<{ id: string; shop_id: string; item_id: string; st: string; name: string }>('select o.id, o.shop_id, o.item_id, o.st, p.name from offers o join products p on p.id = o.product_id where o.id = $1 for update of o', [param(req)]))!;
    if (body.st === 'off') {
      await tx.q('insert into offer_holds (shop_id, item_id, why, held_by) values ($1,$2,$3,$4) on conflict (shop_id, item_id) do update set why = excluded.why, held_by = excluded.held_by, at = now()', [o.shop_id, o.item_id, body.why, who.label]);
    } else {
      if (o.st === 'review' || o.st === 'rejected') throw conflict('This listing has to be approved under listings first.');
      await tx.q('delete from offer_holds where shop_id = $1 and item_id = $2', [o.shop_id, o.item_id]);
    }
    await tx.q('update offers set st = $2, why = $3, updated_at = now() where id = $1', [o.id, body.st, body.st === 'off' ? body.why : '']);
    const books = new Books(tx, ctx, o.shop_id, who.label);
    if (await books.get('items', o.item_id)) await books.touch('items', o.item_id);
    await books.note(body.st === 'off' ? 'Listing stopped' : 'Listing on sale again', body.st === 'off' ? `${o.name}: ${body.why}` : `${o.name} can be bought again.`, 'ic_catalog', '/stock');
  });
};
