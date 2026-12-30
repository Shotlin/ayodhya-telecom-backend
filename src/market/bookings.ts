// Repairs, selling or exchanging an old phone, returns and business enquiries.
// One booking goes to one shop; the shop sees a first name, an area and a slot, never a phone number.
import { z } from 'zod';
import { customer } from '../auth.ts';
import type { Ctx, Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { audit, bad, conflict, idText, limit, missing, need, once, parse, text } from '../lib/http.ts';
import { sealJson } from '../lib/secure.ts';
import { clock, dayName, hidePhones, ifscOk, imeiOk, upiOk, type J } from '../lib/util.ts';
import { loadFile, saveFile } from '../files.ts';
import { Books, lockShops } from '../books/store.ts';
import { content } from './catalog.ts';
import { settings } from './settings.ts';
import { faultCuts, kitAdds, lookTwice, repairCost, tiers, usedValue, type Answers, type PriceBook } from './quote.ts';
import type { ShipLine } from './shipments.ts';
import { readChat, writeChat } from './chat.ts';
import { dropOrder, newPhone, placeExchange, sellers, shownPrice } from './exchange.ts';

export const EXCHANGE_BONUS = 3000;

export type Booking = {
  id: string; user_id: number; kind: 'repair' | 'sell' | 'exchange' | 'business'; st: string; stage: number; details: J; secret_enc: string | null; quote: number; offer: number | null;
  why: string; shop_id: string | null; tried: string[]; job_id: string; order_id: string | null; msgs: { by: 'customer' | 'shop'; x: string; at: number }[]; created_at: Date;
};

const brandPic: Record<string, string> = { Apple: 'phone_black', Samsung: 'phone_blue', OnePlus: 'phone_mint', Xiaomi: 'phone_white', Vivo: 'phone_blue', Oppo: 'phone_white', Realme: 'phone_mint', Google: 'phone_white', Motorola: 'phone_black' };
const phoneImg = (brand: string) => brandPic[brand] ?? 'phone_blue';

/* ---------- which shop ---------- */
async function pickShop(tx: Tx, b: Booking): Promise<string | undefined> {
  if (b.kind === 'repair' && b.details.mode === 'Walk in') {
    // Walking in means Ayodhya Telecom's own counter, never a partner's.
    const house = await content<{ id?: string }>(tx, 'houseShop', {});
    return house.id && !b.tried.includes(house.id) ? house.id : undefined;
  }
  const job = b.kind === 'repair' ? 'repair' : 'old phone';
  // An exchange goes only to a shop that can also hand over the new phone.
  const able = b.kind === 'exchange' ? await sellers(tx, b) : null;
  const r = await tx.one<{ id: string }>(
    `select s.id from shops s where s.st = 'approved' and s.open and not (s.id = any($1)) and exists (select 1 from unnest(s.does) d where d ilike $2)
        and ($4::text[] is null or s.id = any($4))
      order by (s.pin = $3) desc, (select count(*) from bookings x where x.shop_id = s.id and x.st in ('new','quote','yes')), s.approved_at, s.id limit 1`,
    [b.tried, `%${job}%`, b.details.pin ?? '', able],
  );
  return r?.id;
}

/** Puts the booking in front of a shop, or leaves it for the team to place by hand. */
export async function assign(tx: Tx, ctx: Ctx, b: Booking, shopId?: string) {
  const target = shopId ?? (await pickShop(tx, b));
  b.shop_id = target ?? null;
  await tx.q("update bookings set shop_id = $2, st = 'new', tried = $3, updated_at = now() where id = $1", [b.id, b.shop_id, b.tried]);
  if (!target) return;
  await lockShops(tx, [target]);
  const books = new Books(tx, ctx, target, 'system');
  const names: string[] = [];
  for (const [i, name] of (b.details.photos as string[]).entries()) {
    const data = await loadFile(ctx, tx, `user:${b.user_id}`, name);
    if (!data) continue;
    const copy = `${b.id}-${i + 1}.jpg`;
    await saveFile(ctx, tx, `shop:${target}`, copy, data);
    names.push(copy);
  }
  await writeShopRecord(books, b, names);
  await books.note(b.kind === 'repair' ? 'New repair request' : 'Old phone offered', `${b.details.brand} ${b.details.model}, ${b.details.area ?? ''}`, b.kind === 'repair' ? 'ic_repair' : 'ic_old', `/${b.kind === 'repair' ? 'ask' : 'lead'}/${b.id}`);
}

export const bookOf = (b: Booking) => (b.kind === 'repair' ? 'asks' : 'leads');

export async function writeShopRecord(books: Books, b: Booking, pics?: string[]) {
  const d = b.details;
  const had = await books.get(bookOf(b), b.id);
  const photos = pics ?? (had?.pics as string[] | undefined) ?? [];
  const common = {
    ...had, photos: photos.length, pics: photos, area: d.area ?? '', who: d.first ?? '', km: 0, slot: d.slot ?? '', at: had?.at ?? b.created_at.getTime(),
    msgs: b.msgs.map((m) => ({ me: m.by === 'shop', x: m.x, at: m.at })),
  };
  if (b.kind === 'repair') {
    await books.put('asks', b.id, {
      ...common, brand: d.brand, model: d.model, issues: d.issueNames, tier: tiers[d.tier].name, note: d.note, mode: d.mode === 'Walk in' ? 'Visit shop' : d.mode === 'Doorstep' ? 'Doorstep' : 'Pickup',
      quote: b.offer ?? b.quote, st: b.st === 'done' || b.st === 'back' ? 'yes' : b.st === 'cancelled' ? 'no' : b.st, job: b.job_id, stage: b.stage,
    });
  } else {
    await books.put('leads', b.id, {
      ...common, kind: b.kind, name: `${d.model} · ${d.storage} GB`, img: phoneImg(d.brand), quote: b.quote, said: d.said, lookTwice: d.lookTwice,
      st: b.st === 'done' ? 'bought' : b.st === 'cancelled' || b.st === 'no' ? 'no' : b.st, offer: b.offer ?? 0, ...(d.newName ? { want: d.newName } : {}),
      // swap: the old phone is paid for by the new one, so the shop pays no cash for it.
      ...(b.kind === 'exchange' ? { swap: !!(b.order_id || d.oldTaken) } : {}), ...(b.job_id ? { old: b.job_id } : {}),
    });
  }
}

export async function loadBooking(tx: Tx, id: string): Promise<Booking | undefined> {
  return tx.one<Booking>('select * from bookings where id = $1 for update', [id]);
}
export async function saveBooking(tx: Tx, b: Booking) {
  await tx.q('update bookings set st=$2, stage=$3, offer=$4, why=$5, job_id=$6, msgs=$7, tried=$8, quote=$9, order_id=$10, updated_at=now() where id=$1', [b.id, b.st, b.stage, b.offer, b.why, b.job_id, JSON.stringify(b.msgs), b.tried, b.quote, b.order_id]);
}

/* ---------- what the customer sends ---------- */
const common = { addressId: idText.optional(), slot: need(60), photos: z.array(z.string().max(80)).max(6).or(z.number().int().min(0).max(6)).default([]) };
const answers = {
  brand: need(30), model: need(60), storage: z.number().int().min(8).max(2048), on: z.boolean(), screen: z.number().int().min(0).max(2), body: z.number().int().min(0).max(2),
  age: z.number().int().min(0).max(3), battery: z.number().int().min(0).max(2), faults: z.array(z.enum(Object.keys(faultCuts) as [string, ...string[]])).max(8).default([]),
  kit: z.array(z.enum(Object.keys(kitAdds) as [string, ...string[]])).max(3).default([]), imei: z.string().max(20).optional(), quote: z.number().int().min(0),
};
const bookingBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('repair'), brand: need(30), model: need(60), issues: z.array(z.string().max(30)).min(1).max(8), parts: z.enum(['Original', 'Premium', 'Value']), note: text(600).default(''), mode: z.enum(['Doorstep', 'Pickup and drop', 'Walk in']), quote: z.number().int().min(0), ...common }),
  z.object({ kind: z.literal('sell'), ...answers, ...common, payout: z.enum(['upi', 'bank', 'cash', 'wallet']), payTo: z.union([z.string().max(100), z.object({ account: z.string().max(30), ifsc: z.string().max(20) })]).optional() }),
  z.object({ kind: z.literal('exchange'), ...answers, ...common, new: need(80), bonus: z.number().int().optional(), due: z.number().int().optional(), payment: z.string().max(20).default('cod') }),
  z.object({ kind: z.literal('return'), order: idText, reason: need(120), note: text(600).default(''), slot: need(60), refundTo: z.enum(['wallet', 'source']), items: z.array(z.string().max(80)).max(30).optional(), photos: common.photos }),
  z.object({ kind: z.literal('business'), name: need(100), gstin: text(20).default(''), contact: need(40), units: z.coerce.number().int().min(1).max(100_000) }),
]);
type Body = z.output<typeof bookingBody>;

async function placeFor(tx: Tx, userId: number, addressId: string | undefined) {
  const a = addressId ? await tx.one<{ area: string; pin: string; extra: J }>('select area, pin, extra from addresses where id = $1 and user_id = $2 and not deleted', [addressId, userId]) : undefined;
  const u = await tx.one<{ name: string }>('select name from users where id = $1', [userId]);
  if (!a) throw bad('Add your address first.');
  return { area: [a.area, a.pin].filter(Boolean).join(', '), pin: a.pin, first: String(a.extra.name || u!.name || 'Customer').split(' ')[0] };
}

const photoNames = (p: string[] | number) => (Array.isArray(p) ? p : []);
const yes = (v: boolean) => (v ? 'Yes' : 'No');

async function newBooking(tx: Tx, ctx: Ctx, userId: number, kind: Booking['kind'], details: J, quote: number, secret: string | null): Promise<string> {
  const seq = kind === 'repair' ? 'repair_no' : kind === 'business' ? 'business_no' : 'sell_no';
  const prefix = { repair: 'RP', sell: 'SL', exchange: 'EX', business: 'BZ' }[kind];
  const id = `${prefix}-${(await tx.one<{ n: number }>('select nextval($1::regclass) as n', [seq]))!.n}`;
  const b = (await tx.one<Booking>('insert into bookings (id, user_id, kind, details, quote, secret_enc) values ($1,$2,$3,$4,$5,$6) returning *', [id, userId, kind, JSON.stringify(details), quote, secret]))!;
  if (kind !== 'business') await assign(tx, ctx, b);
  await audit(tx, `user:${userId}`, `booking-${kind}`, id, { quote });
  return id;
}

async function book(tx: Tx, ctx: Ctx, userId: number, b: Body): Promise<J> {
  if (b.kind === 'business') return { id: await newBooking(tx, ctx, userId, 'business', { name: b.name, gstin: b.gstin.toUpperCase(), contact: b.contact, units: b.units, photos: [] }, 0, null) };
  if (b.kind === 'return') return { id: await makeReturn(tx, ctx, userId, b) };
  const open = await tx.one<{ n: number }>("select count(*)::int as n from bookings where user_id = $1 and st in ('new','quote','yes')", [userId]);
  if (open!.n >= 10) throw conflict('Finish or cancel a booking first.');
  const where = await placeFor(tx, userId, b.addressId);

  if (b.kind === 'repair') {
    const list = await content<{ id: string; n: string; p: number }[]>(tx, 'repairs', []);
    const chosen = b.issues.map((i) => list.find((r) => r.id === i));
    if (chosen.some((c) => !c)) throw bad('One of those repairs is not offered. Please choose again.');
    const tier = tiers.findIndex((t) => t.name === b.parts);
    const quote = repairCost(chosen.map((c) => c!.p), tier, b.mode);
    const details = { brand: b.brand, model: b.model, issues: b.issues, issueNames: chosen.map((c) => c!.n), tier, note: hidePhones(b.note), mode: b.mode, slot: b.slot, photos: photoNames(b.photos), ...where };
    return { id: await newBooking(tx, ctx, userId, 'repair', details, quote, null), quote };
  }

  const priceBook: PriceBook = { sellBrands: await content(tx, 'sellBrands', {}), baseValue: await content(tx, 'baseValue', {}) };
  if (priceBook.baseValue[b.brand] === undefined) throw bad('We do not buy that brand yet.');
  if (b.imei) {
    if (!imeiOk(b.imei)) throw bad('That IMEI is not right. Dial *#06# to see it.');
    if (await tx.one('select 1 from stolen_imeis where imei = $1', [b.imei])) {
      await audit(tx, `user:${userId}`, 'stolen-phone-offered', b.imei.slice(-4));
      throw conflict('This phone is reported lost or stolen, so we cannot buy it.');
    }
  }
  const a: Answers = b;
  const value = usedValue(a, priceBook);
  if (value <= 0) throw bad('We cannot make an offer for this phone.');
  const said = {
    'Turns on': yes(b.on), Screen: ['Flawless', 'Light scratches', 'Cracked or lines'][b.screen], Body: ['Like new', 'Small dents', 'Bent or broken'][b.body],
    Age: ['Under 1 year', '1 to 2 years', '2 to 3 years', 'Over 3 years'][b.age], Battery: ['Above 90%', '80 to 90%', 'Below 80%'][b.battery],
    With: b.kit.join(', ') || 'Nothing', ...(b.faults.length ? { 'Not working': b.faults.join(', ') } : {}),
  };
  const details: J = { brand: b.brand, model: b.model, storage: b.storage, answers: a, said, lookTwice: lookTwice(a), imei: b.imei ?? '', slot: b.slot, photos: photoNames(b.photos), ...where };
  let secret: string | null = null;
  if (b.kind === 'sell') {
    details.payout = b.payout;
    if (b.payout === 'upi' && !(typeof b.payTo === 'string' && upiOk(b.payTo))) throw bad('Write your UPI id, like name@bank.');
    if (b.payout === 'bank' && !(typeof b.payTo === 'object' && /^\d{9,18}$/.test(b.payTo.account) && ifscOk(b.payTo.ifsc))) throw bad('Check the account number and IFSC code.');
    if (b.payTo) secret = sealJson(ctx.config.dataKey, b.payTo);
  } else {
    const phone = await newPhone(tx, b.new);
    // One shop takes the old phone and delivers the new one, so the price comes from shops that buy old phones.
    const buyers = new Set((await tx.q<{ id: string }>("select id from shops where exists (select 1 from unnest(does) d where d ilike '%old phone%')")).map((r) => r.id));
    const offers = (phone?.offers ?? []).filter((o) => buyers.has(o.shopId));
    const price = shownPrice(offers);
    if (!phone || !price) throw conflict('That phone cannot be taken in exchange just now. Please choose another.');
    details.new = phone.key;
    details.newName = offers.find((o) => o.full === price)!.name;
    details.bonus = EXCHANGE_BONUS;
    details.newPrice = price;
    details.due = price - value - EXCHANGE_BONUS;
    details.payment = b.payment;
    details.addressId = b.addressId;
  }
  return { id: await newBooking(tx, ctx, userId, b.kind, details, value, secret), quote: value, ...(b.kind === 'exchange' ? { bonus: EXCHANGE_BONUS, due: details.due } : {}) };
}

/* ---------- returns ---------- */
export type Return = { id: string; user_id: number; order_id: string; shipment_id: string; shop_id: string; name: string; img: string; qty: number; amt: number; why: string; note: string; slot: string; refund_to: 'wallet' | 'source'; st: string; reply: string; created_at: Date };

export async function writeReturn(books: Books, r: Return) {
  const had = await books.get('returns', r.id);
  await books.put('returns', r.id, { ...had, order: r.shipment_id, name: r.name, img: r.img, qty: r.qty, amt: r.amt, why: r.why, text: r.note, photos: had?.photos ?? 0, st: r.st, reply: r.reply, at: r.created_at.getTime() });
}

async function makeReturn(tx: Tx, ctx: Ctx, userId: number, b: Extract<Body, { kind: 'return' }>): Promise<string> {
  const { returnDays } = await settings(tx);
  const order = await tx.one<{ st: string; late: boolean; sub: number; bonus: number | null }>(
    "select o.st, o.delivered_at < now() - make_interval(days => $3) as late, o.sub, (select (k.details->>'bonus')::int from bookings k where k.id = o.swap_id) as bonus from orders o where o.id = $1 and o.user_id = $2 for update of o",
    [b.order, userId, returnDays],
  );
  if (!order) throw missing('This order was not found.');
  if (order.st !== 'delivered') throw conflict('You can return items after they are delivered.');
  if (order.late) throw conflict(`Returns are open for ${returnDays} days after delivery.`);
  const ships = await tx.q<{ id: string; shop_id: string; items: ShipLine[] }>("select s.id, s.shop_id, s.items from shipments s where s.order_id = $1 and s.st = 'done' and not exists (select 1 from returns r where r.shipment_id = s.id) order by s.shop_id", [b.order]);
  await lockShops(tx, ships.map((s) => s.shop_id));
  let first = '';
  for (const s of ships) {
    const lines = b.items?.length ? s.items.filter((l) => b.items!.includes(l.pid)) : s.items;
    if (!lines.length) continue;
    const id = `RT-${(await tx.one<{ n: number }>("select nextval('return_no') as n"))!.n}`;
    const name = lines.length === 1 ? lines[0].name : `${lines[0].name} and ${lines.length - 1} more`;
    const r = (await tx.one<Return & { items: unknown }>(
      `insert into returns (id, user_id, order_id, shipment_id, shop_id, name, img, qty, amt, why, note, slot, refund_to) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning *`,
      [id, userId, b.order, s.id, s.shop_id, name, lines[0].img, lines.reduce((x, l) => x + l.qty, 0), order.bonus === null ? lines.reduce((x, l) => x + l.share, 0) : Math.max(0, order.sub - order.bonus), b.reason, hidePhones(b.note), b.slot, b.refundTo],
    ))!;
    // Names of the customer's own photos, so the team can look at them.
    await tx.q('update returns set photos = $2 where id = $1', [r.id, JSON.stringify(photoNames(b.photos))]);
    const books = new Books(tx, ctx, s.shop_id, `user:${userId}`);
    await writeReturn(books, r);
    await books.note('Return asked', `${name}: ${b.reason}`, 'ic_returns', `/return/${id}`);
    first ||= id;
  }
  if (!first) throw conflict('A return for this was already asked.');
  await audit(tx, `user:${userId}`, 'return', first, { order: b.order });
  return first;
}

/* ---------- what the customer sees ---------- */
const STEP: Record<string, number> = { new: 0, yes: 2, quote: 3, done: 4 };

function repairOut(b: Booking) {
  const d = b.details;
  return {
    id: b.id, dev: `${d.brand} ${d.model}`, img: phoneImg(d.brand), issues: d.issues, st: b.st === 'done' ? 7 : b.stage, tech: d.tech ?? 'Assigning a technician', date: dayName(b.created_at.getTime()), mode: d.mode,
    paid: b.st === 'done' ? (b.offer ?? b.quote) : 0, tier: d.tier, off: ['cancelled', 'back', 'no'].includes(b.st), slot: d.slot, quote: b.offer ?? b.quote, waiting: b.st === 'quote', why: b.why,
  };
}
function tradeOut(b: Booking) {
  const d = b.details;
  const differs = b.offer !== null && b.offer !== b.quote;
  // The balance follows the price now on the table, not only the first one.
  const due = b.kind === 'exchange' ? d.newPrice - (b.offer ?? b.quote) - d.bonus : 0;
  return {
    id: b.id, kind: b.kind, dev: `${d.model}, ${d.storage} GB`, img: phoneImg(d.brand), quote: b.quote, date: dayName(b.created_at.getTime()), slot: d.slot, addr: d.area, pay: d.payout ?? d.payment, payTo: '',
    st: b.st === 'done' ? 4 : b.st === 'quote' ? 3 : (STEP[b.st] ?? 0), fin: b.st === 'done' || differs ? (b.offer ?? b.quote) : 0, off: ['cancelled', 'no', 'back'].includes(b.st), nw: d.new ?? '', due, order: b.order_id ?? '',
    check: !!d.lookTwice, offer: b.offer, waiting: b.st === 'quote', why: b.why,
  };
}

export const bookingRoutes: Routes = (app, ctx) => {
  const { db } = ctx;

  app.post('/bookings', async (req) => {
    const me = await customer(ctx, req);
    const b = parse(bookingBody, req.body);
    await limit(db, `booking:${me.userId}`, 20, 3600);
    return once(db, req, me.label, (tx) => book(tx, ctx, me.userId, b));
  });

  app.get('/bookings', async (req) => {
    const me = await customer(ctx, req);
    const list = await db.q<Booking>('select * from bookings where user_id = $1 order by created_at desc limit 100', [me.userId]);
    const returns = await db.q<Return>('select * from returns where user_id = $1 order by created_at desc limit 100', [me.userId]);
    return {
      repairs: list.filter((b) => b.kind === 'repair').map(repairOut),
      trades: list.filter((b) => b.kind === 'sell' || b.kind === 'exchange').map(tradeOut),
      returns: returns.map((r) => ({ id: r.id, order: r.order_id, name: r.name, img: r.img, qty: r.qty, amt: r.amt, why: r.why, st: r.st, reply: r.reply, refundTo: r.refund_to, date: `${dayName(r.created_at.getTime())}, ${clock(r.created_at.getTime())}` })),
    };
  });

  const own = async (tx: Tx, userId: number, id: string) => {
    const peek = await tx.one<{ shop_id: string | null }>('select shop_id from bookings where id = $1 and user_id = $2', [id, userId]);
    if (!peek) throw missing('This booking was not found.');
    if (peek.shop_id) await lockShops(tx, [peek.shop_id]);
    return (await loadBooking(tx, id))!;
  };
  const tellShop = async (tx: Tx, b: Booking, title: string) => {
    if (!b.shop_id) return;
    const books = new Books(tx, ctx, b.shop_id, `user:${b.user_id}`);
    await writeShopRecord(books, b);
    if (title) await books.note(title, `${b.details.brand} ${b.details.model}, ${b.id}`, b.kind === 'repair' ? 'ic_repair' : 'ic_old', `/${b.kind === 'repair' ? 'ask' : 'lead'}/${b.id}`);
  };

  // A changed price needs the customer's yes before any work or payment.
  app.post('/bookings/:id/answer', async (req) => {
    const me = await customer(ctx, req);
    const { ok } = parse(z.object({ ok: z.boolean() }), req.body);
    return once(db, req, me.label, async (tx) => {
      const b = await own(tx, me.userId, (req.params as { id: string }).id);
      if (b.st !== 'quote') throw conflict('There is nothing to answer just now.');
      b.st = ok ? 'yes' : 'cancelled';
      b.stage = ok ? (b.kind === 'repair' ? 4 : 2) : b.stage;
      // An exchange that can no longer be supplied is called off inside, and says so itself.
      const off = ok && b.kind === 'exchange' && !(await placeExchange(tx, ctx, b));
      await saveBooking(tx, b);
      if (!off) await tellShop(tx, b, ok ? 'Customer said yes' : 'Customer said no');
      return { ok: true, ...(b.order_id ? { order: b.order_id } : {}) };
    });
  });

  app.post('/bookings/:id/cancel', async (req) => {
    const me = await customer(ctx, req);
    return once(db, req, me.label, async (tx) => {
      const b = await own(tx, me.userId, (req.params as { id: string }).id);
      if (['done', 'back', 'cancelled', 'no'].includes(b.st) || (b.kind === 'repair' && b.stage >= 5)) throw conflict('This booking can no longer be cancelled.');
      await dropOrder(tx, ctx, b, 'The customer cancelled the exchange.');
      b.st = 'cancelled';
      await saveBooking(tx, b);
      await tellShop(tx, b, 'Booking cancelled');
      return { ok: true };
    });
  });

  // Chat about a booking, an order or a return. Long numbers are blanked so it cannot become a way around the platform.
  app.get('/chat/:book/:id', async (req) => {
    const me = await customer(ctx, req);
    const { book, id } = req.params as { book: string; id: string };
    if (book === 'orders' || book === 'returns') return readChat(db, me.userId, book, id);
    const b = await db.one<Booking>('select * from bookings where id = $1 and user_id = $2', [id, me.userId]);
    if (!b) throw missing();
    return b.msgs.map((m) => ({ me: m.by === 'customer', x: m.x, at: m.at }));
  });
  app.post('/chat/:book/:id', async (req) => {
    const me = await customer(ctx, req);
    const { text: x } = parse(z.object({ text: need(500) }), req.body);
    await limit(db, `chat:${me.userId}`, 60, 600);
    const { book, id } = req.params as { book: string; id: string };
    return once(db, req, me.label, async (tx) => {
      if (book === 'orders' || book === 'returns') {
        await writeChat(tx, ctx, me, book, id, x);
        return { ok: true };
      }
      const b = await own(tx, me.userId, id);
      if (b.msgs.length >= 200) throw conflict('This chat is full.');
      b.msgs.push({ by: 'customer', x: hidePhones(x), at: Date.now() });
      await saveBooking(tx, b);
      await tellShop(tx, b, 'New message');
      return { ok: true };
    });
  });
};
