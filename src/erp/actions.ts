// The ERP's online actions: receive stock, check a phone, bill it, take it back, count the shelf.
// Each is one transaction with the shop locked, so two tills can never sell the same piece.
// The rules follow lib/data/erp.dart and deeds.dart, so the books read the same on the phone.
import { z } from 'zod';
import { seller } from '../auth.ts';
import type { Routes } from '../context.ts';
import { audit, bad, conflict, idText, missing, need, parse, text } from '../lib/http.ts';
import { IST, gstinOk, imeiOk, int, phone10, serialKey, type J } from '../lib/util.ts';
import { describeItem, freeStock, shift } from '../books/stock.ts';
import { claim, unitByCode } from '../books/sync.ts';
import type { Books } from '../books/store.ts';
import { actions } from '../vendor/act.ts';
import { list, loadData, shopState, sum } from './data.ts';

const rupees = z.coerce.number().int().min(0).max(100_000_000);
const pieces = z.coerce.number().int().min(1).max(10_000);
const mode = z.enum(['Cash', 'UPI', 'Card', 'Bank', 'Old', 'Credit']).default('Cash');
const hsnFor = (cat: unknown) => (cat === 'accessories' ? '8504' : cat === 'electronics' ? '8518' : cat === 'service' ? '9987' : '8517');

const logged = (unit: J, t: string) => [...list(unit.log), { t, at: Date.now() }];

/** The last day of the shop's warranty, or null when it gave none. */
export function coverTill(u: J): number | null {
  if (u.st !== 'sold' || int(u.warr) <= 0 || !u.soldAt) return null;
  // Calendar months by India's date, as the app counts them.
  const sold = new Date(Number(u.soldAt) + IST);
  const last = new Date(Date.UTC(sold.getUTCFullYear(), sold.getUTCMonth() + int(u.warr) + 1, 0)).getUTCDate();
  const end = new Date(sold);
  end.setUTCDate(1);
  end.setUTCMonth(sold.getUTCMonth() + int(u.warr));
  end.setUTCDate(Math.min(sold.getUTCDate(), last));
  return end.getTime() - IST;
}

async function moveStock(books: Books, item: J, by: number, why: string, ref: string) {
  if (item.kind === 'service' || !by) return;
  await books.put('moves', await books.nextId('M'), { item: item.id, by, why, ref });
  await shift(books, item.id, by);
}

/** Finds the customer by phone (or name) or makes one. '' is a walk-in. */
async function person(books: Books, name: string, phone: string): Promise<string> {
  const p = phone10(phone);
  const n = name.trim();
  if (!p && !n) return '';
  const people = await books.all('people');
  const old = people.find((x) => (p ? phone10(x.phone) === p : String(x.name).toLowerCase() === n.toLowerCase() && !x.phone));
  if (old) return old.id;
  const id = await books.nextId('C');
  await books.put('people', id, { name: n || p, phone: p, addr: '' });
  return id;
}

const owes = async (books: Books, who: string) => sum(await books.where('credit', 'who', who), (c) => int(c.give) - int(c.got));

async function needItem(books: Books, id: string): Promise<J> {
  const item = await books.get('items', id);
  if (!item) throw missing('That product is not in your stock list. Sync and try again.');
  return item;
}

export const erpActions: Routes = (app, ctx) => {
  const action = actions(app, ctx);
  const stock = { perm: 'stock' as const };

  /* ---------- goods in: one lot, one supplier line, one record for each number ---------- */
  action('erp/receive', stock, z.object({
    item: idText, cost: rupees, price: rupees.default(0), qty: z.coerce.number().int().min(0).max(10_000).default(0),
    serials: z.array(z.union([z.string().max(80), z.tuple([z.string().max(40), z.string().max(40)])])).max(1000).default([]),
    sup: text(40).default(''), billNo: text(40).default(''), paid: rupees.default(0), mode, check: z.boolean().default(false),
    cond: z.enum(['New', 'Open box', 'Refurbished', 'Used']).default('New'), warr: z.coerce.number().int().min(0).max(60).default(12), photo: text(80).default(''),
  }), async ({ books, body, tx, who, reply }) => {
    const item = await needItem(books, body.item);
    // One line per phone; a comma keeps the two IMEIs of one phone together.
    const serials = body.serials.map((s) => (typeof s === 'string' ? s.split(/[,/|]+/) : s).map(serialKey).filter(Boolean)).filter((p) => p.length);
    const n = serials.length || body.qty;
    if (!n) throw bad('Enter how many came, or their numbers.');
    const seen = new Set<string>();
    for (const code of serials.flatMap((p) => p.slice(0, 2))) {
      if (code.length < 4) throw bad(`${code} is too short.`);
      if (/^\d{15}$/.test(code) && !imeiOk(code)) throw bad(`${code} is not a real IMEI. Check the digits.`);
      if (seen.has(code)) throw bad(`${code} is written twice.`);
      seen.add(code);
    }
    const sup = body.sup ? await books.get('sups', body.sup) : undefined;
    if (body.sup && !sup) throw missing('That supplier was not found. Sync and try again.');

    const have = Math.max(0, int((await tx.one<{ qty: number }>('select qty from stock_items where shop_id = $1 and item_id = $2 for update', [books.shopId, item.id]))?.qty))
      + (await books.where('units', 'item', item.id)).filter((u) => u.st === 'check' || u.st === 'repair').length;
    const lot = await books.nextId('GR');
    await books.put('lots', lot, { item: item.id, name: item.name, qty: n, cost: body.cost, total: n * body.cost, sup: body.sup, billNo: body.billNo, photo: body.photo, serials: serials.map((p) => p[0]) });
    const updated = {
      ...item, cost: have + n === 0 ? body.cost : Math.round((have * int(item.cost) + n * body.cost) / (have + n)),
      ...(body.price ? { price: body.price } : {}), ...(body.sup ? { sup: body.sup } : {}), ...(serials.length ? { serial: true } : {}),
    };
    await books.put('items', item.id, updated);
    await describeItem(tx, books.shopId, updated);
    for (const [sn, sn2 = ''] of serials) {
      const id = await books.nextId('U');
      const unit = { id, item: item.id, name: item.name, sn, sn2, st: body.check ? 'check' : 'ready', cond: body.cond, cost: body.cost, lot, sup: body.sup, warr: body.warr, log: [{ t: `Received in ${lot}`, at: Date.now() }] };
      const taken = await claim(tx, books.shopId, unit);
      if (taken) throw conflict(`${taken} is already in your stock.`);
      await books.put('units', id, unit);
    }
    if (!serials.length || !body.check) await moveStock(books, updated, n, 'Stock in', lot);
    // With no supplier it was paid on the spot; 'Old' is stock the shop already had, so no money moves.
    if (body.sup || body.mode !== 'Old') {
      await books.put('supbook', await books.nextId('V'), {
        sup: body.sup, buy: n * body.cost, pay: body.sup ? Math.min(body.paid, n * body.cost) : n * body.cost, mode: body.mode,
        note: `${lot} · ${n} × ${item.name}${body.billNo ? ` · bill ${body.billNo}` : ''}`,
      });
    }
    reply.id = lot;
    await audit(tx, who.label, 'stock-received', lot, { item: item.id, qty: n, cost: body.cost }, who.shopId);
  });

  action('erp/units/:id/check', stock, z.object({
    failed: z.array(need(60)).max(40), grade: z.enum(['A', 'B', 'C', 'D']).default('A'), note: text(300).default(''), photos: z.record(z.string().max(30), z.string().max(80)).default({}),
  }), async ({ books, id, body }) => {
    const u = await books.get('units', id);
    if (!u) throw missing('That phone was not found.');
    if (u.st === 'sold' || u.st === 'gone') throw conflict('This one is no longer in your shop.');
    const st = body.failed.length ? 'repair' : 'ready';
    await books.put('units', id, { ...u, st, failed: body.failed, grade: body.grade, note: body.note, photos: body.photos, checkedAt: Date.now(), log: logged(u, body.failed.length ? `Checked: ${body.failed.join(', ')}` : `Checked and passed, grade ${body.grade}`) });
    const item = await books.get('items', String(u.item));
    if (!item) return;
    if (u.st !== 'ready' && st === 'ready') await moveStock(books, item, 1, 'Checked and ready', id);
    if (u.st === 'ready' && st !== 'ready') await moveStock(books, item, -1, 'Kept aside for repair', id);
  });

  action('erp/units/:id/return-to-supplier', stock, z.object({}).loose(), async ({ books, id, tx, who }) => {
    const u = await books.get('units', id);
    if (!u) throw missing('That phone was not found.');
    if (u.st === 'sold' || u.st === 'gone') throw conflict('This one is no longer in your shop.');
    const item = await books.get('items', String(u.item));
    if (u.st === 'ready' && item) {
      if ((await freeStock(tx, books.shopId, item.id)) < 1) throw conflict('It is held for an online order.');
      await moveStock(books, item, -1, 'Sent back to supplier', id);
    }
    if (u.sup) await books.put('supbook', await books.nextId('V'), { sup: u.sup, buy: -int(u.cost), pay: 0, note: `Sent back ${u.name} ${u.sn}` });
    await books.put('units', id, { ...u, st: 'gone', log: logged(u, 'Sent back to the supplier') });
    await claim(tx, books.shopId, { ...u, st: 'gone' });
    await audit(tx, who.label, 'unit-returned', id, {}, who.shopId);
  });

  /* ---------- a bill ---------- */
  action('erp/bill', { perm: 'sell' }, z.object({
    kind: z.enum(['pos', 'bill', 'rough']).default('pos'),
    items: z.array(z.object({ id: idText.optional(), name: text(120).default(''), price: rupees, qty: pieces.default(1), serials: z.array(z.string().max(40)).max(200).default([]), gst: z.coerce.number().int().min(0).max(40).optional(), hsn: text(8).optional() })).min(1, 'Add at least one line.').max(200),
    who: text(40).default(''), name: text(80).default(''), phone: text(20).default(''), off: rupees.default(0), paid: rupees.optional(), mode,
    gstin: text(15).default(''), state: z.string().regex(/^(\d{2})?$/).default(''), note: text(200).default(''),
  }), async ({ books, body, tx, who, reply }) => {
    if (body.gstin && !gstinOk(body.gstin.toUpperCase())) throw bad('The GST number is not valid.');
    const data = await loadData(tx, books.shopId);
    const prefix = { pos: 'S', bill: 'B', rough: 'R' }[body.kind];
    const saleId = await books.nextId(prefix);
    const used = new Set<string>();
    const want = new Map<string, number>();
    const lines: J[] = [];
    const sold: J[] = [];
    for (const x of body.items) {
      if (!x.id) {
        if (!x.name) throw bad('Every line needs a name.');
        if (x.serials.length) throw bad('Numbers can only be billed against a product in your stock.');
        lines.push({ name: x.name, price: x.price, qty: x.qty, cost: 0, hsn: x.hsn || '8517', gst: x.gst ?? 18 });
        continue;
      }
      const item = await needItem(books, x.id);
      const service = item.kind === 'service';
      const picked: J[] = [];
      for (const raw of x.serials) {
        const code = serialKey(raw);
        const u = await unitByCode(tx, books.shopId, code);
        if (!u || u.item !== item.id) throw conflict(`${code} is not in your stock under ${item.name}.`);
        if (u.st === 'sold') throw conflict(`${code} is already sold${u.sale ? ` on bill ${u.sale}` : ''}.`);
        if (u.st !== 'ready') throw conflict(`${code} is not ready to sell.`);
        if (used.has(u.id)) throw bad(`${code} is on this bill twice.`);
        used.add(u.id);
        picked.push(u);
      }
      if (picked.length > x.qty) throw bad(`More numbers than pieces for ${item.name}.`);
      if (!service) {
        const before = want.get(item.id) ?? 0;
        const free = await freeStock(tx, books.shopId, item.id);
        if (before + x.qty > free) throw conflict(free > 0 ? `Only ${free} of ${item.name} can be sold.` : `${item.name} is out of stock.`);
        want.set(item.id, before + x.qty);
        // Pieces without a number can go unnamed; beyond those, the number has to be picked.
        const ready = (await books.where('units', 'item', item.id)).filter((u) => u.st === 'ready').length;
        const loose = Math.max(0, int(data.get('items', item.id)?.stock) - ready);
        if (picked.length < Math.min(x.qty - loose, ready)) throw conflict(`Choose which ${item.name} is being sold, by its number.`);
      }
      const cost = picked.length === x.qty ? Math.round(sum(picked, (u) => int(u.cost)) / x.qty) : int(item.cost);
      lines.push({ id: item.id, name: x.name || item.name, price: x.price, qty: x.qty, cost, hsn: x.hsn || item.hsn || hsnFor(item.cat), gst: x.gst ?? int(item.gst, 18), ...(picked.length ? { serials: picked.map((u) => u.sn) } : {}) });
      sold.push(...picked);
    }
    const before = sum(lines, (x) => int(x.price) * int(x.qty));
    if (body.off > before) throw bad('The discount is more than the bill.');
    const total = before - body.off;
    const paid = Math.min(body.paid ?? total, total);
    let who_ = body.who;
    if (who_ && !(await books.get('people', who_))) throw missing('That customer was not found. Sync and try again.');
    who_ ||= await person(books, body.name, body.phone);
    if (paid < total && !who_) throw bad("Add the customer's name or phone to leave money on credit.");

    const sale = {
      kind: body.kind, items: lines, who: who_, name: body.name, phone: phone10(body.phone), sum: before, off: body.off, coins: 0, total, cost: sum(lines, (x) => int(x.cost) * int(x.qty)), paid, mode: body.mode, ref: '', note: body.note, till: '',
      gst: body.kind !== 'rough' && !!data.shop.gstOn, gstin: body.gstin.toUpperCase(), state: body.state || (body.gstin ? body.gstin.slice(0, 2) : shopState(data)), at: Date.now(),
    };
    await books.put('sales', saleId, sale);
    for (const line of lines) {
      const item = line.id ? await books.get('items', String(line.id)) : undefined;
      if (item) await moveStock(books, item, -int(line.qty), 'Sold', saleId);
    }
    for (const u of sold) {
      const gone = { ...u, st: 'sold', sale: saleId, soldAt: Date.now(), buyer: body.name, phone: phone10(body.phone), log: logged(u, `Sold on ${saleId}`) };
      await books.put('units', u.id, gone);
      await claim(tx, books.shopId, gone);
    }
    if (who_ && total > paid) await books.put('credit', await books.nextId('K'), { who: who_, give: total - paid, got: 0, note: `Bill ${saleId}`, ref: saleId });
    // Loyalty coins, by the shop's own rule and in the same book the app writes (lib/data/deeds.dart `earn`).
    const rule: J = { on: true, per100: 1, first: 20, ...(data.shop.coins as J | undefined) };
    if (who_ && rule.on) {
      const first = !(await books.where('coins', 'who', who_)).length;
      const coins = (total < int(rule.minBill) ? 0 : Math.floor(total / 100) * int(rule.per100)) + (first ? int(rule.first) : 0);
      if (coins > 0) {
        await books.put('coins', await books.nextId('N'), { who: who_, n: coins, why: first ? `Welcome coins and bill ${saleId}` : `Bill ${saleId}`, ref: saleId });
        reply.coins = coins;
      }
    }
    reply.id = saleId;
    reply.total = total;
    await audit(tx, who.label, 'bill', saleId, { total, paid }, who.shopId);
  });

  /* ---------- goods back: a credit note, never an edited bill ---------- */
  action('erp/credit-note', { perm: ['sell', 'money'] }, z.object({
    sale: idText, lines: z.array(z.object({ line: z.coerce.number().int().min(0).max(199), qty: pieces, serials: z.array(z.string().max(40)).max(200).default([]) })).min(1).max(200), mode, why: text(200).default(''),
  }), async ({ books, body, tx, who, reply }) => {
    const sale = await books.get('sales', body.sale);
    if (!sale) throw missing('That bill was not found.');
    const notes = await books.where('crn', 'sale', sale.id);
    const back = (line: number) => sum(notes.flatMap((n) => list(n.items)).filter((x) => int(x.line) === line), (x) => int(x.qty));
    const bill = list(sale.items);
    const items: J[] = [];
    let amt = 0;
    let cost = 0;
    const handled = new Set<number>();
    for (const l of body.lines) {
      const x = bill[l.line];
      if (!x || handled.has(l.line)) throw bad('That line is not on the bill.');
      handled.add(l.line);
      const left = int(x.qty, 1) - back(l.line);
      if (l.qty > left) throw conflict(left > 0 ? `Only ${left} of ${x.name} can still come back.` : `${x.name} has already come back.`);
      const serials = l.serials.map(serialKey);
      const onLine = new Set(list(x.serials as unknown).map((s) => serialKey(s)));
      if (serials.some((s) => !onLine.has(s)) || serials.length > l.qty || new Set(serials).size !== serials.length) throw bad(`Those numbers do not match the bill line for ${x.name}.`);
      // With a numbered line, the numbers must say which pieces came back.
      if (serials.length < l.qty - (int(x.qty, 1) - onLine.size)) throw bad(`Say which ${x.name} came back, by its number.`);
      const each = int(sale.sum) === 0 ? 0 : Math.round((int(x.price) * int(sale.total)) / int(sale.sum));
      items.push({ line: l.line, id: x.id, name: x.name, qty: l.qty, amt: each * l.qty, cost: int(x.cost) * l.qty, serials, hsn: x.hsn, gst: int(x.gst, 18) });
      amt += each * l.qty;
      cost += int(x.cost) * l.qty;
    }
    const customer = String(sale.who ?? '');
    const off = customer ? Math.min(amt, Math.max(0, await owes(books, customer))) : 0;
    const id = await books.nextId('CN');
    await books.put('crn', id, { sale: sale.id, who: customer, name: sale.name, items, amt, cost, off, cash: amt - off, mode: body.mode, why: body.why, gst: !!sale.gst, gstin: sale.gstin, state: sale.state });
    if (off) await books.put('credit', await books.nextId('K'), { who: customer, give: 0, got: off, mode: 'Return', note: `Return ${id}`, ref: id });
    for (const x of items) {
      let checked = 0;
      for (const sn of x.serials as string[]) {
        const u = await unitByCode(tx, books.shopId, sn);
        if (!u || u.sale !== sale.id) continue;
        const home = { ...u, st: 'check', sale: '', soldAt: 0, buyer: '', phone: '', log: logged(u, `Came back, ${id}`) };
        const taken = await claim(tx, books.shopId, home);
        if (taken) throw conflict(`${taken} is already back in your stock.`);
        await books.put('units', u.id, home);
        checked++;
      }
      // A phone goes back on the shelf only after it is checked again.
      const item = x.id ? await books.get('items', String(x.id)) : undefined;
      if (item && int(x.qty) > checked) await moveStock(books, item, int(x.qty) - checked, 'Returned', id);
    }
    reply.id = id;
    reply.total = amt;
    await audit(tx, who.label, 'credit-note', id, { sale: sale.id, amt }, who.shopId);
  });

  /* ---------- looking things up ---------- */
  app.get('/vendor/erp/units/:code', async (req) => {
    const who = await seller(ctx, req, { perm: ['stock', 'sell', 'jobs'] });
    const code = serialKey((req.params as { code: string }).code);
    return ctx.db.tx(async (tx) => {
      const u = await unitByCode(tx, who.shopId, code);
      if (!u) throw missing('This number is not in your books.');
      const { cost, ...seen } = u;
      return { unit: who.can('stock') || who.can('money') ? u : seen, warrantyTill: coverTill(u) };
    });
  });

  app.post('/vendor/erp/count', async (req) => {
    const who = await seller(ctx, req, stock);
    const { codes } = parse(z.object({ codes: z.array(z.string().max(40)).max(10_000) }), req.body);
    return ctx.db.tx(async (tx) => {
      const units = (await loadData(tx, who.shopId)).all('units');
      const byCode = new Map(units.flatMap((u) => [u.sn, u.sn2].filter(Boolean).map((c) => [String(c), u] as const)));
      const found = new Set<string>();
      const sold: J[] = [];
      const unknown: string[] = [];
      for (const code of new Set(codes.map(serialKey).filter(Boolean))) {
        const u = byCode.get(code);
        if (!u) unknown.push(code);
        else if (u.st === 'sold' || u.st === 'gone') sold.push(u);
        else found.add(u.id);
      }
      return { missing: units.filter((u) => u.st !== 'sold' && u.st !== 'gone' && !found.has(u.id)), sold, unknown, found: found.size };
    });
  });
};
