// Calls to outside services: one second try where that cannot do anything twice, and the reason of a
// failure kept for the log. The address is never part of the reason, because it can carry a key.
import type { Ctx } from '../context.ts';

/** The connection was never made, so nothing reached the other side. */
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

export const reason = (e: unknown) => {
  const x = e as { name?: string; code?: string; cause?: { code?: string; name?: string } };
  return x.cause?.code ?? x.code ?? x.cause?.name ?? x.name ?? 'unknown';
};

/**
 * A read (a GET, or a call marked `repeatable`) is asked again after any network failure. A write is sent again only when it certainly never
 * arrived: otherwise an order or a refund could be made twice.
 */
export async function reach<T>(ctx: Ctx, what: string, url: string, init: RequestInit, read: (r: Response) => Promise<T>, repeatable = false, ms = 8000): Promise<T> {
  const safe = repeatable || (init.method ?? 'GET') === 'GET';
  for (let attempt = 1; ; attempt++) {
    const started = Date.now();
    try {
      return await read(await ctx.http(url, { ...init, signal: AbortSignal.timeout(ms) }));
    } catch (e) {
      const why = reason(e);
      const again = attempt === 1 && (safe || NEVER_SENT.has(why));
      ctx.log(`[outside] ${what} failed (${why}) after ${Date.now() - started} ms${again ? ', trying once more' : ''}`);
      if (!again) throw e;
    }
  }
}
