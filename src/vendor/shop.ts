// Joining, papers, bank details and closing.
import { z } from 'zod';
import type { Routes } from '../context.ts';
import { audit, bad, conflict, need, text } from '../lib/http.ts';
import { sealJson } from '../lib/secure.ts';
import { gstinOk, ifscOk, type J } from '../lib/util.ts';
import { actions } from './act.ts';

const bank = z.object({
  name: need(80),
  ac: z.string().regex(/^\d{9,18}$/, 'Check the account number.'),
  ifsc: z.string().transform((s) => s.trim().toUpperCase()).refine(ifscOk, 'Check the IFSC code.'),
});
const pic = z.string().regex(/^[A-Za-z0-9._-]{0,80}$/).default('');
const PAPERS = ['Shop photo', 'Owner ID proof', 'PAN card', 'Bank proof', 'GST certificate'];
const paper = z.enum(PAPERS as [string, ...string[]]);

export const shopRoutes: Routes = (app, ctx) => {
  const action = actions(app, ctx);
  const key = ctx.config.dataKey;

  action('apply', { owner: true, anyState: true }, z.object({
    name: need(80), owner: need(80), addr: need(200), pin: z.string().regex(/^\d{6}$/, 'Write the 6-digit PIN code.'), does: z.array(need(60)).min(1).max(10),
    gst: text(20).default(''), bank: bank.optional(), docs: z.array(z.object({ k: paper, pic, st: z.string().max(10).default('') })).max(10).default([]),
  }), async ({ books, who, body, tx, req }) => {
    if (who.st === 'approved') throw conflict('Your shop is already approved.');
    const gst = body.gst.toUpperCase();
    if (gst && !gstinOk(gst)) throw bad('Check the GST number.');
    const area = body.addr.split(',').map((s) => s.trim()).filter(Boolean).at(-1) ?? '';
    await tx.q(
      `update shops set st = 'review', why = '', name = $2, owner_name = $3, addr = $4, pin = $5, gst = $6, does = $7, area = $8, state_code = $9, bank_enc = coalesce($10, bank_enc) where id = $1`,
      [who.shopId, body.name, body.owner, body.addr, body.pin, gst, body.does, area.slice(0, 40), gst ? gst.slice(0, 2) : '09', body.bank ? sealJson(key, body.bank) : null],
    );
    for (const d of body.docs) {
      await tx.q(
        `insert into shop_docs (shop_id, k, pic, st) values ($1,$2,$3,$4) on conflict (shop_id, k) do update set pic = excluded.pic, st = excluded.st, why = '', updated_at = now()`,
        [who.shopId, d.k, d.pic, d.pic ? 'look' : ''],
      );
    }
    const had = await books.get('shop', 'shop');
    await books.put('shop', 'shop', { ...had, name: body.name, owner: body.owner, addr: body.addr, pin: body.pin, does: body.does, gst, open: had?.open ?? true, auto: had?.auto ?? false });
    await audit(tx, who.label, 'shop-applied', who.shopId, {}, who.shopId, req.ip);
  }, { quiet: true });

  action('papers', { owner: true, anyState: true }, z.object({ k: paper, pic: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/) }), async ({ books, who, body, tx }) => {
    await tx.q(`insert into shop_docs (shop_id, k, pic, st) values ($1,$2,$3,'look') on conflict (shop_id, k) do update set pic = excluded.pic, st = 'look', why = '', updated_at = now()`, [who.shopId, body.k, body.pic]);
    await tx.q("update shops set st = 'review', why = '' where id = $1 and st = 'fix'", [who.shopId]);
    if (await books.get('shop', 'shop')) await books.touch('shop', 'shop');
    await audit(tx, who.label, 'paper-sent', body.k, {}, who.shopId);
  }, { quiet: true });

  action('bank', { owner: true, anyState: true }, bank, async ({ books, who, body, tx, req }) => {
    await tx.q('update shops set bank_enc = $2 where id = $1', [who.shopId, sealJson(key, body)]);
    if (await books.get('shop', 'shop')) await books.touch('shop', 'shop');
    // Money goes here, so a change is always on record. The numbers themselves are not.
    await audit(tx, who.label, 'bank-changed', who.shopId, { last4: body.ac.slice(-4) }, who.shopId, req.ip);
    await books.note('Bank account changed', `Payouts will go to the account ending ${body.ac.slice(-4)}. If this was not you, contact Ayodhya Telecom now.`, 'ic_money', '/settings');
  }, { quiet: true });

  action('close', { owner: true, anyState: true }, z.object({}).loose(), async ({ books, who, tx }) => {
    await tx.q('update shops set close_asked_at = coalesce(close_asked_at, now()), open = false where id = $1', [who.shopId]);
    const rec = await books.get('shop', 'shop');
    if (rec) await books.put('shop', 'shop', { ...(rec as J), open: false, closing: Date.now() });
    await audit(tx, who.label, 'close-asked', who.shopId, {}, who.shopId);
  }, { quiet: true });
};
