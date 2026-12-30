// The outside services and their keys. A key saved from the dashboard wins; otherwise the one in .env.
// Secrets are encrypted at rest and never leave the server except masked.
import type { Ctx } from './context.ts';
import type { Tx } from './db.ts';
import { bad } from './lib/http.ts';
import { openJson, sealJson } from './lib/secure.ts';
import type { J } from './lib/util.ts';

export const CONNECTOR_IDS = ['razorpay', 'olamaps', 'sms', 'push'] as const;
export type ConnectorId = (typeof CONNECTOR_IDS)[number];

type Field = { k: string; label: string; env: string; required?: boolean; open?: boolean };
type Spec = { name: string; note: string; fields: Field[]; settings?: Record<string, { label: string; value: number; max: number }> };

export const SPECS: Record<ConnectorId, Spec> = {
  razorpay: {
    name: 'Razorpay',
    note: 'Online payments and refunds. Payouts to shops stay manual. The webhook needs a public https address.',
    fields: [
      { k: 'keyId', label: 'Key ID', env: 'RAZORPAY_KEY_ID', required: true, open: true },
      { k: 'keySecret', label: 'Key secret', env: 'RAZORPAY_KEY_SECRET', required: true },
      { k: 'webhookSecret', label: 'Webhook secret', env: 'RAZORPAY_WEBHOOK_SECRET' },
    ],
  },
  olamaps: {
    name: 'Ola Maps',
    note: 'Address search, address from a pin, routes and map tiles.',
    fields: [{ k: 'apiKey', label: 'API key', env: 'OLA_MAPS_API_KEY', required: true }],
    // Sample value: 100,000 free calls a month for each kind is about 3,000 a day.
    settings: { dailyLimit: { label: 'Most calls of one kind in a day', value: 3000, max: 1_000_000 } },
  },
  sms: {
    name: 'SMS gateway',
    note: 'Sends sign-in codes. The server posts { phone, code } to this address, with the token as a Bearer header.',
    fields: [
      { k: 'url', label: 'Address', env: 'SMS_URL', required: true, open: true },
      { k: 'token', label: 'Token', env: 'SMS_TOKEN' },
    ],
  },
  push: {
    name: 'Push messages',
    note: 'Not built yet: the key is kept, but messages are only written to the log.',
    fields: [{ k: 'serviceAccount', label: 'Firebase service account (JSON)', env: 'FCM_SERVICE_ACCOUNT', required: true }],
  },
};

type Row = { id: string; enabled: boolean; secrets_enc: string; settings: J; test_ok: boolean | null; test_note: string; tested_at: Date | null; updated_at: Date };

export type Connector = {
  id: ConnectorId;
  /** Switched on in the dashboard (the default). */
  enabled: boolean;
  /** Every required key is there. */
  ready: boolean;
  /** Ready and switched on. */
  on: boolean;
  values: Record<string, string>;
  source: Record<string, 'dashboard' | 'env' | ''>;
  settings: Record<string, number>;
};

// Read often (every map tile, every checkout), so kept for a few seconds. Writes drop it at once.
const cache = new WeakMap<Ctx, Map<ConnectorId, { at: number; c: Connector }>>();
const forget = (ctx: Ctx) => cache.delete(ctx);

export async function connector(ctx: Ctx, id: ConnectorId, tx: Tx = ctx.db): Promise<Connector> {
  let mine = cache.get(ctx);
  if (!mine) cache.set(ctx, (mine = new Map()));
  const had = mine.get(id);
  if (had && Date.now() - had.at < 5000) return had.c;
  const row = await tx.one<Row>('select * from connectors where id = $1', [id]);
  const saved = row?.secrets_enc ? openJson<Record<string, string>>(ctx.config.dataKey, row.secrets_enc) : {};
  const spec = SPECS[id];
  const values: Record<string, string> = {};
  const source: Connector['source'] = {};
  for (const f of spec.fields) {
    values[f.k] = saved[f.k] || ctx.config.keys[f.env] || '';
    source[f.k] = saved[f.k] ? 'dashboard' : values[f.k] ? 'env' : '';
  }
  const settings: Record<string, number> = {};
  for (const [k, s] of Object.entries(spec.settings ?? {})) settings[k] = Number(row?.settings?.[k]) || s.value;
  const enabled = row?.enabled ?? true;
  const ready = spec.fields.every((f) => !f.required || values[f.k]);
  const c: Connector = { id, enabled, ready, on: enabled && ready, values, source, settings };
  mine.set(id, { at: Date.now(), c });
  return c;
}

/** Shows that a key is there, and which one, without giving it away. */
export function mask(v: string): string {
  if (!v) return '';
  const head = /^(rzp_(?:test|live)_)/.exec(v)?.[1] ?? '';
  return v.length - head.length < 8 ? `${head}••••` : `${head}••••${v.slice(-4)}`;
}

export async function describe(ctx: Ctx, id: ConnectorId): Promise<J> {
  forget(ctx);
  const c = await connector(ctx, id);
  const row = await ctx.db.one<Row>('select * from connectors where id = $1', [id]);
  const spec = SPECS[id];
  const mode = id === 'razorpay' && c.values.keyId ? (c.values.keyId.startsWith('rzp_live_') ? 'live' : 'test') : '';
  return {
    id, name: spec.name, note: spec.note, enabled: c.enabled, ready: c.ready, on: c.on, mode,
    status: !c.enabled ? 'off' : !c.ready ? 'missing' : !row?.tested_at ? 'untested' : row.test_ok ? 'ok' : 'failed',
    checkedAt: row?.tested_at ?? null, message: row?.test_note ?? '',
    fields: spec.fields.map((f) => ({
      k: f.k, key: f.k, label: f.label, required: !!f.required, secret: !f.open, set: !!c.values[f.k], source: c.source[f.k],
      masked: f.k === 'url' ? hostOf(c.values[f.k]) : mask(c.values[f.k]),
      // A key id and a gateway address are not secrets; anything in the address after "?" might be.
      ...(f.open ? { value: c.values[f.k].split('?')[0] } : { hint: c.values[f.k].length >= 12 ? c.values[f.k].slice(-4) : '' }),
    })),
    settings: Object.entries(spec.settings ?? {}).map(([k, s]) => ({ k, label: s.label, value: c.settings[k] })),
    ...(id === 'razorpay' ? { webhookPath: '/v1/webhooks/razorpay', webhookEvents: ['payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'refund.processed', 'refund.failed'] } : {}),
    test: row?.tested_at ? { ok: row.test_ok, note: row.test_note, at: row.tested_at.getTime() } : null,
    updatedAt: row?.updated_at.getTime() ?? null,
  };
}

const hostOf = (url: string) => {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '••••';
  }
};

/** Saves what was sent; a field left out or empty keeps its value (clearing goes back to .env). Returns the names changed. */
export async function save(ctx: Ctx, tx: Tx, id: ConnectorId, values: Record<string, string>, settings: Record<string, number>, by: string): Promise<string[]> {
  const spec = SPECS[id];
  for (const k of Object.keys(values)) if (!spec.fields.some((f) => f.k === k)) throw bad(`There is no field "${k}" here.`);
  for (const [k, n] of Object.entries(settings)) {
    const s = spec.settings?.[k];
    if (!s) throw bad(`There is no setting "${k}" here.`);
    if (!Number.isInteger(n) || n < 1 || n > s.max) throw bad(`${s.label}: use a number from 1 to ${s.max}.`);
  }
  values = Object.fromEntries(Object.entries(values).filter(([, v]) => v));
  await tx.q('insert into connectors (id) values ($1) on conflict do nothing', [id]);
  const row = (await tx.one<Row>('select * from connectors where id = $1 for update', [id]))!;
  const secrets = row.secrets_enc ? openJson<Record<string, string>>(ctx.config.dataKey, row.secrets_enc) : {};
  if (id === 'razorpay') {
    // A key id from one account and a secret from another would only fail later, at someone's checkout.
    if (('keyId' in values) !== ('keySecret' in values)) throw bad('Change the key ID and the key secret together.');
    if (values.keyId && !/^rzp_(test|live)_[A-Za-z0-9]+$/.test(values.keyId)) throw bad('That does not look like a Razorpay key ID.');
    if (ctx.config.production && values.keyId?.startsWith('rzp_test_')) throw bad('This is the live server: use live keys.');
  }
  if (id === 'sms' && values.url) {
    let u: URL;
    try {
      u = new URL(values.url);
    } catch {
      throw bad('Write the full address, starting with https://');
    }
    if (u.protocol !== 'https:' && (ctx.config.production || u.protocol !== 'http:')) throw bad('The address must start with https://');
  }
  Object.assign(secrets, values);
  await tx.q('update connectors set secrets_enc = $2, settings = settings || $3::jsonb, updated_at = now(), updated_by = $4, tested_at = null, test_ok = null, test_note = \'\' where id = $1', [
    id, Object.keys(secrets).length ? sealJson(ctx.config.dataKey, secrets) : '', JSON.stringify(settings), by,
  ]);
  forget(ctx);
  return [...Object.keys(values), ...Object.keys(settings)];
}

export async function setEnabled(ctx: Ctx, tx: Tx, id: ConnectorId, on: boolean, by: string) {
  await tx.q('insert into connectors (id, enabled, updated_by) values ($1,$2,$3) on conflict (id) do update set enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now()', [id, on, by]);
  forget(ctx);
}

/** Drops the saved keys and settings, so .env counts again. */
export async function clear(ctx: Ctx, tx: Tx, id: ConnectorId) {
  await tx.q('delete from connectors where id = $1', [id]);
  forget(ctx);
}

export async function noteTest(ctx: Ctx, id: ConnectorId, ok: boolean, note: string) {
  await ctx.db.q(
    'insert into connectors (id, test_ok, test_note, tested_at) values ($1,$2,$3, now()) on conflict (id) do update set test_ok = $2, test_note = $3, tested_at = now()',
    [id, ok, note.slice(0, 200)],
  );
  forget(ctx);
}

export const forgetConnectors = forget;
