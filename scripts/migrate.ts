import { loadConfig } from '../src/config.ts';
import { makeDb, migrate } from '../src/db.ts';

const db = makeDb(loadConfig().databaseUrl, 2);
const done = await migrate(db);
console.log(done.length ? `Applied: ${done.join(', ')}` : 'Already up to date.');
await db.close();
