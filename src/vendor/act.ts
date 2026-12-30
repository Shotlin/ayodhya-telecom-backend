// The shape every POST /vendor/<path> shares: who may, a checked body, once only, the shop locked,
// and a reply that carries what changed so the phone updates at once.
import type { FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { seller, type Seller, type ShopNeed } from '../auth.ts';
import type { Ctx, Routes } from '../context.ts';
import type { Tx } from '../db.ts';
import { limit, once, parse } from '../lib/http.ts';
import { Books, lockShops } from '../books/store.ts';

/** Anything put in `reply` is sent back beside the changes, such as the number of a new bill. */
type Work<T> = { books: Books; who: Seller; body: T; id: string; tx: Tx; req: FastifyRequest; reply: Record<string, unknown> };

export function actions(app: Parameters<Routes>[0], ctx: Ctx) {
  return function action<S extends z.ZodType>(path: string, need: ShopNeed, schema: S, run: (w: Work<z.output<S>>) => Promise<unknown>, opts: { quiet?: boolean; before?: (w: { who: Seller; body: z.output<S>; id: string }) => Promise<void> } = {}) {
    app.post(`/vendor/${path}`, async (req) => {
      const who = await seller(ctx, req, need);
      const body = parse(schema, req.body);
      const id = (req.params as { id?: string }).id ?? '';
      await limit(ctx.db, `act:${who.shopId}`, 600, 600);
      await opts.before?.({ who, body, id });
      return once(ctx.db, req, `shop:${who.shopId}`, async (tx) => {
        await lockShops(tx, [who.shopId]);
        const books = new Books(tx, ctx, who.shopId, who.label);
        const reply: Record<string, unknown> = {};
        await run({ books, who, body, id, tx, req, reply });
        // Replies that would carry bank or other private details are left to the next sync.
        if (opts.quiet) return reply;
        return { ...reply, ...(await books.changes({ owner: who.kind === 'vendor', staffId: who.staffId, can: (p) => who.can(p) })) };
      });
    });
  };
}
