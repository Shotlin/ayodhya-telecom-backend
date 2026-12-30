// POST /ocr/scan (a photo) and POST /ocr/parse (words the phone already read, e.g. with ML Kit).
// Neither the photo nor the words are kept or logged.
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { anyone } from '../auth.ts';
import type { Ctx, Routes } from '../context.ts';
import { isJpeg, isPng } from '../files.ts';
import { bad, denied, limit, parse } from '../lib/http.ts';
import { parseId, parseInvoice, parseLabel } from './parse.ts';

const type = z.enum(['invoice', 'label', 'id']);
const parsers = { invoice: parseInvoice, label: parseLabel, id: parseId };

async function partner(ctx: Ctx, req: FastifyRequest) {
  const who = await anyone(ctx, req);
  if (who.kind === 'customer') throw denied('This is only for shop partners.');
  await limit(ctx.db, `ocr:${who.label}`, 120, 3600);
}

export const ocrRoutes: Routes = (app, ctx) => {
  app.post('/ocr/parse', async (req) => {
    await partner(ctx, req);
    const b = parse(z.object({ type, text: z.string().max(20_000) }), req.body);
    return { type: b.type, fields: parsers[b.type](b.text) };
  });

  app.post('/ocr/scan', { bodyLimit: 6 * 1024 * 1024 }, async (req) => {
    await partner(ctx, req);
    const q = parse(z.object({ type }), req.query);
    const image = req.body as Buffer;
    if (!Buffer.isBuffer(image) || !(isJpeg(image) || isPng(image))) throw bad('Send a JPEG or PNG photo.');
    const { text, confidence } = await ctx.ocr.read(image);
    // The words of an ID paper are not sent back: only the few facts needed.
    return { type: q.type, confidence, fields: parsers[q.type](text), ...(q.type === 'id' ? {} : { text }) };
  });
};
