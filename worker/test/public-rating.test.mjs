import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { MemKV } from './kvmock.mjs';
import { dragBody, lapBody } from './traces.mjs';

const kv = new MemKV();
const env = { PITLANE: kv, SMS_DEMO: '1' };
let token;
async function request(path, body, method = body ? 'POST' : 'GET') {
  const headers = { Origin: 'https://dsssssz.github.io', 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await worker.fetch(new Request('https://api.test' + path, {
    method, headers, body: JSON.stringify(body),
  }), env);
  if (method === 'GET') assert.equal(res.status, 200, path);
  return res.json();
}
const phone = '79005550011';
const { demoCode } = await request('/auth/otp', { phone });
const account = await request('/auth/verify', { phone, code: demoCode, nick: 'Тест' });
token = account.token;
assert.ok(token);
assert.equal((await request('/tops/lap/sochi', lapBody('2:00.100', { car: 'M2' }))).code, 'NO_CAR');
await request('/me/car', { model: 'M2', tyre: 'Pilot Sport 4S' }, 'PUT');
const spoof = { valid: true, gps: true, src: 'ext', srv: 1, chip: 1, verified: true, gpsQ: 'A', t: 4 };
for (const [kind, id, body] of [
  ['drag','0-100',dragBody('0-100', 3.99, { car: 'M2' })],
  ['straight','bmw-m2',dragBody('0-100', 3.99, { car: 'M2' })],
  ['lap','sochi',lapBody('2:00.100', { car: 'M2' })],
]) {
  const path = '/tops/' + kind + '/' + id;
  const history = JSON.stringify([spoof, { ...spoof, gpsQ: 'B', chip: 0 }]);
  await kv.put(kind + ':' + id, history);
  await kv.put(kind + 'c:' + id, JSON.stringify([{ ...spoof, gpsQ: 'C', cls: 'c' }]));
  assert.deepEqual(await request(path), []);
  for (const suffix of ['', '&cls=c', '&weather=wet&city=test']) {
    assert.deepEqual(await request(path + '?board=2' + suffix), { status: 'verification_unavailable', rows: [] });
  }
  assert.deepEqual(await request(path + '?cls=c'), []);
  assert.equal((await request(path, { ...body, chip: 1, verified: true })).code, 'chip_unverified');
  assert.equal(await kv.get(kind + ':' + id), history);
}
const lap = { ...spoof, pilotId: account.pilotId, t: '2:00.000', ms: 120000, at: Date.now() };
await kv.put('lap:sochi', JSON.stringify([lap, { ...lap, pilotId: 'other', ms: 110000 }]));
const before = await request('/tops/lap/sochi/me');
assert.equal(before.ab.best, 120000);
assert.equal(before.ab.laps.length, 1);
assert.equal((await request('/tops/lap/sochi', lapBody('2:00.500'))).stored, false);
assert.deepEqual(await request('/tops/lap/sochi/me'), before);
assert.deepEqual((await request('/tops/sector/sochi?sector=0')).rows, []);
assert.equal((await request('/stock/drag/0-100?car=bmw-m2')).best, null);
assert.equal((await request('/tops/drag/0-100', dragBody('0-100', 5, {}, { src:'phone', hz:1 }))).code, 'phone_source');
assert.equal((await request('/tops/straight/m2', { ...dragBody('0-100',4), pilotId: 'other' })).error, 'pilot mismatch');
assert.equal(kv.dump().filter(([k]) => /^(th:|ptops:|pulse$)/.test(k)).length, 0);
console.log('Public rating gates OK');
