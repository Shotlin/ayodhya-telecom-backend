// What only the team may do: connectors, team members, customers.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start, type Server } from './help.ts';
import { loadConfig } from '../src/config.ts';
import { totpAt } from '../src/lib/secure.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

test('only the owner sees or sets connectors, and no secret ever comes back', async () => {
  const boss = await s.admin();
  const helper = await s.admin('admin');
  const c = await s.newCustomer();
  for (const token of [helper, c.token]) assert.equal((await s.call('GET', '/admin/connectors', { token })).status, 403);
  assert.equal((await s.call('PUT', '/admin/connectors/olamaps', { token: helper, body: { values: { apiKey: 'x'.repeat(20) } } })).status, 403);

  const list = await s.ok('GET', '/admin/connectors', { token: boss });
  assert.deepEqual(list.items.map((x: any) => x.id), ['razorpay', 'olamaps', 'sms', 'push']);
  const rp = list.items[0];
  assert.deepEqual([rp.on, rp.mode, rp.fields[0].source, rp.fields[0].masked], [true, 'test', 'env', 'rzp_test_••••3456']);
  assert.ok(!JSON.stringify(list).includes('fake-key-secret') && !JSON.stringify(list).includes('fake-ola-key'));

  const secret = 'brand-new-secret-value-9911';
  const half = await s.call('PUT', '/admin/connectors/razorpay', { token: boss, body: { values: { keySecret: secret } } });
  assert.equal(half.status, 400, 'key id and secret change together');
  assert.equal((await s.call('PUT', '/admin/connectors/razorpay', { token: boss, body: { values: { nope: 'x' } } })).status, 400);
  const set = await s.ok('PUT', '/admin/connectors/razorpay', { token: boss, body: { values: { keyId: 'rzp_test_OTHER0001', keySecret: secret } } });
  assert.deepEqual([set.fields[1].source, set.fields[1].masked], ['dashboard', '••••9911']);
  const stored = (await s.db.one('select secrets_enc from connectors where id = $1', ['razorpay']))!.secrets_enc;
  assert.ok(!stored.includes(secret) && !Buffer.from(stored, 'base64').toString().includes(secret), 'encrypted at rest');
  const log = JSON.stringify(await s.db.q('select * from audit_log'));
  assert.ok(log.includes('connector-set') && !log.includes(secret));
  // The fake gateway knows only the old keys, so the new ones are refused: the test button says so.
  assert.deepEqual(await s.ok('POST', '/admin/connectors/razorpay/test', { token: boss, body: {} }), { ok: false, note: 'Razorpay refused these keys.', message: 'Razorpay refused these keys.' });
  // An empty box keeps what is saved.
  assert.equal((await s.ok('PUT', '/admin/connectors/razorpay', { token: boss, body: { values: { keyId: '', keySecret: '' } } })).fields[1].masked, '••••9911');
  const back = await s.ok('DELETE', '/admin/connectors/razorpay', { token: boss });
  assert.equal(back.fields[1].source, 'env');
  assert.equal((await s.ok('POST', '/admin/connectors/razorpay/test', { token: boss, body: {} })).ok, true);
  assert.equal((await s.ok('POST', '/admin/connectors/olamaps/test', { token: boss, body: {} })).ok, true);
  assert.equal((await s.ok('POST', '/admin/connectors/push/test', { token: boss, body: {} })).ok, false);
});

test('the owner adds people, who set up an authenticator; the last owner stays', async () => {
  const boss = await s.admin();
  assert.equal((await s.call('POST', '/admin/staff', { token: boss, body: { username: 'ravi', password: 'short', role: 'support' } })).status, 400);
  const made = await s.ok('POST', '/admin/staff', { token: boss, body: { username: 'ravi', password: 'long-enough-password', role: 'support' } });
  const login = (password = 'long-enough-password', otp?: string) => s.call('POST', '/admin/login', { body: { username: 'ravi', password, otp } });
  let token = (await login()).body.token;
  const { secret, uri } = await s.ok('POST', '/admin/me/totp/start', { token, body: {} });
  assert.ok(uri.startsWith('otpauth://totp/'));
  const code = () => totpAt(secret, Math.floor(Date.now() / 30_000));
  assert.equal((await s.call('POST', '/admin/me/totp/confirm', { token, body: { otp: '000000' === code() ? '111111' : '000000' } })).status, 400);
  await s.ok('POST', '/admin/me/totp/confirm', { token, body: { otp: code() } });
  assert.equal((await login()).status, 401, 'now the code is needed');
  const used = code();
  token = (await login('long-enough-password', used)).body.token;
  assert.equal((await login('long-enough-password', used)).status, 401, 'a code works once');
  assert.equal((await s.call('POST', '/admin/me/totp/start', { token, body: {} })).status, 409, 'it cannot be quietly replaced');
  assert.deepEqual([(await s.ok('GET', '/admin/me', { token })).role, (await s.ok('GET', '/admin/me', { token })).totp], ['support', true]);
  await s.ok('POST', '/admin/me/password', { token, body: { current: 'long-enough-password', next: 'another-long-password' } });
  assert.equal((await login('long-enough-password', code())).status, 401);
  assert.equal((await s.call('GET', '/admin/staff', { token })).status, 403);
  assert.equal((await s.call('GET', '/admin/payments', { token })).status, 403);
  const log = JSON.stringify(await s.db.q('select * from audit_log'));
  assert.ok(!log.includes('long-enough-password') && !log.includes(secret));
  await s.ok('POST', `/admin/staff/${made.id}/reset-totp`, { token: boss, body: {} });
  assert.equal((await s.call('GET', '/admin/me', { token })).status, 401, 'a reset signs them out');
  token = (await login('another-long-password')).body.token;
  await s.ok('POST', `/admin/staff/${made.id}`, { token: boss, body: { active: false } });
  assert.equal((await s.call('GET', '/admin/me', { token })).status, 401, 'signed out at once');
  const me = await s.ok('GET', '/admin/me', { token: boss });
  assert.equal((await s.call('POST', `/admin/staff/${me.id}`, { token: boss, body: { role: 'support' } })).status, 409);
  assert.equal((await s.call('POST', `/admin/staff/${me.id}/password`, { token: boss, body: { password: 'a-brand-new-password' } })).status, 409);
  assert.equal((await s.ok('GET', '/admin/staff', { token: boss })).items.find((a: any) => a.id === made.id).active, false);
});

test('customers can be found and looked at, and each look is written down', async () => {
  const boss = await s.admin();
  const c = await s.newCustomer();
  const found = await s.ok('GET', `/admin/users?q=${c.phone}`, { token: boss });
  assert.equal(found.items.length, 1);
  const one = await s.ok('GET', `/admin/users/${found.items[0].id}`, { token: boss });
  assert.equal(one.addresses.length, 1);
  assert.ok(await s.db.one("select 1 from audit_log where action = 'customer-viewed'"));
  assert.equal((await s.call('GET', '/admin/users/abc', { token: boss })).status, 404);
});

test('the live server refuses the stand-ins and a misspelt mode', () => {
  const base = { DATA_KEY: Buffer.alloc(32).toString('base64'), OTP_SECRET: 'x', DATABASE_URL: 'postgres://a:b@127.0.0.1/c' };
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'prod' }), /NODE_ENV/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', ORIGINS: 'https://a.example', SMS_PROVIDER: 'console' }), /SMS/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', SMS_PROVIDER: 'http' }), /ORIGINS/);
  assert.equal(loadConfig({ ...base, NODE_ENV: 'staging' }).production, false);
});
