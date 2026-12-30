// The home page, reports, the audit log, one search box and the state of the server.
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import type { Routes } from '../context.ts';
import { migrationNames } from '../db.ts';
import { bad, parse } from '../lib/http.ts';
import { istDay } from '../lib/util.ts';
import { connector } from '../connectors.ts';
import { razorpay } from '../pay/razorpay.ts';
import { bosses, Filter, listQuery, page, tools } from './list.ts';

const startedAt = new Date();
const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version as string;
const DAY = 86_400_000;
/** The Indian day of a time column. */
const ist = (column: string) => `(${column} at time zone 'Asia/Kolkata')::date`;
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

export const insightRoutes: Routes = (app, ctx) => {
  const { db } = ctx;
  const { read } = tools(app, ctx);

  read('stats', undefined, async () => db.one(
    `select (select count(*)::int from shops where st = 'review') as "shopsWaiting",
            (select count(*)::int from shops where st = 'approved') as "shopsLive",
            (select count(*)::int from shops where st = 'suspended') as "shopsSuspended",
            (select count(*)::int from listing_requests where st = 'review') as "listingsWaiting",
            (select count(*)::int from returns where st = 'team') as "returnsForTeam",
            (select count(*)::int from bookings where shop_id is null and st = 'new' and kind <> 'business') as "bookingsUnplaced",
            (select count(*)::int from orders where st = 'live') as "ordersLive",
            (select count(*)::int from orders where st = 'paying') as "ordersPaying",
            (select count(*)::int from orders where ${ist('created_at')} = $1 and st not in ('cancelled','paying')) as "ordersToday",
            (select coalesce(sum(total), 0)::int from orders where ${ist('created_at')} = $1 and st not in ('cancelled','paying')) as "salesToday",
            (select count(*)::int from users) as customers,
            (select count(*)::int from refunds where st = 'failed') as "refundsFailed",
            (select count(*)::int from tickets where st = 'open') as "ticketsOpen",
            (select count(*)::int from payouts where st = 'due') as "payoutsWaiting",
            (select count(*)::int from shipments where st = 'way' and code_tries >= 5) as "codesLocked",
            (select count(*)::int from shipments where st in ('new','packing','packed','way') and created_at + make_interval(mins => eta) < now()) as "parcelsLate",
            (select count(*)::int from shipments where st = 'new' and created_at < now() - interval '15 minutes') as "ordersUnaccepted"`,
    [istDay()],
  ));

  /** Sales: the value of every order placed on those days that was paid for (or is cash) and not cancelled. */
  async function totals(from: string, to: string) {
    return db.one(
      `with o as (select * from orders where ${ist('created_at')} between $1::date and $2::date and st <> 'paying')
       select (select count(*)::int from o where st <> 'cancelled') as orders, (select coalesce(sum(total), 0)::int from o where st <> 'cancelled') as sales,
              (select count(*)::int from o where st = 'delivered') as delivered, (select count(*)::int from o where st = 'cancelled') as cancelled, (select count(*)::int from o where st = 'returned') as returned,
              (select coalesce(sum(s.fee), 0)::int from shipments s join o on o.id = s.order_id where s.st not in ('off','back')) as fee,
              (select coalesce(sum(l.credit_p - l.debit_p), 0)::bigint / 100.0 from journal_lines l join journal j on j.id = l.entry_id where l.account = 'Advert income' and j.day between $1::date and $2::date) as "adIncome",
              (select count(*)::int from users where ${ist('created_at')} between $1::date and $2::date) as "newCustomers",
              (select count(*)::int from bookings where ${ist('created_at')} between $1::date and $2::date) as bookings`,
      [from, to],
    );
  }

  read('analytics', bosses, async (req) => {
    const q = parse(listQuery, req.query);
    const to = q.to || istDay();
    const from = q.from || shift(to, -29);
    const days = (Date.parse(to) - Date.parse(from)) / DAY + 1;
    if (!(days >= 1 && days <= 400)) throw bad('Choose up to 400 days.');
    const range = [from, to];
    const mine = `${ist('o.created_at')} between $1::date and $2::date and o.st not in ('cancelled','paying')`;
    const lines = `from orders o join shipments s on s.order_id = o.id and s.st <> 'off' cross join jsonb_array_elements(s.items) l where ${mine}`;
    const money = `sum((l->>'price')::int * (l->>'qty')::int)::int`;
    const [byDay, byCategory, byPayment, topProducts, topShops, byPin, bookings] = [
      await db.q(
        `select d::date::text as day, count(o.id)::int as orders, coalesce(sum(o.total), 0)::int as sales,
                coalesce(sum((select sum(s.fee) from shipments s where s.order_id = o.id and s.st not in ('off','back'))), 0)::int as fee,
                (select count(*)::int from users u where ${ist('u.created_at')} = d::date) as "newCustomers"
           from generate_series($1::date, $2::date, interval '1 day') d left join orders o on ${ist('o.created_at')} = d::date and o.st not in ('cancelled','paying') group by d order by d`,
        range,
      ),
      await db.q(`select p.cat, sum((l->>'qty')::int)::int as units, ${money} as sales from orders o join shipments s on s.order_id = o.id and s.st <> 'off' cross join jsonb_array_elements(s.items) l join products p on p.id = split_part(l->>'pid', '@', 1) where ${mine} group by p.cat order by sales desc`, range),
      await db.q(`select o.payment, count(*)::int as orders, sum(o.total)::int as sales from orders o where ${mine} group by o.payment order by sales desc`, range),
      await db.q(`select split_part(l->>'pid', '@', 1) as "productId", max(l->>'name') as name, sum((l->>'qty')::int)::int as units, ${money} as sales ${lines} group by 1 order by sales desc limit 10`, range),
      await db.q(
        `select s.shop_id as "shopId", sh.name, count(*)::int as orders, sum(s.total)::int as sales, sum(s.fee)::int as fee,
                (select round(avg(stars), 1)::float from reviews r where r.shop_id = s.shop_id and not r.hidden) as rating
           from orders o join shipments s on s.order_id = o.id and s.st <> 'off' join shops sh on sh.id = s.shop_id where ${mine} group by s.shop_id, sh.name order by sales desc limit 10`,
        range,
      ),
      await db.q(`select coalesce(nullif(o.address->>'pin', ''), 'Not given') as pin, count(*)::int as orders, sum(o.total)::int as sales from orders o where ${mine} group by 1 order by sales desc limit 20`, range),
      await db.q(`select kind, st, count(*)::int as n from bookings where ${ist('created_at')} between $1::date and $2::date group by kind, st order by kind, st`, range),
    ];
    return { from, to, totals: await totals(from, to), previous: await totals(shift(from, -days), shift(from, -1)), byDay, byCategory, byPayment, topProducts, topShops, byPin, bookings };
  });

  read('audit', bosses, async (req) => {
    const q = parse(listQuery.extend({ before: z.coerce.number().int().min(1).optional(), shop: z.string().max(40).default(''), actor: z.string().max(60).default(''), action: z.string().max(60).default('') }), req.query);
    const f = new Filter()
      .when(q.before, 'a.id < ?', q.before).when(q.shop, 'a.shop_id = ?', q.shop).when(q.actor, 'a.actor = ?', q.actor).when(q.action, 'a.action = ?', q.action)
      .when(q.q, "a.target ilike '%' || ? || '%' or a.action ilike '%' || ? || '%' or a.actor = ?", q.q, q.q, q.q)
      .days('a.at', q);
    const out = await page(db, `select a.id, a.at, a.actor, coalesce(t.username, s.name) as "actorName", a.shop_id as "shopId", a.action, a.target, a.detail, a.ip
      from audit_log a left join admins t on a.actor = 'admin:' || t.id left join shops s on a.actor = 'shop:' || s.id {where}`, f, 'id desc', q);
    const actions = (await db.q<{ action: string }>("select distinct action from audit_log where at > now() - interval '90 days' order by action limit 300")).map((r) => r.action);
    return { ...out, actions };
  });

  read('search', undefined, async (req, who) => {
    const { q } = parse(z.object({ q: z.string().trim().max(60).default('') }), req.query);
    const can = (...roles: string[]) => q.length >= 2 && (who.role === 'owner' || roles.includes(who.role));
    const find = async (allowed: boolean, sql: string) => (allowed ? db.q(sql, [q]) : []);
    return {
      orders: await find(can('admin', 'support'), "select o.id, o.st, o.total from orders o join users u on u.id = o.user_id where o.id ilike '%' || $1 || '%' or u.phone = $1 order by o.created_at desc limit 5"),
      shops: await find(can('admin', 'approver', 'support'), "select id, name, st from shops where st <> 'none' and (name ilike '%' || $1 || '%' or owner_phone = $1 or id = $1) order by name limit 5"),
      customers: await find(can('admin', 'support'), "select id, name, phone from users where phone = $1 or name ilike '%' || $1 || '%' order by id desc limit 5"),
      products: await find(can('admin', 'approver'), "select id, name, st from products where search like '%' || lower($1) || '%' or id = $1 order by sort, id limit 5"),
      bookings: await find(can('admin', 'support'), "select b.id, b.kind, b.st from bookings b join users u on u.id = b.user_id where b.id ilike '%' || $1 || '%' or u.phone = $1 order by b.created_at desc limit 5"),
    };
  });

  read('system', bosses, async () => {
    const t = Date.now();
    await db.q('select 1');
    const pay = await razorpay(ctx, true);
    return {
      version: VERSION, startedAt, env: ctx.config.env, database: { ok: true, ms: Date.now() - t },
      sms: (await connector(ctx, 'sms')).on ? 'gateway' : ctx.config.sms,
      payments: pay ? (pay.testMode ? 'test' : 'live') : 'off',
      ocr: ctx.config.ocr,
      push: await db.one('select count(*) filter (where sent_at is null and tries < 5)::int as waiting, count(*) filter (where sent_at is null and tries >= 5)::int as failed from push_outbox'),
      files: await db.one('select count(*)::int as count, coalesce(sum(size), 0)::bigint as bytes from files'),
      migrations: await migrationNames(),
    };
  });
};
