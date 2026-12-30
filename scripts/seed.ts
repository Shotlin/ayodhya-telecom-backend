// npm run seed            the store's settings and price lists
// npm run seed -- --demo  plus sample products, shops, coupons and auctions
import { makeContext } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { migrate } from '../src/db.ts';
import { seedDatabase } from '../src/seed.ts';

const ctx = makeContext(loadConfig());
await migrate(ctx.db);
const demo = process.argv.includes('--demo');
await seedDatabase(ctx, demo);
console.log(demo ? 'Sample data is in. Sample shop owners sign in with 9000000001 to 9000000005.' : 'Store settings and price lists are in.');
await ctx.db.close();
