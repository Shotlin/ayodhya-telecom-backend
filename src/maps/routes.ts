// What the apps may ask about places and roads, and the map picture they draw.
//
// A map widget cannot send a sign-in header with each tile, so a signed-in app first asks for a
// session: addresses that carry a short-lived token and point back at this server.
import { z } from 'zod';
import { timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { anyone } from '../auth.ts';
import type { Routes } from '../context.ts';
import { bad, Fail, parse } from '../lib/http.ts';
import { makeLimiter } from '../lib/memory.ts';
import { hmac } from '../lib/secure.ts';
import type { J } from '../lib/util.ts';
import { ola, olaJson, TILE_BASE } from './ola.ts';

const SESSION_HOURS = 12;
const CENTRE = '26.7922,82.1998'; // Ayodhya: searches lean towards the town
const STYLE = 'default-light-standard';
const DAY = 86_400;

const point = z.string().max(60).transform((s, zc) => {
  const [lat, lng] = s.split(',').map((x) => (x.trim() === '' ? NaN : Number(x)));
  if (s.split(',').length !== 2 || !(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) {
    zc.addIssue({ code: 'custom', message: 'Send the place as "latitude,longitude".' });
    return z.NEVER;
  }
  // Five decimals is about a metre: close enough, and repeats are answered from memory.
  return `${lat.toFixed(5)},${lng.toFixed(5)}`;
});

const place = (p: J) => ({
  id: String(p.place_id ?? ''), title: String(p.structured_formatting?.main_text ?? p.name ?? p.description ?? ''), subtitle: String(p.structured_formatting?.secondary_text ?? ''),
  address: String(p.description ?? p.formatted_address ?? ''), lat: Number(p.geometry?.location?.lat), lng: Number(p.geometry?.location?.lng),
  ...(Number.isFinite(p.distance_meters) ? { metres: p.distance_meters } : {}),
});

/** Splits an address into the boxes of the delivery form. */
export function addressParts(r: J) {
  const get = (t: string) => String((r.address_components as J[] | undefined)?.find((c) => (c.types as string[]).includes(t))?.long_name ?? '');
  const area = get('sublocality') || get('neighborhood') || get('locality');
  const full = String(r.formatted_address ?? '');
  const pin = /^\d{6}$/.test(get('postal_code')) ? get('postal_code') : (/\b(\d{6})\b/.exec(full)?.[1] ?? '');
  // The first parts of the address, up to the area, make the street line.
  const parts = full.split(',').map((s) => s.trim());
  const at = parts.findIndex((s) => s === area);
  const line = parts.slice(0, at > 0 ? at : 2).join(', ');
  return { address: full, line, area, city: get('locality'), state: get('administrative_area_level_1'), pin };
}

export const mapRoutes: Routes = (app, ctx) => {
  const perPerson = makeLimiter();
  const perAddress = makeLimiter();
  const signedIn = async (req: FastifyRequest) => {
    const who = await anyone(ctx, req);
    if (!perPerson(who.label, 90)) throw new Fail(429, 'Too many map searches. Please wait a little.');
    return who;
  };

  const tokenFor = (exp: number) => `${exp}.${hmac(ctx.config.otpSecret, `maps|${exp}`).toString('base64url').slice(0, 32)}`;
  const tokenOk = (t: string) => {
    const exp = Number(t.split('.')[0]);
    if (!Number.isInteger(exp) || exp * 1000 < Date.now()) return false;
    const want = Buffer.from(tokenFor(exp));
    const got = Buffer.from(t);
    return want.length === got.length && timingSafeEqual(want, got);
  };

  /** Where apps reach this server, for the addresses written into the map style. */
  const base = (req: FastifyRequest) => {
    if (ctx.config.publicUrl) return ctx.config.publicUrl;
    const host = String(req.headers.host ?? '');
    if (!/^[A-Za-z0-9.\-:[\]]{1,120}$/.test(host)) throw bad('That address is not right.');
    return `${req.protocol}://${host}`;
  };

  app.get('/maps/search', async (req) => {
    await signedIn(req);
    const q = parse(z.object({ q: z.string().trim().min(3, 'Type at least three letters.').max(120), near: point.optional() }), req.query);
    const out = await olaJson(ctx, `/places/v1/autocomplete?input=${encodeURIComponent(q.q.toLowerCase())}&location=${encodeURIComponent(q.near ?? CENTRE)}`, { api: 'search', keep: 600 });
    return { items: ((out.predictions ?? []) as J[]).map(place).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)), attribution: 'Ola Maps' };
  });

  app.get('/maps/reverse', async (req) => {
    await signedIn(req);
    const q = parse(z.object({ at: point }), req.query);
    const out = await olaJson(ctx, `/places/v1/reverse-geocode?latlng=${q.at}`, { api: 'reverse', keep: DAY });
    const first = (out.results as J[] | undefined)?.[0];
    if (!first) throw new Fail(404, 'No address was found here.');
    const [lat, lng] = q.at.split(',').map(Number);
    return { ...addressParts(first), lat, lng, attribution: 'Ola Maps' };
  });

  app.get('/maps/route', async (req) => {
    await signedIn(req);
    const q = parse(z.object({ from: point, to: point }), req.query);
    const out = await olaJson(ctx, `/routing/v1/directions/basic?origin=${q.from}&destination=${q.to}&steps=false&overview=full`, { api: 'route', keep: 600, method: 'POST' });
    const route = (out.routes as J[] | undefined)?.[0];
    if (!route) throw new Fail(404, 'No road route was found.');
    const sum = (k: string) => (route.legs as J[]).reduce((a, l) => a + (Number(l[k]) || 0), 0);
    return { metres: sum('distance'), seconds: sum('duration'), line: String(route.overview_polyline ?? ''), attribution: 'Ola Maps' };
  });

  app.get('/maps/session', async (req) => {
    await signedIn(req);
    // Rounded to the hour, so one person's map is not a new address on every call.
    const exp = (Math.floor(Date.now() / 3_600_000) + SESSION_HOURS) * 3600;
    const root = `${base(req)}/v1/maps/t/${tokenFor(exp)}`;
    return {
      style: `${root}/styles/${STYLE}/style.json`,
      image: `${root}/image`,
      expiresAt: exp * 1000,
      centre: { lat: Number(CENTRE.split(',')[0]), lng: Number(CENTRE.split(',')[1]) },
      attribution: { text: 'Ola Maps', link: 'https://www.openstreetmap.org/copyright' },
    };
  });

  const guard = (req: FastifyRequest) => {
    if (!tokenOk((req.params as { token: string }).token)) throw new Fail(401, 'This map link has expired. Ask for a new one.');
    if (!perAddress(req.ip, 1500)) throw new Fail(429, 'Too many map requests. Please wait a little.');
  };
  const send = (reply: FastifyReply, type: string, body: Buffer | string) => reply.header('cache-control', 'private, max-age=3600').header('cross-origin-resource-policy', 'cross-origin').type(type).send(body);

  // A plain picture of the map, for places where a moving one is not needed.
  app.get('/maps/t/:token/image', async (req, reply) => {
    guard(req);
    const q = parse(z.object({ at: point, zoom: z.coerce.number().int().min(5).max(19).default(15), w: z.coerce.number().int().min(64).max(1024).default(640), h: z.coerce.number().int().min(64).max(1024).default(360) }), req.query);
    const [lat, lng] = q.at.split(',');
    const out = await ola(ctx, `/tiles/v1/styles/${STYLE}/static/${lng},${lat},${q.zoom}/${q.w}x${q.h}.png`, { api: 'image', keep: 3600 });
    return send(reply, out.type, out.body);
  });

  // Style, tile lists, tiles, icons and letters for a moving map. Only these shapes are passed on.
  const ALLOWED = [
    { re: /^styles\/default-(light|dark)-standard\/style\.json$/, api: 'map', keep: 3600, links: true },
    { re: /^styles\/default-(light|dark)-standard\/sprite(@2x)?(\.json|\.png)?$/, api: null, keep: DAY, links: false },
    { re: /^data\/[a-z0-9_-]{1,40}\.json$/, api: null, keep: 3600, links: true },
    { re: /^data\/[a-z0-9_-]{1,40}\/\d{1,2}\/\d{1,7}\/\d{1,7}\.pbf$/, api: null, keep: 3600, links: false },
    { re: /^fonts\/[A-Za-z0-9 ,_-]{1,200}\/\d{1,6}-\d{1,6}\.pbf$/, api: null, keep: DAY, links: false },
  ];
  app.get('/maps/t/:token/*', async (req, reply) => {
    guard(req);
    const rest = (req.params as Record<string, string>)['*'];
    const rule = ALLOWED.find((r) => r.re.test(rest));
    if (!rule) throw new Fail(404, 'This was not found.');
    const out = await ola(ctx, `/tiles/vector/v1/${rest.split('/').map(encodeURIComponent).join('/').replaceAll('%40', '@').replaceAll('%2C', ',')}`, { api: rule.api, keep: rule.keep });
    if (!rule.links) return send(reply, out.type, out.body);
    // Links inside the style and tile lists point at Ola: they are turned back to this server.
    const mine = `${base(req)}/v1/maps/t/${(req.params as { token: string }).token}`;
    const text = out.body.toString('utf8').replaceAll(TILE_BASE, mine).replace(/([?&])api_key=[^"&]*/g, '$1');
    return send(reply, 'application/json; charset=utf-8', text);
  });
};
