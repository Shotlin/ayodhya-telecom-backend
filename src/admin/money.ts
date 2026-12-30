// Money: online payments, refunds, payouts to shops, the ledger, boosts, auctions and the business numbers.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { conflict, idText, missing, need, parse } from '../lib/http.ts';
import type { J } from '../lib/util.ts';
import { Books, lockShops } from '../books/store.ts';
import { writeBoost } from '../market/ads.ts';
import { closeAuction, type AuctionRow } from '../market/auctions.ts';
import { post, tell } from '../market/money.ts';
import { settings } from '../market/settings.ts';
import { loadShipment, shopCopy } from '../market/shipments.ts';
import { refundToWallet, retryRefund } from '../pay/payments.ts';
import { bosses, Filter, listQuery, page, param, tally, tools } from './list.ts';

const shopArg = { shopId: z.string().max(40).default('') };

/** What is owed now: the ledger balance, less orders whose return window is still open. */
export async function payable(tx: Tx, shopId: string) {
  const { payoutHoldDays } = await settings(tx);
  const balance = (await tx.one<{ p: number }>("select coalesce(sum(credit_p - debit_p), 0)::bigint as p from journal_lines where account = 'Due to shops' and party = $1", [shopId]))!.p / 100;
  const rows = await tx.q<{ id: string; amt: number; held: boolean }>(
    `select s.id, s.net - coalesce((s.carrier->>'cash')::int, 0) as amt,
            (s.done_at > now() - make_interval(days => $2) or exists (select 1 from returns r where r.shipment_id = s.id and r.st not in ('done','no'))) as held
       from shipments s where s.shop_id = $1 and s.st = 'done' and s.payout_id is null order by s.done_at`,
    [shopId, payoutHoldDays],
  );
  // Only money still to be paid to the shop waits. Cash its rider kept above its share comes off this payout.
  const waits = (r: { amt: number; held: boolean }) => r.held && r.amt > 0;
  const ready = rows.filter((r) => !waits(r));
  const held = rows.filter(waits).reduce((a, r) => a + r.amt, 0);
  return { balance, held, amt: Math.floor(balance - held), ready };
}

export const moneyRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const { read, change } = tools(app, ctx);

  /* ---------- online money ---------- */
  read('payments', bosses, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.q, "p.order_id ilike '%' || ? || '%' or p.payment_id = ? or p.gateway_order = ?", q.q, q.q, q.q).days('p.created_at', q);
    const counts = await tally(db, 'payments p', 'p.st', f);
    f.when(q.st, 'p.st = ?', q.st);
    const out = await page(db, `select p.id, p.order_id as "orderId", p.user_id as "userId", p.amount, p.st, p.payment_id as "paymentId", p.gateway_order as "gatewayOrder", p.method, p.test, p.created_at as "createdAt", p.paid_at as "paidAt",
      coalesce((select sum(r.amount) from refunds r where r.payment_row = p.id), 0)::int as refunded from payments p {where}`, f, 'id desc', q);
    return { ...out, counts };
  });

  read('refunds', bosses, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.q, "r.order_id ilike '%' || ? || '%' or r.gateway_refund = ?", q.q, q.q).days('r.created_at', q);
    const counts = await tally(db, 'refunds r', 'r.st', f);
    f.when(q.st, 'r.st = ?', q.st);
    const out = await page(db, 'select r.id, r.order_id as "orderId", r.user_id as "userId", r.amount, r.why, r.st, r.note, r.tries, r.gateway_refund as "refundId", r.created_at as "createdAt", r.done_at as "doneAt" from refunds r {where}', f, 'id desc', q);
    return { ...out, counts };
  });

  for (const [path, run] of [['retry', retryRefund], ['wallet', refundToWallet]] as const) {
    change('post', `refunds/:id/${path}`, bosses, z.object({}).loose(), async ({ tx, req }) => run(tx, Number(param(req)) || 0).then(() => undefined));
  }

  /* ---------- paying shops ---------- */
  const nextNo = async (tx: Tx) => (await tx.one<{ n: number }>("select nextval('payout_no') as n"))!.n;

  read('payouts/due', bosses, async () => {
    const shops = await db.q<{ id: string; name: string }>("select distinct s.id, s.name from shops s join journal_lines l on l.party = s.id and l.account = 'Due to shops' order by s.id");
    const items = [];
    for (const s of shops) {
      const p = await db.tx((tx) => payable(tx, s.id));
      if (p.amt > 0 || p.held > 0) items.push({ shopId: s.id, shop: s.name, payable: Math.max(0, p.amt), held: p.held, orders: p.ready.length });
    }
    return { items };
  });

  read('payouts', bosses, async (req) => {
    const q = parse(listQuery.extend(shopArg), req.query);
    const from = 'payouts p join shops s on s.id = p.shop_id';
    const f = new Filter().when(q.shopId, 'p.shop_id = ?', q.shopId).when(q.q, "p.id ilike '%' || ? || '%' or p.utr = ? or s.name ilike '%' || ? || '%'", q.q, q.q, q.q).days('p.created_at', q);
    const counts = await tally(db, from, 'p.st', f);
    f.when(q.st, 'p.st = ?', q.st);
    const out = await page(db, `select p.*, s.name as shop from ${from} {where}`, f, 'created_at desc, id', q);
    return { ...out, counts };
  });

  read('payouts/:id', bosses, async (req) => {
    const p = await db.one('select p.*, s.name as shop from payouts p join shops s on s.id = p.shop_id where p.id = $1', [param(req)]);
    if (!p) return undefined;
    return { ...p, shipments: await db.q('select id, order_id as "orderId", net, done_at as "doneAt" from shipments where payout_id = $1 order by done_at', [p.id]) };
  });

  change('post', 'payouts', bosses, z.object({ shopId: idText }), async ({ tx, body }) => {
    await lockShops(tx, [body.shopId]);
    if (await tx.one("select 1 from payouts where shop_id = $1 and st = 'due'", [body.shopId])) throw conflict('A payout for this shop is already waiting to be sent.');
    const p = await payable(tx, body.shopId);
    if (p.amt <= 0) throw conflict('Nothing is due to this shop now.');
    const id = `PO-${await nextNo(tx)}`;
    const lines = p.ready.map((r) => ({ t: `Order ${r.id}`, amt: r.amt }));
    const rest = p.amt - p.ready.reduce((a, r) => a + r.amt, 0);
    if (rest) lines.push({ t: 'Repair fees, adverts, exchanges, returns and adjustments', amt: rest });
    await tx.q('insert into payouts (id, shop_id, amt, lines) values ($1,$2,$3,$4)', [id, body.shopId, p.amt, JSON.stringify(lines)]);
    await tx.q('update shipments set payout_id = $2 where id = any($1)', [p.ready.map((r) => r.id), id]);
    return { ok: true, id, amt: p.amt };
  });

  change('post', 'payouts/:id/sent', bosses, z.object({ utr: need(40) }), async ({ tx, who, body, req }) => {
    const peek = await tx.one<{ shop_id: string }>('select shop_id from payouts where id = $1', [param(req)]);
    if (!peek) throw missing('This payout was not found.');
    await lockShops(tx, [peek.shop_id]);
    const p = (await tx.one<{ id: string; shop_id: string; amt: number; lines: J[]; st: string }>('select * from payouts where id = $1 for update', [param(req)]))!;
    if (p.st === 'sent') throw conflict('This payout is already marked sent.');
    await tx.q("update payouts set st = 'sent', utr = $2, sent_at = now() where id = $1", [p.id, body.utr]);
    await post(tx, p.id, 'Payout to shop', who.label, [
      { account: 'Due to shops', party: p.shop_id, debit: p.amt },
      { account: 'Bank', credit: p.amt },
    ]);
    const books = new Books(tx, ctx, p.shop_id, who.label);
    await books.put('payouts', p.id, { amt: p.amt, st: 'sent', utr: body.utr, at: Date.now(), lines: p.lines });
    for (const s of await tx.q<{ id: string }>('select id from shipments where payout_id = $1', [p.id])) {
      const hit = (await loadShipment(tx, s.id))!;
      await shopCopy(books, hit.s, hit.order);
    }
    await books.note('Money sent', `₹${p.amt} has been sent to your bank. Reference ${body.utr}.`, 'ic_money', '/payouts');
  });

  /* ---------- the platform's own books ---------- */
  read('ledger', bosses, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.from, 'j.day >= ?::date', q.from).when(q.to, 'j.day <= ?::date', q.to);
    return { accounts: await db.q(`select l.account, sum(l.debit_p)::bigint / 100.0 as debit, sum(l.credit_p)::bigint / 100.0 as credit from journal_lines l join journal j on j.id = l.entry_id ${f.where} group by l.account order by l.account`, f.args) };
  });

  read('ledger/entries', bosses, async (req) => {
    const q = parse(listQuery.extend({ account: z.string().max(60).default(''), party: z.string().max(60).default('') }), req.query);
    const f = new Filter()
      .when(q.from, 'j.day >= ?::date', q.from).when(q.to, 'j.day <= ?::date', q.to)
      .when(q.account, 'exists (select 1 from journal_lines x where x.entry_id = j.id and x.account = ?)', q.account)
      .when(q.party, 'exists (select 1 from journal_lines x where x.entry_id = j.id and x.party = ?)', q.party)
      .when(q.q, "j.ref ilike '%' || ? || '%' or j.memo ilike '%' || ? || '%'", q.q, q.q);
    return page(db, `select j.id, j.day::text as day, j.ref, j.memo, j.actor,
      (select jsonb_agg(jsonb_build_object('account', l.account, 'party', l.party, 'debit', l.debit_p / 100.0, 'credit', l.credit_p / 100.0)) from journal_lines l where l.entry_id = j.id) as lines
      from journal j {where}`, f, 'id desc', q);
  });

  /* ---------- boosts ---------- */
  read('boosts', bosses, async (req) => {
    const q = parse(listQuery.extend(shopArg), req.query);
    const f = new Filter().when(q.shopId, 'b.shop_id = ?', q.shopId).when(q.st === 'on', 'b.active').when(q.st === 'off', 'not b.active')
      .when(q.q, "s.name ilike '%' || ? || '%' or i.name ilike '%' || ? || '%'", q.q, q.q);
    return page(db, `select b.id, b.shop_id as "shopId", s.name as shop, b.item_id as "itemId", i.name, b.day_cap as "dayCap", b.active, b.held, b.held_why as why, b.views, b.clicks, b.orders, b.spent, b.created_at as "createdAt"
      from boosts b join shops s on s.id = b.shop_id left join stock_items i on i.shop_id = b.shop_id and i.item_id = b.item_id {where}`, f, '"createdAt" desc, id', q);
  });

  change('post', 'boosts/:shopId/:id', bosses, z.object({ active: z.boolean(), why: z.string().trim().max(200).default('') }).refine((b) => b.active || b.why, 'Write why it is being stopped.'), async ({ tx, who, body, req }) => {
    const shopId = param(req, 'shopId');
    await lockShops(tx, [shopId]);
    const hit = await tx.one<{ id: string }>('update boosts set held = $3, held_why = $4, active = $5, dirty = false where shop_id = $1 and id = $2 returning id', [shopId, param(req), !body.active, body.active ? '' : body.why, body.active]);
    if (!hit) throw missing('This boost was not found.');
    const books = new Books(tx, ctx, shopId, who.label);
    await writeBoost(books, hit.id);
    await books.note(body.active ? 'Boost running again' : 'Boost stopped', body.active ? 'Your boost is running again.' : body.why, 'ic_catalog', '/');
  });

  /* ---------- auctions ---------- */
  const AUCTION = `select a.id, a.shop_id as "shopId", s.name as shop, a.name, a.grade, a.start, a.reserve, a.buy_now as "buyNow", a.inc, a.bid, a.bids, a.start_at as "startAt", a.end_at as "endAt", a.st,
    case when a.st in ('won','paid') and u.id is not null then jsonb_build_object('userId', u.id, 'name', u.name, 'phone', u.phone) end as winner
    from auctions a join shops s on s.id = a.shop_id left join users u on u.id = a.top_user`;

  read('auctions', bosses, async (req) => {
    const q = parse(listQuery, req.query);
    const f = new Filter().when(q.q, "a.name ilike '%' || ? || '%' or s.name ilike '%' || ? || '%' or a.id = ?", q.q, q.q, q.q).days('a.start_at', q);
    const counts = await tally(db, 'auctions a join shops s on s.id = a.shop_id', 'a.st', f);
    f.when(q.st, 'a.st = ?', q.st);
    const out = await page(db, `${AUCTION} {where}`, f, '"startAt" desc, id', q);
    return { ...out, counts };
  });

  read('auctions/:id', bosses, async (req) => {
    const a = await db.one(`${AUCTION} where a.id = $1`, [param(req)]);
    if (!a) return undefined;
    return { ...a, bids: await db.q('select b.user_id as "userId", u.name, b.amount, b.deposit, b.refunded, b.at from bids b join users u on u.id = b.user_id where b.auction_id = $1 order by b.id desc limit 500', [a.id]), bidCount: a.bids };
  });

  change('post', 'auctions/:id/stop', bosses, z.object({ why: need(300) }), async ({ tx, who, body, req }) => {
    const peek = await tx.one<{ shop_id: string }>('select shop_id from auctions where id = $1', [param(req)]);
    if (!peek) throw missing('This auction was not found.');
    await lockShops(tx, [peek.shop_id]);
    const a = (await tx.one<AuctionRow>('select * from auctions where id = $1 for update', [param(req)]))!;
    if (a.st !== 'on' && a.st !== 'won') throw conflict('This auction has already ended.');
    const bidders = await tx.q<{ user_id: number }>('select distinct user_id from bids where auction_id = $1', [a.id]);
    await closeAuction(tx, ctx, a, 'off');
    for (const b of bidders) await tell(tx, b.user_id, 'Auction stopped', `${a.name}: ${body.why}`, '/auctions');
    await new Books(tx, ctx, a.shop_id, who.label).note('Auction stopped', `${a.name}: ${body.why}`, 'ic_auction', `/auction/${a.id}`);
  });

  /* ---------- business numbers ---------- */
  read('settings', bosses, async () => settings(db));

  change('put', 'settings', [], z.object({
    defaultFeePct: z.number().min(0).max(50).optional(), payoutHoldDays: z.number().int().min(0).max(60).optional(), returnDays: z.number().int().min(0).max(60).optional(),
    boostPricePerOpen: z.number().int().min(1).max(100).optional(), boostMinPerDay: z.number().int().min(1).max(10_000).optional(),
  }).strict(), async ({ tx, body }) => {
    const next = { ...(await settings(tx)), ...body };
    // Money must not reach a shop while its buyer can still send the thing back.
    if (next.payoutHoldDays < next.returnDays) throw conflict('Hold payouts for at least as long as returns are open.');
    await tx.q("insert into content (k, data) values ('settings', $1) on conflict (k) do update set data = excluded.data, updated_at = now()", [JSON.stringify(next)]);
    return { ok: true, ...next };
  });

};
