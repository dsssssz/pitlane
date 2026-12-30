import assert from 'node:assert/strict';
import { personalLaps } from '../rating-history.js';
const archived = Object.freeze([{ at: 2, ms: 132500 }]);
const device = Object.freeze([{ at: 1, ms: 122000 }, { at: 2, ms: 132500 }, { at: 3, ms: 122000 }]);
assert.deepEqual(personalLaps([], device).map(l => l.ms), [122000,132500,122000]);
const merged = personalLaps(archived, device);
assert.deepEqual(merged.map(l => l.at), [1,2,3]);
assert.deepEqual(merged.map(l => !!l.localOnly), [true,false,true]);
assert.ok(device.every(l => !l.localOnly));

globalThis.document = { querySelector: () => ({content: 'https://api.test'}) };
const storage = new Map([['pitlane-v1', JSON.stringify({ laps: { sochi: device }, dragBestC: { test: { t: 5 } } })]]);
globalThis.localStorage = { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v) };
globalThis.window = { addEventListener() {} };
const { api } = await import('../api.js');
const prior = storage.get('pitlane-v1');
let payload;
globalThis.fetch = async (url, opts) => {
  if (opts.method === 'POST') return Response.json({ok:false,stored:false,code:'chip_unverified'}, {status:422});
  assert.equal(new URL(url).searchParams.get('board'), '2');
  return Response.json(payload);
};
for (const result of [await api.addLap('sochi', {}), await api.addDrag('0-100', {}), await api.addStraight('test', {})]) {
  assert.equal(result.code, 'chip_unverified');
  assert.equal(result.ok, false);
}
for (payload of [[{chip:1}], {status:'verification_unavailable', rows:[{verified:true}]}]) {
  assert.deepEqual(await api.listDrag('0-100', {strict:true}), {status:'verification_unavailable', rows:[]});
}
for (payload of [null, {status:'active'}, {status:'unknown', rows:[]}]) {
  await assert.rejects(api.listLapBoard('sochi', 'all', 'ab', {strict:true}));
}
assert.equal(storage.get('pitlane-v1'), prior);
console.log('Personal history, rejected writes and rating response validation OK');
