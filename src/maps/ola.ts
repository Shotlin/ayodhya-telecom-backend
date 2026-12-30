// Ola Maps, asked only from here: the key never reaches an app. Docs: maps.olakrutrim.com/apidocs.
// Their terms require "Ola Maps" credit on any screen that shows this data, and set per-minute limits.
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../context.ts';
import { connector } from '../connectors.ts';
import { reach } from '../lib/out.ts';
import { Fail } from '../lib/http.ts';
import { makeCache } from '../lib/memory.ts';
import { istDay, type J } from '../lib/util.ts';

const BASE = 'https://api.olamaps.io';
export const TILE_BASE = `${BASE}/tiles/vector/v1`;

export type Upstream = { type: string; body: Buffer };

const caches = new WeakMap<Ctx, ReturnType<typeof makeCache<Upstream>>>();
const cacheOf = (ctx: Ctx) => caches.get(ctx) ?? caches.set(ctx, makeCache<Upstream>(32 * 1024 * 1024)).get(ctx)!;

const unavailable = () => new Fail(503, 'Maps are not available just now.');

async function count(ctx: Ctx, api: string, limit: number) {
  const r = await ctx.db.one<{ n: number }>(
    'insert into api_usage (day, api, n) values ($1,$2,1) on conflict (day, api) do update set n = api_usage.n + 1 returning n',
    [istDay(), api],
  );
  if (r!.n > limit) throw new Fail(429, 'Maps have reached the limit for today.');
}

/**
 * One call to Ola. `api` names what is billed (null for tiles, which are part of a map already counted);
 * answers are kept for `keep` seconds so the same question is not paid for twice.
 */
export async function ola(ctx: Ctx, path: string, o: { api: string | null; keep: number; method?: 'GET' | 'POST'; keyOverride?: string }): Promise<Upstream> {
  const c = await connector(ctx, 'olamaps');
  if (!o.keyOverride && !c.on) throw unavailable();
  const id = `${o.method ?? 'GET'} ${path}`;
  const cache = cacheOf(ctx);
  const had = !o.keyOverride && o.keep > 0 ? cache.get(id) : undefined;
  if (had) return had;
  if (o.api && !o.keyOverride) await count(ctx, o.api, c.settings.dailyLimit);
  const url = `${BASE}${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(o.keyOverride ?? c.values.apiKey)}`;
  let r: Response;
  let body: Buffer;
  try {
    // Ola's POSTs here only ask questions, so they may be asked again like a read.
    [r, body] = await reach(ctx, `Ola ${o.api ?? 'tile'}`, url, { method: o.method ?? 'GET', headers: { 'x-request-id': randomBytes(8).toString('hex') }, redirect: 'error' },
      async (res) => [res, Buffer.from(await res.arrayBuffer())] as const, true);
  } catch {
    // The address holds the key, so reach() writes down only the kind of failure.
    throw unavailable();
  }
  if (r.status === 404 && !o.api) throw new Fail(404, 'This was not found.');
  if (r.status === 429) throw new Fail(429, 'Maps are busy. Please try again in a minute.');
  if (!r.ok) {
    ctx.log(`[maps] ${o.api ?? 'tile'} refused with ${r.status}${r.status === 401 || r.status === 403 ? ': check the Ola Maps key' : ''}`);
    throw unavailable();
  }
  if (body.length > 3 * 1024 * 1024) throw unavailable();
  const out = { type: r.headers.get('content-type') ?? 'application/octet-stream', body };
  if (o.keep > 0 && !o.keyOverride) cache.set(id, out, body.length + id.length, o.keep);
  return out;
}

export async function olaJson(ctx: Ctx, path: string, o: Parameters<typeof ola>[2]): Promise<J> {
  const r = await ola(ctx, path, o);
  try {
    return JSON.parse(r.body.toString('utf8')) as J;
  } catch {
    throw unavailable();
  }
}
