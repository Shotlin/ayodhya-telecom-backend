import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export type Config = {
  env: string;
  production: boolean;
  host: string;
  port: number;
  databaseUrl: string;
  dataKey: Buffer;
  otpSecret: string;
  dataDir: string;
  origins: string[];
  sms: 'console' | 'memory' | 'http';
  smsUrl: string;
  /** 'none' refuses online payment even when keys are there. */
  payments: 'razorpay' | 'none';
  /** Keys of outside services from .env; the dashboard can override them (see connectors.ts). */
  keys: Record<string, string>;
  /** The address apps use to reach this server, when it is not the one in the request. */
  publicUrl: string;
  /** Most calls a minute from one address before 429. */
  ratePerMinute: number;
  ocr: 'tesseract' | 'http' | 'none';
  ocrUrl: string;
  auctionDeposit: boolean;
  trustProxy: boolean;
};

const root = fileURLToPath(new URL('..', import.meta.url));

const KEY_NAMES = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'OLA_MAPS_API_KEY', 'SMS_URL', 'SMS_TOKEN', 'FCM_SERVICE_ACCOUNT'];
const ENVS = ['development', 'test', 'staging', 'production'];

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // A misspelt "production" must not quietly run with development's open doors.
  if (env.NODE_ENV && !ENVS.includes(env.NODE_ENV)) throw new Error(`NODE_ENV must be one of ${ENVS.join(', ')}.`);
  const production = env.NODE_ENV === 'production';
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`Missing setting ${k}. Run "npm run setup" for a local .env.`);
    return v;
  };
  const dataKey = Buffer.from(need('DATA_KEY'), 'base64');
  if (dataKey.length !== 32) throw new Error('DATA_KEY must be 32 bytes, base64.');
  const c: Config = {
    env: env.NODE_ENV ?? 'development',
    production,
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 8300),
    databaseUrl: need('DATABASE_URL'),
    dataKey,
    otpSecret: need('OTP_SECRET'),
    dataDir: resolve(env.DATA_DIR || `${root}data`),
    origins: (env.ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    sms: (env.SMS_PROVIDER as Config['sms']) ?? 'console',
    smsUrl: env.SMS_URL ?? '',
    payments: env.PAYMENT_PROVIDER === 'none' ? 'none' : 'razorpay',
    keys: Object.fromEntries(KEY_NAMES.map((k) => [k, env[k]?.trim() ?? ''])),
    publicUrl: (env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
    ratePerMinute: Number(env.RATE_PER_MINUTE) || 1200,
    ocr: (env.OCR_PROVIDER as Config['ocr']) ?? 'tesseract',
    ocrUrl: env.OCR_URL ?? '',
    auctionDeposit: env.AUCTION_DEPOSIT === 'on',
    trustProxy: env.TRUST_PROXY === 'on',
  };
  if (production) {
    // Stand-ins must never be reachable by real people.
    // The gateway's address may also be set later from the dashboard; codes are never printed here.
    if (c.sms !== 'http') throw new Error('Production needs SMS_PROVIDER=http (and SMS_URL, or the dashboard\'s SMS connector).');
    if (!c.origins.length) throw new Error('Set ORIGINS to the web addresses of the apps.');
  }
  return c;
}
