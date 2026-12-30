import { buildApp, makeContext } from './app.ts';
import { loadConfig } from './config.ts';
import { migrate } from './db.ts';
import { startJobs } from './jobs.ts';
import { razorpay } from './pay/razorpay.ts';
import { bootstrap } from './market/catalog.ts';

const config = loadConfig();
const ctx = makeContext(config);
const done = await migrate(ctx.db);
if (done.length) console.log(`database updated: ${done.join(', ')}`);

if (config.env === 'staging') console.log('STAGING MODE: for testing on this computer. Codes are printed here and payments use test keys. Not for real customers.');
if (config.production && config.keys.RAZORPAY_KEY_ID && !(await razorpay(ctx, true))) console.log('Online payment is off: production needs live Razorpay keys.');
const app = await buildApp(ctx, true);
process.on('unhandledRejection', (e) => app.log.error({ error: (e as Error)?.stack ?? String(e) }, 'unhandled'));
const stopJobs = startJobs(ctx, (s) => app.log.error(s));
await app.listen({ host: config.host, port: config.port });
if (!(await bootstrap(ctx.db)).store) console.log('No catalogue yet: run "npm run seed" (add -- --demo for sample shops).');

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    stopJobs();
    await app.close();
    await ctx.ocr.close?.();
    await ctx.db.close();
    process.exit(0);
  });
}
