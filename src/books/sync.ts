// POST /vendor/sync: the phone's changes in, everything that changed elsewhere out.
// Sending the same batch again changes nothing: records are compared by their time, stock by the difference.
import { z } from 'zod';
import { seller, type Perm, type Seller } from '../auth.ts';
import type { Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { audit, bad, parse } from '../lib/http.ts';
import { sealJson } from '../lib/secure.ts';
import { hidePhones, int, serialKey, type J } from '../lib/util.ts';
import { closeAuction, type AuctionRow } from '../market/auctions.ts';
import { describeItem, ensureItem, shift } from './stock.ts';
import { Books, present, type Change } from './store.ts';

/** Written only by the server. */
const SERVER = new Set(['orders', 'asks', 'returns', 'leads', 'auctions', 'carts', 'payouts', 'reviews', 'adbook']);
/** The phone keeps a copy; the server's version is the real one. */
const COPIES = new Set(['boosts', 'coupons', 'tickets']);

/** Who in a team may write which book. The owner may write them all. An empty list means the owner only. */
const WRITE: Record<string, Perm[] | 'any'> = {
  shop: [], staff: [], items: ['stock'], moves: ['stock', 'sell', 'jobs', 'orders', 'deliver'], units: ['stock', 'sell', 'orders'], lots: ['stock'], olds: ['stock'], sups: ['stock'], supbook: ['stock', 'money'],
  sales: ['sell'], tills: ['sell'], quotes: ['sell'], vouchers: ['sell'], crn: ['sell', 'money'], coins: ['sell', 'deliver'], credit: ['sell', 'money', 'deliver'],
  jobs: ['jobs', 'deliver'], prices: ['jobs'], dealers: ['jobs', 'money'], djobs: ['jobs', 'money'], dpay: ['jobs', 'money'], rsups: ['sell'], rloads: ['sell'], rech: ['sell'], sims: ['sell'],
  costs: ['money'], spays: ['money'], leaves: ['money'], people: 'any', demands: 'any', fits: 'any', stolen: 'any', health: 'any', notes: 'any', posts: 'any',
};
/** Books later ops depend on go first. */
const ORDER: Record<string, number> = { items: 0, lots: 1, sales: 2, crn: 3, units: 4, moves: 5 };

const opSchema = z.object({
  c: z.string().max(20),
  rid: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
  op: z.enum(['put', 'del']),
  r: z.record(z.string(), z.unknown()).optional(),
  at: z.number().int().nonnegative(),
});
export type Op = z.output<typeof opSchema>;
type Refusal = { c: string; id: string; why: string };

const linesOf = (r: J): J[] => (Array.isArray(r.items) ? r.items : []);
const serialsOf = (line: J): string[] => (Array.isArray(line.serials) ? line.serials.map(serialKey).filter(Boolean) : []);
const codesOf = (u: J): string[] => [...new Set([serialKey(u.sn), serialKey(u.sn2)].filter(Boolean))];
const onShelf = (st: unknown) => st !== 'sold' && st !== 'gone';

export async function unitByCode(tx: Tx, shopId: string, code: string): Promise<J | undefined> {
  const r = await tx.one<{ data: J }>(
    `select data from records where shop_id = $1 and book = 'units' and not deleted and (data->>'sn' = $2 or data->>'sn2' = $2)
      order by (data->>'st' in ('sold','gone')), up desc limit 1`,
    [shopId, code],
  );
  return r?.data;
}

/** Takes the unit's numbers for this shop. Returns the number somebody else already holds, if any. */
export async function claim(tx: Tx, shopId: string, unit: J): Promise<string | null> {
  await tx.q('delete from unit_codes where shop_id = $1 and unit_id = $2', [shopId, unit.id]);
  if (!onShelf(unit.st)) return null;
  for (const code of codesOf(unit)) {
    const hit = await tx.one('insert into unit_codes (shop_id, code, unit_id) values ($1,$2,$3) on conflict do nothing returning code', [shopId, code, unit.id]);
    if (!hit) {
      await tx.q('delete from unit_codes where shop_id = $1 and unit_id = $2', [shopId, unit.id]);
      return code;
    }
  }
  return null;
}

/** May a sold unit leave "sold"? Only when its bill is gone or a credit note takes it back. */
async function mayUnsell(books: Books, unit: J): Promise<boolean> {
  const sale = String(unit.sale ?? '');
  if (!sale) return false; // sold through an online order: only a return changes it
  if (!(await books.get('sales', sale))) return true;
  const codes = new Set(codesOf(unit));
  return (await books.where('crn', 'sale', sale)).some((n) => linesOf(n).some((l) => serialsOf(l).some((s) => codes.has(s))));
}

/** The bill takes its units out of stock at once. A unit another bill already sold stays with the first. */
async function applySale(books: Books, sale: J): Promise<J[]> {
  const clashes: J[] = [];
  const mine = new Set<string>();
  const backed = new Set((await books.where('crn', 'sale', sale.id)).flatMap((n) => linesOf(n).flatMap(serialsOf)));
  for (const line of linesOf(sale)) {
    for (const code of serialsOf(line)) {
      mine.add(code);
      if (backed.has(code)) continue;
      const u = await unitByCode(books.tx, books.shopId, code);
      if (!u) continue;
      if (u.st === 'sold' && u.sale !== sale.id) clashes.push({ serial: code, item: String(line.id ?? ''), on: String(u.sale || u.order || '') });
      else if (u.st !== 'sold') {
        await books.follow('units', u.id, { st: 'sold', sale: sale.id, soldAt: sale.at, buyer: sale.name ?? '', phone: sale.phone ?? '' });
        await claim(books.tx, books.shopId, { ...u, st: 'sold' });
      }
    }
  }
  // Numbers taken off an edited bill go back on the shelf.
  for (const u of await books.where('units', 'sale', sale.id)) {
    if (u.st === 'sold' && !codesOf(u).some((c) => mine.has(c))) await putBack(books, u);
  }
  return clashes;
}

async function putBack(books: Books, unit: J) {
  await books.follow('units', unit.id, { st: 'ready', sale: '', soldAt: 0, buyer: '', phone: '' });
  await claim(books.tx, books.shopId, { ...unit, st: 'ready' });
}

/** How much of a stock move really changes the shelf. */
async function effect(books: Books, m: J): Promise<number> {
  const by = int(m.by);
  const ref = String(m.ref ?? '');
  const item = String(m.item ?? '');
  // Online orders and returns are counted by the server itself.
  if (/^(SH|RT)-/.test(ref)) return 0;
  if (ref.startsWith('U-')) {
    const u = await books.raw('units', ref);
    if (u?.deleted && u.data.refused) return 0;
  }
  if (ref.startsWith('GR-') && by > 0) {
    const n = await books.tx.one<{ n: number }>("select count(*)::int as n from records where shop_id = $1 and book = 'units' and deleted and data->>'lot' = $2 and data->>'item' = $3", [books.shopId, ref, item]);
    return Math.max(0, by - n!.n);
  }
  if (by < 0 && /^[SBR]-/.test(ref)) {
    const sale = await books.get('sales', ref);
    const clashes = (sale?.clash as J[] | undefined)?.filter((c) => c.item === item).length ?? 0;
    return Math.min(0, by + clashes);
  }
  return by;
}

const applied = async (books: Books, move: J) => (typeof move.done === 'number' ? move.done : effect(books, move));

async function apply(books: Books, who: Seller, op: Op, refused: Refusal[]) {
  const { c, rid: id } = op;
  const no = (why: string) => refused.push({ c, id, why });
  if (SERVER.has(c)) {
    await books.touch(c, id);
    return no('Only the server writes this.');
  }
  if (COPIES.has(c)) {
    if (await books.raw(c, id)) await books.touch(c, id);
    return;
  }
  const allow = WRITE[c];
  if (!allow) return no('Unknown book.');
  const owner = who.kind === 'vendor';
  if (!owner && allow !== 'any' && !allow.some((p) => who.can(p))) {
    // Anyone in the team may open a new job card.
    if (!(c === 'jobs' && op.op === 'put' && !(await books.raw(c, id)))) {
      if (await books.raw(c, id)) await books.touch(c, id);
      else if (c !== 'shop') await books.touch(c, id);
      return no('Ask the shop owner to allow this for you.');
    }
  }
  if (c === 'posts') return applyPost(books, op);

  // The phone's clock may run fast; it cannot win for ever by claiming the future.
  const up = Math.min(int(op.r?.up, op.at), Date.now() + 300_000);
  const had = await books.raw(c, id);
  if (had && had.up > up) {
    await books.touch(c, id);
    return no('A newer change of this was already saved.');
  }

  // The same version again is a retry after a lost reply: it was already dealt with.
  if (had && had.up === up && had.deleted === (op.op === 'del') && !had.data.refused) return;

  if (op.op === 'del') {
    if (c === 'shop') return no('The shop record cannot be removed.');
    const old = had && !had.deleted ? had.data : undefined;
    await books.remove(c, id, up);
    if (!old) return;
    if (c === 'moves') await shift(books, String(old.item), -(await applied(books, old)));
    if (c === 'units') await books.tx.q('delete from unit_codes where shop_id = $1 and unit_id = $2', [books.shopId, id]);
    if (c === 'sales') for (const u of await books.where('units', 'sale', id)) await putBack(books, u);
    if (c === 'items') await books.tx.q("update offers set st = 'off', updated_at = now() where shop_id = $1 and item_id = $2 and st = 'live'", [books.shopId, id]);
    if (c === 'staff') await books.tx.q('delete from sessions where shop_id = $1 and staff_id = $2', [books.shopId, id]);
    return;
  }

  const r: J = { ...op.r, id };
  delete r.up;
  delete r.clash; // the server's own finding
  if (JSON.stringify(r).length > 100_000) return no('This entry is too large.');

  switch (c) {
    case 'shop': {
      if (id !== 'shop') return no('There is only one shop record.');
      // Approval, fee, papers and bank are not the phone's to set.
      for (const k of ['st', 'why', 'fee', 'docs', 'bank', 'phone']) delete r[k];
      const state = /^\d{2}$/.test(String(r.state ?? '')) ? String(r.state) : /^\d{2}[A-Z]/.test(String(r.gst ?? '')) ? String(r.gst).slice(0, 2) : null;
      await books.tx.q(
        `update shops set name = coalesce(nullif($2,''), name), owner_name = coalesce(nullif($3,''), owner_name), addr = coalesce(nullif($4,''), addr), pin = coalesce(nullif($5,''), pin),
           gst = coalesce($6, gst), open = coalesce($7, open), auto = coalesce($8, auto), state_code = coalesce($9, state_code) where id = $1`,
        [books.shopId, String(r.name ?? ''), String(r.owner ?? ''), String(r.addr ?? ''), String(r.pin ?? ''), typeof r.gst === 'string' ? r.gst.toUpperCase() : null,
          typeof r.open === 'boolean' ? r.open : null, typeof r.auto === 'boolean' ? r.auto : null, state],
      );
      break;
    }
    case 'items':
      await describeItem(books.tx, books.shopId, r);
      break;
    case 'moves': {
      const before = had && !had.deleted ? await applied(books, had.data) : 0;
      // What it really changed is kept with it: the bill it belongs to may be gone by the time it is undone.
      const done = await effect(books, r);
      await books.put(c, id, { ...r, done }, up);
      await ensureItem(books.tx, books.shopId, String(r.item ?? ''));
      return shift(books, String(r.item ?? ''), done - before);
    }
    case 'jobs': {
      const lock = r.lock as J | undefined;
      if (r.st === 'out' || r.st === 'back') r.lock = {};
      // Someone who cannot see the lock must not wipe it by saving the card.
      else if (!owner && !who.can('jobs') && !who.can('deliver')) r.lock = had?.data.lock ?? {};
      else if (lock && !lock._enc && Object.keys(lock).length) r.lock = { _enc: sealJson(books.ctx.config.dataKey, lock) };
      else r.lock = lock?._enc ? had?.data.lock ?? {} : {};
      break;
    }
    case 'sales': {
      const rec = await books.put(c, id, r, up);
      const clash = await applySale(books, rec);
      if (clash.length) {
        const first = clash.map((x) => `${x.serial} (on ${x.on})`).join(', ');
        await books.put(c, id, { ...rec, clash }, up);
        if (!had) await books.note('Sold twice?', `Bill ${id} has a number that was already sold: ${first}. Check the phone and the money.`, 'ic_help', `/bill/${id}`);
        no(`Already sold: ${first}.`);
      }
      return;
    }
    case 'units': {
      const old = had && !had.deleted ? had.data : undefined;
      if (old?.st === 'sold') {
        const other = r.st === 'sold' && r.sale && old.sale && r.sale !== old.sale;
        if (other || (r.st !== 'sold' && !(await mayUnsell(books, old)))) {
          await books.touch(c, id);
          return no('This one is already sold.');
        }
      }
      const taken = await claim(books.tx, books.shopId, r);
      if (taken) {
        if (old) {
          await claim(books.tx, books.shopId, old);
          await books.touch(c, id);
        } else {
          // Kept as a removed row, so the stock that came with it is not counted.
          await books.tx.q(
            `insert into records (shop_id, book, id, data, up, rev, deleted) values ($1,'units',$2,$3,$4,$5,true)
             on conflict (shop_id, book, id) do update set data = excluded.data, rev = excluded.rev, deleted = true`,
            [books.shopId, id, JSON.stringify({ id, refused: true, lot: r.lot, item: r.item }), up, await books.rev()],
          );
          await books.touch(c, id);
          await books.note('Number already in stock', `${taken} is already in your stock, so it was not added again.`, 'ic_help', '/stock');
        }
        return no(`${taken} is already in your stock.`);
      }
      break;
    }
    case 'crn': {
      const rec = await books.put(c, id, r, up);
      const sale = await books.get('sales', String(rec.sale ?? ''));
      if (!had && sale) {
        const sold = linesOf(sale).map((l) => int(l.qty, 1));
        for (const n of await books.where('crn', 'sale', sale.id)) for (const l of linesOf(n)) sold[int(l.line)] = (sold[int(l.line)] ?? 0) - int(l.qty);
        if (sold.some((q) => q < 0)) {
          await books.note('Returned twice?', `Bill ${sale.id} has more returned than was sold. Check credit note ${id}.`, 'ic_returns', `/bill/${sale.id}`);
          no('More has been returned on this bill than was sold.');
        }
      }
      return;
    }
    case 'olds':
      // Sold over the counter: it must not stay for sale online or in an auction.
      if (r.st === 'sold' && had?.data.st !== 'sold') await withdraw(books, id);
      break;
    case 'staff':
      if (r.can !== undefined && !Array.isArray(r.can)) return no('The permissions are not readable.');
      break;
    case 'notes':
      break;
  }
  await books.put(c, id, r, up);
}

async function withdraw(books: Books, oldId: string) {
  const { tx, shopId } = books;
  const held = await tx.one<{ reserved: number }>('select reserved from stock_items where shop_id = $1 and item_id = $2', [shopId, oldId]);
  if (held?.reserved) await books.note('Sold twice?', `${oldId} is also in an online order. Refuse that order.`, 'ic_help', '/orders');
  await tx.q('delete from offers where shop_id = $1 and item_id = $2', [shopId, oldId]);
  await tx.q('update stock_items set qty = reserved where shop_id = $1 and item_id = $2', [shopId, oldId]);
  await tx.q("update listing_requests set st = 'gone' where shop_id = $1 and item_id = $2 and st = 'review'", [shopId, oldId]);
  const a = await tx.one<AuctionRow>("select * from auctions where shop_id = $1 and old_id = $2 and st = 'on' for update", [shopId, oldId]);
  if (a) await closeAuction(tx, books.ctx, a, 'off');
}

/** Community questions are seen by every shop, so they live apart and carry no names. */
async function applyPost(books: Books, op: Op) {
  const { tx, shopId } = books;
  await tx.q('select pg_advisory_xact_lock(727002)');
  const had = await tx.one<{ shop_id: string }>("select shop_id from shared where book = 'posts' and id = $1", [op.rid]);
  if (op.op === 'del') {
    if (had?.shop_id === shopId) await tx.q("update shared set deleted = true, rev = nextval('shared_rev') where book = 'posts' and id = $1", [op.rid]);
    return;
  }
  if (had) return;
  const shop = await tx.one<{ area: string }>('select area from shops where id = $1', [shopId]);
  const post = { id: op.rid, who: `Technician, ${shop?.area || 'Ayodhya'}`, x: hidePhones(String(op.r?.x ?? '')).slice(0, 600), tag: String(op.r?.tag ?? '').slice(0, 30), at: int(op.r?.at, op.at), ans: [] };
  if (post.x) await tx.q("insert into shared (book, id, data, shop_id, rev) values ('posts',$1,$2,$3, nextval('shared_rev'))", [op.rid, JSON.stringify(post), shopId]);
}

export async function sync(books: Books, who: Seller, cursor: string, ops: Op[]): Promise<Change & { cursor: string; refused?: Refusal[]; more?: boolean }> {
  const { tx, shopId } = books;
  // One writer per shop at a time, so no change is ever numbered below a cursor already handed out.
  await tx.q('select 1 from shops where id = $1 for no key update', [shopId]);
  const refused: Refusal[] = [];
  for (const op of [...ops].sort((a, b) => (ORDER[a.c] ?? 9) - (ORDER[b.c] ?? 9))) await apply(books, who, op, refused);

  let [mine, common] = cursor.split('.').map((x) => Number(x) || 0);
  mine ??= 0;
  common ??= 0;
  if (who.kind === 'staff' && who.permRev > who.seenPermRev) {
    mine = 0; // what this person may see has changed: send it all again
    await tx.q('update sessions set perm_rev = $2 where token_hash = $1', [who.tokenHash, who.permRev]);
  }
  const MAX = 5000;
  type Row = { book: string; id: string; data: J; deleted: boolean; rev: number };
  let rows = await tx.q<Row>("select book, id, data, deleted, rev from records where shop_id = $1 and rev > $2 and book <> 'posts' order by rev limit $3", [shopId, mine, MAX + 1]);
  let more = false;
  let upto = (await tx.one<{ rev: number }>('select rev from shops where id = $1', [shopId]))!.rev;
  if (rows.length > MAX) {
    const edge = rows[MAX].rev;
    let keep = rows.filter((r) => r.rev < edge);
    // One very large save all carries the same number: send it whole.
    if (!keep.length) keep = await tx.q<Row>("select book, id, data, deleted, rev from records where shop_id = $1 and rev = $2 and book <> 'posts'", [shopId, edge]);
    rows = keep;
    upto = rows[rows.length - 1].rev;
    more = true;
  }
  const out = await present(tx, books.ctx, shopId, rows, { owner: who.kind === 'vendor', staffId: who.staffId, can: (p) => who.can(p) });

  const shared = await tx.q<{ book: string; id: string; data: J; deleted: boolean; rev: number }>('select book, id, data, deleted, rev from shared where rev > $1 order by rev limit 500', [common]);
  for (const s of shared) {
    if (s.deleted) (out.gone[s.book] ??= []).push(s.id);
    else (out.changes[s.book] ??= []).push(s.data);
    common = s.rev;
  }
  return { cursor: `${upto}.${common}`, ...out, ...(refused.length ? { refused } : {}), ...(more ? { more } : {}) };
}

export const syncRoutes: Routes = (app, ctx) => {
  app.post('/vendor/sync', { bodyLimit: 8 * 1024 * 1024 }, async (req) => {
    const who = await seller(ctx, req, { anyState: true });
    const b = parse(z.object({ cursor: z.string().max(40).default(''), ops: z.array(opSchema).max(200, 'Send at most 200 changes at a time.').default([]) }), req.body);
    // Before approval a shop has only its own details to keep.
    if (who.st !== 'approved' && b.ops.some((o) => !['shop', 'notes'].includes(o.c))) throw bad('Your shop is not approved yet.');
    return ctx.db.tx(async (tx) => {
      const books = new Books(tx, ctx, who.shopId, who.label);
      const out = await sync(books, who, b.cursor, b.ops);
      if (b.ops.some((o) => o.c === 'staff')) await audit(tx, who.label, 'team-changed', '', { ids: b.ops.filter((o) => o.c === 'staff').map((o) => o.rid) }, who.shopId, req.ip);
      return out;
    });
  });
};
