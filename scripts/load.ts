// A load test against the TEST database, which it wipes: npm run load [seconds] [people]
// The server runs in this process on a free port and is driven over real HTTP.
import { start } from '../test/help.ts';

const seconds = Number(process.argv[2]) || 30;
const people = Number(process.argv[3]) || 100;
const s = await start();
await s.db.q('update stock_items set qty = 100000');
const customers: Awaited<ReturnType<typeof s.newCustomer>>[] = [];
for (let i = 0; i < 20; i++) customers.push(await s.newCustomer());
const vendor = await s.shop(1);
const boss = await s.admin();
const boot = await s.ok('GET', '/bootstrap');
const products: { id: string; offers: { price: number }[] }[] = boot.products.filter((p: any) => p.offers.length && !p.auction);
const base = await s.app.listen({ port: 0, host: '127.0.0.1' });

type Call = { name: string; weight: number; run: () => Promise<Response> };
const get = (path: string, token?: string) => fetch(`${base}/v1${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
const any = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const mix: Call[] = [
  { name: 'bootstrap', weight: 20, run: () => get('/bootstrap') },
  { name: 'search', weight: 20, run: () => get(`/products?q=${any(['phone', 'cable', 'charger', 'case', 'samsung'])}`) },
  { name: 'reviews', weight: 10, run: () => get(`/products/${any(products).id}/reviews`) },
  { name: 'my orders', weight: 10, run: () => get('/orders', any(customers).token) },
  { name: 'wallet', weight: 5, run: () => get('/wallet', any(customers).token) },
  { name: 'bag save', weight: 8, run: () => fetch(`${base}/v1/bag`, { method: 'PUT', headers: { authorization: `Bearer ${any(customers).token}`, 'content-type': 'application/json' }, body: JSON.stringify({ items: { [any(products).id]: 1 } }) }) },
  { name: 'place order', weight: 4, run: () => {
    const c = any(customers);
    const p = any(products);
    return fetch(`${base}/v1/orders`, { method: 'POST', headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ items: { [p.id]: 1 }, addressId: c.addressId, payment: 'cod', expectedTotal: Math.min(...p.offers.map((o) => o.price)) }) });
  } },
  { name: 'vendor sync', weight: 15, run: () => fetch(`${base}/v1/vendor/sync`, { method: 'POST', headers: { authorization: `Bearer ${vendor}`, 'content-type': 'application/json' }, body: JSON.stringify({ ops: [], since: '999999999' }) }) },
  { name: 'admin home', weight: 3, run: () => get('/admin/stats', boss) },
  { name: 'admin orders', weight: 3, run: () => get('/admin/customer-orders', boss) },
  { name: 'health', weight: 2, run: () => get('/ready') },
];
const total = mix.reduce((a, c) => a + c.weight, 0);
const pick = () => {
  let n = Math.random() * total;
  return mix.find((c) => (n -= c.weight) < 0) ?? mix[0];
};

const times = new Map<string, number[]>();
const statuses: Record<number, number> = {};
let peak = 0;
const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 500);
const end = Date.now() + seconds * 1000;
await Promise.all(Array.from({ length: people }, async () => {
  while (Date.now() < end) {
    const c = pick();
    const t = performance.now();
    const r = await c.run();
    await r.arrayBuffer();
    statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    if (!times.has(c.name)) times.set(c.name, []);
    times.get(c.name)!.push(performance.now() - t);
  }
}));
clearInterval(watch);

const at = (list: number[], p: number) => Math.round(list[Math.min(list.length - 1, Math.floor(list.length * p))]);
const all = [...times.values()].flat().sort((a, b) => a - b);
console.log(`${people} people for ${seconds}s: ${all.length} requests, ${Math.round(all.length / seconds)}/s, p50 ${at(all, 0.5)} ms, p95 ${at(all, 0.95)} ms, p99 ${at(all, 0.99)} ms, peak memory ${Math.round(peak / 1048576)} MB`);
for (const [name, list] of times) {
  list.sort((a, b) => a - b);
  console.log(`  ${name.padEnd(13)} ${String(list.length).padStart(6)}  p50 ${at(list, 0.5)}  p95 ${at(list, 0.95)}  max ${at(list, 1)}`);
}
console.log('  statuses', statuses);
const r = (await s.db.one<{ d: number; c: number }>('select coalesce(sum(debit_p),0)::bigint as d, coalesce(sum(credit_p),0)::bigint as c from journal_lines'))!;
const over = (await s.db.one<{ n: number }>('select count(*)::int as n from stock_items where qty < 0 or reserved < 0 or reserved > qty'))!.n;
console.log(`  books ${r.d === r.c ? 'balance' : 'DO NOT BALANCE'}, oversold shelves: ${over}`);
await s.stop();
process.exit(Object.keys(statuses).some((k) => Number(k) >= 500) || over || r.d !== r.c ? 1 : 0);
