import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest();
export const hmac = (key: string, s: string) => createHmac('sha256', key).update(s).digest();

/** AES-256-GCM: iv(12) + tag(16) + data. Used for bank details, screen locks and ID papers. */
export function seal(key: Buffer, data: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function open(key: Buffer, sealed: Buffer): Buffer {
  const d = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  d.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
}
export const sealJson = (key: Buffer, v: unknown) => seal(key, Buffer.from(JSON.stringify(v))).toString('base64');
export const openJson = <T = unknown>(key: Buffer, s: string): T => JSON.parse(open(key, Buffer.from(s, 'base64')).toString('utf8')) as T;

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((ok, no) => scrypt(password, salt, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? no(e) : ok(k))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `s1.${salt.toString('base64')}.${(await derive(password, salt)).toString('base64')}`;
}
export async function checkPassword(password: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split('.');
  const want = Buffer.from(hash, 'base64');
  return timingSafeEqual(await derive(password, Buffer.from(salt, 'base64')), want);
}

/* ---------- one-time codes of an authenticator app (RFC 6238) ---------- */
const b32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function newTotpSecret(): string {
  return [...randomBytes(20)].map((b) => b32[b % 32]).join('');
}
export function totpAt(secret: string, step: number): string {
  const bits = [...secret].map((c) => b32.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(msg).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** The time step the code belongs to (30 seconds each, one either side allowed), or 0. */
export const totpStep = (secret: string, code: string, now = Date.now()) => {
  const step = Math.floor(now / 30_000);
  return [step - 1, step, step + 1].find((s) => totpAt(secret, s) === code) ?? 0;
};
export const totpOk = (secret: string, code: string, now = Date.now()) => totpStep(secret, code, now) > 0;
