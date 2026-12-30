// GET /vendor/erp/reports/*: the account book, statements, stock, dues and GSTR-1.
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { seller, type ShopNeed } from '../auth.ts';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { limit, parse } from '../lib/http.ts';
import { IST, int, istDay } from '../lib/util.ts';
import { pack, writeZip } from '../lib/zip.ts';
import { loadData, owes, sum, type Data } from './data.ts';
import { dateText, gstr1, gstWarnings, type Cell } from './gstr1.ts';
import { balanceSheet, journal, profitAndLoss, taxOf, taxTotal, trialBalance } from './ledger.ts';
import { gstr1Workbook } from './xlsx.ts';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31.').optional();
const range = z.object({ from: day, to: day, on: day });
const month = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12.') });

/** IST days, both ends included. */
const starts = (d?: string) => (d ? Date.parse(`${d}T00:00:00Z`) - IST : -Infinity);
const ends = (d?: string) => (d ? Date.parse(`${d}T00:00:00Z`) - IST + 86_400_000 : Infinity);

const csv = (rows: unknown[][]) =>
  rows.map((r) => r.map((v) => {
    let s = String(v ?? '');
    // A cell that starts like a formula is made plain text before it reaches a spreadsheet.
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\r\n') + '\r\n';

export const reportRoutes: Routes = (app, ctx) => {
  const open = async <T>(req: FastifyRequest, need: ShopNeed, run: (data: Data, tx: Tx, shopId: string) => T | Promise<T>) => {
    const who = await seller(ctx, req, need);
    await limit(ctx.db, `report:${who.shopId}`, 300, 600);
    return ctx.db.tx(async (tx) => run(await loadData(tx, who.shopId), tx, who.shopId));
  };
  const money = { perm: 'money' as const };

  app.get('/vendor/erp/reports/journal', (req) => {
    const q = parse(range, req.query);
    return open(req, money, (d) => ({
      entries: journal(d).filter((v) => v.at >= starts(q.from) && v.at < ends(q.to)).map((v) => ({ at: v.at, day: istDay(v.at), ref: v.ref, what: v.what, lines: v.legs.map(([account, p]) => ({ account, debit: p > 0 ? p / 100 : 0, credit: p < 0 ? -p / 100 : 0 })) })),
    }));
  });
  app.get('/vendor/erp/reports/trial-balance', (req) => {
    const q = parse(range, req.query);
    return open(req, money, (d) => trialBalance(journal(d), ends(q.on)));
  });
  app.get('/vendor/erp/reports/profit-loss', (req) => {
    const q = parse(range, req.query);
    return open(req, money, (d) => profitAndLoss(journal(d), starts(q.from), ends(q.to)));
  });
  app.get('/vendor/erp/reports/balance-sheet', (req) => {
    const q = parse(range, req.query);
    return open(req, money, (d) => balanceSheet(journal(d), ends(q.on)));
  });

  app.get('/vendor/erp/reports/sales', (req) => {
    const q = parse(range, req.query);
    return open(req, { perm: ['money', 'sell'] }, (d) => {
      const inside = (x: { at?: unknown }) => Number(x.at) >= starts(q.from) && Number(x.at) < ends(q.to);
      const bills = d.all('sales').filter(inside).sort((a, b) => Number(a.at) - Number(b.at));
      const notes = d.all('crn').filter(inside);
      return {
        bills: bills.map((s) => ({ id: s.id, at: s.at, name: s.name, total: int(s.total), paid: int(s.paid), mode: s.mode, gst: taxTotal(taxOf(s)) / 100 })),
        count: bills.length, total: sum(bills, (s) => int(s.total)), paid: sum(bills, (s) => int(s.paid)), returns: sum(notes, (c) => int(c.amt)), discount: sum(bills, (s) => int(s.off)),
      };
    });
  });

  app.get('/vendor/erp/reports/stock', (req) =>
    open(req, { perm: ['stock', 'money'] }, async (d, tx, shopId) => {
      const held = new Map((await tx.q<{ item_id: string; reserved: number }>('select item_id, reserved from stock_items where shop_id = $1', [shopId])).map((r) => [r.item_id, r.reserved]));
      const units = d.all('units');
      const items = d.all('items').filter((i) => i.kind !== 'service').map((i) => ({ id: i.id, name: i.name, stock: int(i.stock), heldForOrders: held.get(i.id) ?? 0, cost: int(i.cost), price: int(i.price), value: int(i.cost) * int(i.stock), toCheck: units.filter((u) => u.item === i.id && u.st === 'check').length, inRepair: units.filter((u) => u.item === i.id && u.st === 'repair').length }));
      return { items, value: sum(items, (i) => i.value) };
    }));

  app.get('/vendor/erp/reports/dues', (req) =>
    open(req, { perm: ['money', 'sell'] }, (d) => {
      const who = [...new Set(d.all('credit').map((c) => String(c.who)))];
      const customers = who.map((id) => ({ id, name: d.get('people', id)?.name ?? '', due: owes(d, id) })).filter((c) => c.due !== 0);
      return { customers, total: sum(customers, (c) => Math.max(0, c.due)) };
    }));

  app.get('/vendor/erp/reports/suppliers', (req) =>
    open(req, { perm: ['money', 'stock'] }, (d) => {
      const suppliers = d.all('sups').map((s) => ({ id: s.id, name: s.name, due: sum(d.all('supbook').filter((x) => x.sup === s.id), (x) => int(x.buy) - int(x.pay)) }));
      return { suppliers, total: sum(suppliers, (s) => Math.max(0, s.due)) };
    }));

  /* ---------- GSTR-1: a draft for the shop's accountant to check before filing ---------- */
  app.get('/vendor/erp/reports/gstr1', (req) => {
    const q = parse(month, req.query);
    return open(req, money, (d) => {
      const t = gstr1(d, q.month);
      const tables = Object.fromEntries(Object.entries(t).map(([k, v]) => [k, { head: v.head, rows: v.rows.map((r: Cell[]) => r.map((c) => (typeof c === 'object' ? dateText(c.date) : c))) }]));
      return { month: q.month, warnings: gstWarnings(d, q.month), tables };
    });
  });
  app.get('/vendor/erp/reports/gstr1.xlsx', async (req, reply) => {
    const q = parse(month, req.query);
    const data = await open(req, money, (d) => gstr1(d, q.month));
    return reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('content-disposition', `attachment; filename="GSTR1-${q.month}.xlsx"`).send(await gstr1Workbook(data));
  });
  app.get('/vendor/erp/reports/gstr1.zip', async (req, reply) => {
    const q = parse(month, req.query);
    const data = await open(req, money, (d) => gstr1(d, q.month));
    const files = Object.entries(data).map(([k, v]) => pack(`${k}.csv`, Buffer.from(csv([v.head, ...v.rows.map((r: Cell[]) => r.map((c) => (typeof c === 'object' ? dateText(c.date) : c)))]))));
    return reply.type('application/zip').header('content-disposition', `attachment; filename="GSTR1-${q.month}.zip"`).send(writeZip(files));
  });
};
