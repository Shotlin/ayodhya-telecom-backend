// Puts the server together. Tests build the same app with stand-ins.
import Fastify, { LogController, type FastifyError } from 'fastify';
import type { Config } from './config.ts';
import type { Ctx, Routes } from './context.ts';
import { makeDb, migrationNames, type Db } from './db.ts';
import { connector } from './connectors.ts';
import { razorpay } from './pay/razorpay.ts';
import { diskStore, makePush, makeSms } from './providers.ts';
import { makeLimiter } from './lib/memory.ts';
import { paymentRoutes } from './pay/routes.ts';
import { mapRoutes } from './maps/routes.ts';
import { connectorRoutes } from './admin/connectors.ts';
import { staffRoutes } from './admin/staff.ts';
import { shopRoutes as adminShopRoutes } from './admin/shops.ts';
import { workRoutes as adminWorkRoutes } from './admin/work.ts';
import { catalogueRoutes } from './admin/catalogue.ts';
import { customerRoutes } from './admin/customers.ts';
import { moneyRoutes } from './admin/money.ts';
import { insightRoutes } from './admin/insight.ts';
import { makeOcr } from './ocr/engine.ts';
import { Fail } from './lib/http.ts';
import { authRoutes } from './auth.ts';
import { fileRoutes } from './files.ts';
import { catalogRoutes } from './market/catalog.ts';
import { orderRoutes } from './market/orders.ts';
import { accountRoutes } from './market/account.ts';
import { bookingRoutes } from './market/bookings.ts';
import { auctionRoutes } from './market/auctions.ts';
import { syncRoutes } from './books/sync.ts';
import { shopRoutes } from './vendor/shop.ts';
import { workRoutes } from './vendor/work.ts';
import { listingRoutes } from './vendor/listings.ts';
import { erpActions } from './erp/actions.ts';
import { reportRoutes } from './erp/reports.ts';
import { adminRoutes } from './admin/routes.ts';
import { ocrRoutes } from './ocr/routes.ts';

const routes: Routes[] = [authRoutes, catalogRoutes, orderRoutes, accountRoutes, bookingRoutes, auctionRoutes, fileRoutes, syncRoutes, shopRoutes, workRoutes, listingRoutes, erpActions, reportRoutes, adminRoutes, ocrRoutes, paymentRoutes, mapRoutes, connectorRoutes, staffRoutes, adminShopRoutes, adminWorkRoutes, catalogueRoutes, customerRoutes, moneyRoutes, insightRoutes];

export function makeContext(config: Config, db: Db = makeDb(config.databaseUrl), log: (s: string) => void = console.log): Ctx {
  const ctx: Ctx = { config, db, http: (...a) => fetch(...a), log, sms: makeSms(config, log, () => ctx), push: makePush(log), files: diskStore(config.dataDir), ocr: makeOcr(config, log) };
  return ctx;
}

export async function buildApp(ctx: Ctx, logger = false) {
  const app = Fastify({
    logger: logger ? { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] } : false,
    bodyLimit: 512 * 1024,
    requestTimeout: 30_000,
    // One proxy in front is trusted for the caller's address; a longer chain could be forged.
    trustProxy: ctx.config.trustProxy ? (_address: string, hop: number) => hop === 0 : false,
    routerOptions: { maxParamLength: 120, ignoreTrailingSlash: true },
    // The vendor app's address may end in /v1; both forms reach the same routes.
    rewriteUrl: (req) => req.url!.replace(/^\/v1(?=\/)/, ''),
    // Addresses can carry phone numbers or IMEIs, so requests are not logged.
    logController: new LogController({ disableRequestLogging: true }),
  });

  // Every route there is, so a test can knock on all of them.
  const routeList: { method: string; url: string }[] = [];
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') routeList.push({ method, url: r.url });
  });
  app.decorate('routeList', routeList);

  app.addContentTypeParser(['image/jpeg', 'image/png'], { parseAs: 'buffer', bodyLimit: 6 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  // A POST with nothing to say, sent as JSON with an empty body, is an empty object.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    // The exact bytes are kept for signature checks (payment webhooks).
    if (req.url.startsWith('/webhooks/')) (req as { rawBody?: Buffer }).rawBody = body as Buffer;
    if (!body.length) return done(null, {});
    try {
      done(null, JSON.parse(body.toString('utf8')));
    } catch {
      done(new Fail(400, 'That could not be read.'), undefined);
    }
  });

  const perAddress = makeLimiter();
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer').header('cache-control', 'no-store')
      .header('x-frame-options', 'DENY').header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    if (ctx.config.production) reply.header('strict-transport-security', 'max-age=31536000');
    const origin = req.headers.origin;
    // In development and staging any page on this machine may call; in production only the listed addresses.
    const allowed = origin && (ctx.config.origins.includes(origin) || (!ctx.config.production && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)));
    if (allowed) {
      reply.header('access-control-allow-origin', origin).header('vary', 'origin').header('access-control-expose-headers', 'etag, content-disposition');
      if (req.method === 'OPTIONS') {
        return reply.header('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE').header('access-control-allow-headers', 'authorization, content-type, idempotency-key, if-none-match').header('access-control-max-age', '600').code(204).send();
      }
    }
    // A ceiling on everything from one address. Map tiles and the gateway have their own.
    if (!/^\/(health|ready|maps\/t|webhooks)\b/.test(req.url) && !perAddress(req.ip, ctx.config.ratePerMinute)) {
      return reply.code(429).header('retry-after', '30').send({ message: 'Too many tries. Please wait a little.' });
    }
  });
  // One line for each call. The route's pattern, not the address, so no phone number or IMEI is written down.
  if (logger) {
    app.addHook('onResponse', async (req, reply) => {
      const route = req.routeOptions.url ?? '-';
      if (route.startsWith('/maps/t') && reply.statusCode < 400) return;
      if (route === '/health' && reply.statusCode < 400) return;
      req.log.info({ method: req.method, route, status: reply.statusCode, ms: Math.round(reply.elapsedTime) }, 'call');
    });
  }
  app.options('/*', async (_req, reply) => reply.code(204).send());

  app.setErrorHandler((err: FastifyError | Fail, req, reply) => {
    if (err instanceof Fail) return reply.code(err.status).send({ message: err.message, ...err.extra });
    const status = err.statusCode ?? 500;
    if (status === 413) return reply.code(413).send({ message: 'That is too large to send.' });
    if (status === 415) return reply.code(415).send({ message: 'That kind of file is not accepted.' });
    if (status >= 400 && status < 500) return reply.code(status).send({ message: 'Please check what you sent.' });
    // The database refusing a value (a number too large, a stray zero byte) is the caller's mistake.
    const code = (err as { code?: string }).code ?? '';
    if (/^22/.test(code)) return reply.code(400).send({ message: 'Please check what you sent.' });
    if (code === '23505' || code === '40001' || code === '40P01') return reply.code(409).send({ message: 'Something changed at the same moment. Please try again.' });
    // The words of an unexpected error stay on the server, without the values that were in the query.
    req.log.error({ error: { message: err.message, code, stack: err.stack }, route: req.routeOptions.url }, 'request failed');
    if (!logger && ctx.config.env === 'test') console.error(err);
    return reply.code(500).send({ message: 'Something went wrong. Please try again.' });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ message: 'This was not found.' }));

  // "env" says plainly when this is not the live server.
  app.get('/health', async (_req, reply) => {
    try {
      await ctx.db.q('select 1');
      return { ok: true, env: ctx.config.env };
    } catch {
      return reply.code(503).send({ ok: false, env: ctx.config.env });
    }
  });
  // Anyone may ask, so the disk is tried at most once in ten seconds, one try at a time.
  let disk: { at: number; ok: Promise<boolean> } = { at: 0, ok: Promise.resolve(false) };
  const filesWork = () => {
    if (Date.now() - disk.at > 10_000) {
      disk = {
        at: Date.now(),
        ok: ctx.files.put('health/ready', Buffer.from('ok')).then(async () => (await ctx.files.get('health/ready'))?.toString() === 'ok').catch(() => false),
      };
    }
    return disk.ok;
  };
  app.get('/ready', async (_req, reply) => {
    const checks = { db: false, migrations: false, files: false };
    try {
      const done = new Set((await ctx.db.q<{ name: string }>('select name from migrations')).map((r) => r.name));
      checks.db = true;
      checks.migrations = (await migrationNames()).every((n) => done.has(n));
    } catch {}
    checks.files = await filesWork();
    const ok = Object.values(checks).every(Boolean);
    return reply.code(ok ? 200 : 503).send({ ok, env: ctx.config.env, ...checks });
  });
  // What the apps may offer just now.
  app.get('/config', async () => {
    const pay = await razorpay(ctx, true);
    return { env: ctx.config.env, onlinePayments: !!pay, paymentTestMode: !!pay?.testMode, maps: (await connector(ctx, 'olamaps')).on };
  });
  for (const register of routes) register(app, ctx);
  return app;
}
