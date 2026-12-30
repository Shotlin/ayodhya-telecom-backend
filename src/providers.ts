// Everything that needs an outside account sits behind a small interface, with a safe local stand-in.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Config } from './config.ts';
import type { Ctx } from './context.ts';
import { connector } from './connectors.ts';
import { sha256 } from './lib/secure.ts';

/* ---------- text messages ---------- */
export type Sms = { sendCode(phone: string, code: string): Promise<void>; sent?: { phone: string; code: string }[] };

export function makeSms(c: Config, log: (s: string) => void, ctx: () => Ctx): Sms {
  if (c.sms === 'memory') {
    const sent: { phone: string; code: string }[] = [];
    return { sent, async sendCode(phone, code) { sent.push({ phone, code }); } };
  }
  return {
    async sendCode(phone, code) {
      // A gateway switched on in the dashboard is used at once; SMS_URL counts when SMS_PROVIDER=http.
      const gw = await connector(ctx(), 'sms');
      if (gw.on && (gw.source.url === 'dashboard' || c.sms === 'http')) return postCode(ctx(), gw.values.url, gw.values.token, phone, code);
      // Never outside a developer's PC: there the code would be readable in the logs.
      if (c.sms === 'http' || c.production) throw new Error('No SMS gateway is set up.');
      log(`[sms stand-in] code for ******${phone.slice(-4)} is ${code}`);
    },
  };
}

/** The gateway (or a small relay in front of it) takes { phone, code }. */
export async function postCode(ctx: Ctx, url: string, token: string, phone: string, code: string) {
  const r = await ctx.http(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ phone: `+91${phone}`, code }), signal: AbortSignal.timeout(8000), redirect: 'error',
  });
  if (!r.ok) throw new Error(`SMS gateway answered ${r.status}`);
}

/* ---------- push ---------- */
export type Push = { send(tokens: string[], title: string, body: string, go: string): Promise<void> };
export const makePush = (log: (s: string) => void): Push => ({
  async send(tokens, title) {
    if (tokens.length) log(`[push stand-in] "${title}" to ${tokens.length} device(s)`);
  },
});

/* ---------- photos and papers ---------- */
export type FileStore = { put(key: string, data: Buffer): Promise<void>; get(key: string): Promise<Buffer | null> };

/** On the server's disk. Swap for an object store (S3 and the like) before running more than one server. */
export function diskStore(dir: string): FileStore {
  // Names are hashed, so nothing a caller sends can become a path.
  const path = (key: string) => {
    const h = sha256(key).toString('hex');
    return join(dir, 'files', h.slice(0, 2), h);
  };
  const write = async (p: string, data: Buffer) => {
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${randomBytes(6).toString('hex')}`;
    await writeFile(tmp, data);
    // Windows refuses to replace a file somebody has open just then; a moment later it lets go.
    for (let attempt = 1; ; attempt++) {
      try {
        return await rename(tmp, p);
      } catch (e) {
        if (attempt >= 6 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) {
          await rm(tmp, { force: true });
          throw e;
        }
        await new Promise((done) => setTimeout(done, attempt * 20));
      }
    }
  };
  // Saves of one file wait their turn, so they never fight each other over the rename.
  const queue = new Map<string, Promise<void>>();
  return {
    async put(key, data) {
      const p = path(key);
      const turn = (queue.get(p) ?? Promise.resolve()).catch(() => {}).then(() => write(p, data));
      queue.set(p, turn);
      try {
        await turn;
      } finally {
        if (queue.get(p) === turn) queue.delete(p);
      }
    },
    async get(key) {
      try {
        return await readFile(path(key));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
  };
}
