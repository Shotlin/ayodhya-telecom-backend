// The map proxy: what apps get, what never leaves the server, and its limits.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { start, type Server } from './help.ts';
import { forgetConnectors } from '../src/connectors.ts';
import { KEYS } from './fakes.ts';

let s: Server;
before(async () => (s = await start()));
after(async () => s.stop());

test('search, pin and route are for signed-in people, answered once and then from memory', async () => {
  assert.equal((await s.call('GET', '/maps/search?q=civil')).status, 401);
  const c = await s.newCustomer();
  const found = await s.ok('GET', '/maps/search?q=Civil%20Lines', { token: c.token });
  assert.deepEqual(found.items[0], { id: 'p1', title: 'Civil Lines', subtitle: 'Ayodhya', address: 'Civil Lines, Ayodhya, Uttar Pradesh, 224001, India', lat: 26.77, lng: 82.14, metres: 900 });
  const before = s.gw.calls.length;
  await s.ok('GET', '/maps/search?q=civil%20lines', { token: c.token });
  assert.equal(s.gw.calls.length, before, 'asked Ola once');
  const at = await s.ok('GET', '/maps/reverse?at=26.7922,82.1998', { token: c.token });
  assert.deepEqual([at.area, at.city, at.state, at.pin, at.line], ['Sai Nagar', 'Ayodhya', 'Uttar Pradesh', '224123', '12 Lane']);
  const road = await s.ok('GET', '/maps/route?from=26.7922,82.1998&to=26.7732,82.1440', { token: c.token });
  assert.deepEqual([road.metres, road.seconds, road.line], [6752, 1105, 'abc']);
  for (const bad of ['/maps/reverse?at=200,10', '/maps/reverse?at=1;drop', '/maps/reverse?at=26.7,', '/maps/search?q=a', '/maps/route?from=26,82']) {
    assert.equal((await s.call('GET', bad, { token: c.token })).status, 400, bad);
  }
});

test('a moving map works with a short-lived link and never shows the key', async () => {
  const c = await s.newCustomer();
  const session = await s.ok('GET', '/maps/session', { token: c.token, headers: { host: '127.0.0.1:8300' } });
  const path = (url: string) => new URL(url).pathname;
  const get = (url: string) => s.app.inject({ method: 'GET', url, headers: { host: '127.0.0.1:8300' } });
  const style = await get(path(session.style));
  assert.equal(style.statusCode, 200);
  assert.ok(!style.body.includes(KEYS.OLA_MAPS_API_KEY) && !style.body.includes('api.olamaps.io'), 'the style points here');
  const links = JSON.parse(style.body);
  const set = await get(path(links.sources.a.url));
  assert.ok(!set.body.includes('api.olamaps.io'));
  const tile = JSON.parse(set.body).tiles[0].replace('{z}', '14').replace('{x}', '11').replace('{y}', '22');
  assert.equal((await get(path(tile))).body, 'tile');
  const font = path(links.glyphs.replace('{fontstack}', 'Noto%20Sans%20Bold,Gentona%20Book').replace('{range}', '0-255'));
  assert.equal((await get(font)).statusCode, 200);
  assert.equal((await get(`${path(session.image)}?at=26.79,82.19`)).headers['content-type'], 'image/png');
  // Only map files, nothing else of Ola's, and no other host.
  const root = path(session.style).split('/styles/')[0];
  for (const bad of [`${root}/../../places/v1/autocomplete`, `${root}/data/..%2F..%2Fplaces.json`, `${root}/styles/other/style.json`, `${root}/https://evil.example/x`]) {
    assert.ok([401, 404].includes((await get(bad)).statusCode), bad);
  }
  const forged = path(session.style).replace(/\/t\/\d+\./, '/t/9999999999.');
  assert.equal((await get(forged)).statusCode, 401);
});

test('a daily limit stops a runaway bill, and a failing or missing key is said plainly', async () => {
  const c = await s.newCustomer();
  const boss = await s.admin();
  await s.ok('PUT', '/admin/connectors/olamaps', { token: boss, body: { settings: { dailyLimit: 1 } } });
  const ask = (q: string) => s.call('GET', `/maps/search?q=${q}`, { token: c.token });
  assert.equal((await ask('station+road')).status, 429, 'the limit counts calls already made today');
  await s.ok('PUT', '/admin/connectors/olamaps', { token: boss, body: { settings: { dailyLimit: 1000 } } });
  s.gw.state.mapsStatus = 401;
  const refused = await ask('station+road');
  assert.equal(refused.status, 503);
  assert.ok(!JSON.stringify(refused.body).includes(KEYS.OLA_MAPS_API_KEY));
  s.gw.state.mapsStatus = 200;
  await s.ok('POST', '/admin/connectors/olamaps/enable', { token: boss, body: { on: false } });
  forgetConnectors(s.ctx);
  assert.equal((await ask('naya+ghat')).status, 503);
});
