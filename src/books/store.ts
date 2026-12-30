// The shop's books: the same records the vendor app keeps, each stamped with a revision for sync.
import type { Ctx } from '../context.ts';
import type { Tx } from '../db.ts';
import { openJson } from '../lib/secure.ts';
import type { J } from '../lib/util.ts';

/** Money and stock documents: what they said before a change is kept for good. */
const KEPT = new Set(['sales', 'crn', 'supbook', 'units', 'lots', 'costs', 'spays', 'credit', 'olds', 'staff', 'payouts', 'dpay', 'rloads', 'rech', 'sims', 'tills']);

export type Viewer = { owner: boolean; staffId: string; can(p: 'orders' | 'jobs' | 'deliver' | 'stock' | 'sell' | 'money'): boolean };
export const OWNER: Viewer = { owner: true, staffId: '', can: () => true };

export type Change = { changes: Record<string, J[]>; gone: Record<string, string[]> };

/** Takes the shop's row for the rest of the transaction. Always before any stock row, so writers never deadlock. */
export async function lockShops(tx: Tx, shopIds: string[]) {
  if (shopIds.length) await tx.q('select 1 from shops where id = any($1) order by id for no key update', [[...new Set(shopIds)]]);
}

export class Books {
  tx: Tx;
  ctx: Ctx;
  shopId: string;
  actor: string;
  touched = new Map<string, Set<string>>();
  private stamp?: number;

  constructor(tx: Tx, ctx: Ctx, shopId: string, actor = 'system') {
    this.tx = tx;
    this.ctx = ctx;
    this.shopId = shopId;
    this.actor = actor;
  }

  /** One revision per transaction. Holding the shop row until commit keeps revisions in commit order. */
  async rev(): Promise<number> {
    this.stamp ??= (await this.tx.one<{ rev: number }>('update shops set rev = rev + 1 where id = $1 returning rev', [this.shopId]))!.rev;
    return this.stamp;
  }

  private mark(book: string, id: string) {
    if (!this.touched.has(book)) this.touched.set(book, new Set());
    this.touched.get(book)!.add(id);
  }

  raw(book: string, id: string) {
    return this.tx.one<{ data: J; up: number; rev: number; deleted: boolean }>('select data, up, rev, deleted from records where shop_id = $1 and book = $2 and id = $3', [this.shopId, book, id]);
  }
  async get(book: string, id: string): Promise<J | undefined> {
    const r = await this.raw(book, id);
    return r && !r.deleted ? r.data : undefined;
  }
  async all(book: string): Promise<J[]> {
    return (await this.tx.q<{ data: J }>('select data from records where shop_id = $1 and book = $2 and not deleted order by rev, id', [this.shopId, book])).map((r) => r.data);
  }
  /** Records of a book where one field has one value. */
  async where(book: string, field: string, value: string): Promise<J[]> {
    return (await this.tx.q<{ data: J }>('select data from records where shop_id = $1 and book = $2 and not deleted and data->>$3 = $4 order by id', [this.shopId, book, field, value])).map((r) => r.data);
  }

  async put(book: string, id: string, data: J, up = Date.now()): Promise<J> {
    const rec = { ...data, id, at: data.at ?? up, up };
    if (KEPT.has(book)) {
      const had = await this.raw(book, id);
      if (had && !had.deleted && JSON.stringify({ ...had.data, up: 0 }) !== JSON.stringify({ ...rec, up: 0 })) await this.keep(book, id, had.data);
    }
    await this.tx.q(
      `insert into records (shop_id, book, id, data, up, rev) values ($1,$2,$3,$4,$5,$6)
       on conflict (shop_id, book, id) do update set data = excluded.data, up = excluded.up, rev = excluded.rev, deleted = false`,
      [this.shopId, book, id, JSON.stringify(rec), up, await this.rev()],
    );
    this.mark(book, id);
    return rec;
  }
  private async keep(book: string, id: string, data: J) {
    await this.tx.q('insert into record_history (shop_id, book, rec_id, data, actor) values ($1,$2,$3,$4,$5)', [this.shopId, book, id, JSON.stringify(data), this.actor]);
  }

  async patch(book: string, id: string, fields: J): Promise<J | undefined> {
    const had = await this.get(book, id);
    return had ? this.put(book, id, { ...had, ...fields }) : undefined;
  }

  /** A change that follows from another record. It keeps the record's time, so the phone's own edit of it still counts. */
  async follow(book: string, id: string, fields: J) {
    const had = await this.raw(book, id);
    if (had && !had.deleted) await this.put(book, id, { ...had.data, ...fields }, had.up);
  }

  async remove(book: string, id: string, up = Date.now()) {
    const had = await this.raw(book, id);
    if (had && !had.deleted && KEPT.has(book)) await this.keep(book, id, had.data);
    await this.tx.q(
      `insert into records (shop_id, book, id, data, up, rev, deleted) values ($1,$2,$3,'{}',$4,$5,true)
       on conflict (shop_id, book, id) do update set data = '{}', up = excluded.up, rev = excluded.rev, deleted = true`,
      [this.shopId, book, id, up, await this.rev()],
    );
    this.mark(book, id);
  }

  /** Sends a record to the phones again, unchanged: used when a phone's copy is wrong. */
  async touch(book: string, id: string) {
    const rev = await this.rev();
    const hit = await this.tx.one('update records set rev = $4 where shop_id = $1 and book = $2 and id = $3 returning id', [this.shopId, book, id, rev]);
    if (!hit) await this.tx.q("insert into records (shop_id, book, id, data, up, rev, deleted) values ($1,$2,$3,'{}',0,$4,true)", [this.shopId, book, id, rev]);
    this.mark(book, id);
  }

  async number(k: string, start = 1): Promise<number> {
    const r = await this.tx.one<{ n: number }>(
      'insert into counters (shop_id, k, n) values ($1,$2,$3) on conflict (shop_id, k) do update set n = counters.n + 1 returning n',
      [this.shopId, k, start],
    );
    return r!.n;
  }
  /** "S-7-SV": numbers made by the server, in their own series so they never clash with a phone's. */
  async nextId(prefix: string): Promise<string> {
    return `${prefix}-${await this.number(prefix)}-SV`;
  }

  /** A line in the list behind the bell, and a push message. */
  async note(title: string, text: string, img: string, go: string) {
    await this.put('notes', await this.nextId('Z'), { title, text, img, go, read: false });
    await this.tx.q("insert into push_outbox (to_kind, to_id, title, body, go) values ('shop',$1,$2,$3,$4)", [this.shopId, title, text, go]);
  }

  /** What this transaction changed, shaped like a sync reply. */
  async changes(viewer: Viewer = OWNER): Promise<Change> {
    const rows: { book: string; id: string; data: J; deleted: boolean }[] = [];
    for (const [book, ids] of this.touched) {
      rows.push(...(await this.tx.q<{ book: string; id: string; data: J; deleted: boolean }>('select book, id, data, deleted from records where shop_id = $1 and book = $2 and id = any($3)', [this.shopId, book, [...ids]])));
    }
    return present(this.tx, this.ctx, this.shopId, rows, viewer);
  }
}

/** Turns stored rows into what one person may see, with the server's own facts laid over them. */
export async function present(tx: Tx, ctx: Ctx, shopId: string, rows: { book: string; id: string; data: J; deleted: boolean }[], viewer: Viewer): Promise<Change> {
  const changes: Record<string, J[]> = {};
  const gone: Record<string, string[]> = {};
  const live = new Map<string, J[]>();
  for (const r of rows) {
    if (!mayRead(viewer, r.book, r.id, r.data, r.deleted)) continue;
    if (r.deleted) (gone[r.book] ??= []).push(r.id);
    else (live.get(r.book) ?? live.set(r.book, []).get(r.book)!).push(r.data);
  }
  for (const [book, list] of live) changes[book] = await overlay(tx, ctx, shopId, book, list, viewer);
  return { changes, gone };
}

/** Books a team member sees only with the matching permission. */
const READ: Record<string, ('orders' | 'jobs' | 'deliver' | 'stock' | 'sell' | 'money')[]> = {
  payouts: ['money'], costs: ['money'], adbook: ['money'], credit: ['money', 'sell', 'deliver'], supbook: ['money', 'stock'], rloads: ['money', 'sell'], dpay: ['money', 'jobs'],
};
function mayRead(v: Viewer, book: string, id: string, data: J, deleted: boolean): boolean {
  if (v.owner) return true;
  if (book === 'staff') return id === v.staffId;
  if (book === 'spays' || book === 'leaves') return v.can('money') || (!deleted && data.staff === v.staffId) || deleted;
  const need = READ[book];
  return !need || need.some((p) => v.can(p));
}

async function overlay(tx: Tx, ctx: Ctx, shopId: string, book: string, list: J[], viewer: Viewer): Promise<J[]> {
  if (book === 'items') {
    const ids = list.map((r) => r.id);
    const rows = await tx.q(
      `select s.item_id, s.qty, o.st as offer_st, o.why, o.product_id from stock_items s
         left join offers o on o.shop_id = s.shop_id and o.item_id = s.item_id where s.shop_id = $1 and s.item_id = any($2)`,
      [shopId, ids],
    );
    const by = new Map(rows.map((r) => [r.item_id, r]));
    const wst: Record<string, string> = { live: 'live', off: 'paused', review: 'review', rejected: 'rejected' };
    return list.map((r) => {
      const s = by.get(r.id);
      if (!s) return r;
      return { ...r, ...(r.kind === 'service' ? {} : { stock: Math.max(0, s.qty) }), ...(s.offer_st ? { wst: wst[s.offer_st], why: s.why, web: true, pid: s.product_id } : {}) };
    });
  }
  if (book === 'jobs') {
    const sees = viewer.owner || viewer.can('jobs') || viewer.can('deliver');
    return list.map((r) => {
      const sealed = (r.lock as J | undefined)?._enc;
      return sealed ? { ...r, lock: sees ? openJson(ctx.config.dataKey, String(sealed)) : {} } : r;
    });
  }
  if (book === 'shop') {
    const server = await shopForClient(tx, ctx, shopId, viewer.owner);
    return list.map((r) => ({ ...r, ...server, id: 'shop' }));
  }
  return list;
}

/** The shop's record as its owner sees it: the books' own settings plus what only the server decides. */
export async function shopForClient(tx: Tx, ctx: Ctx, shopId: string, owner: boolean): Promise<J> {
  const s = await tx.one('select * from shops where id = $1', [shopId]);
  if (!s || s.st === 'none') return {};
  const rec = await tx.one<{ data: J }>("select data from records where shop_id = $1 and book = 'shop' and id = 'shop' and not deleted", [shopId]);
  const docs = await tx.q('select k, pic, st, why from shop_docs where shop_id = $1 order by k', [shopId]);
  const out: J = { ...rec?.data, id: 'shop', st: s.st, why: s.why, fee: s.fee_pct, name: s.name, owner: s.owner_name, addr: s.addr, pin: s.pin, gst: s.gst, phone: s.owner_phone, open: s.open, auto: s.auto, does: s.does };
  if (owner) {
    out.docs = docs.map((d) => ({ k: d.k, pic: d.pic, st: d.st, ...(d.why ? { why: d.why } : {}) }));
    if (s.bank_enc) out.bank = openJson(ctx.config.dataKey, s.bank_enc);
  } else {
    delete out.bank;
    delete out.docs;
  }
  return out;
}
