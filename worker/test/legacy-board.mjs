// Explicit legacy compatibility suite. Run the old ranking consumers against
// synthetic MemKV records only. A distinct module URL keeps the production
// worker untouched. No environment flag, client field or key enables this.
// Device verification is NEVER simulated. In particular this fixture cannot
// issue a chip badge. Current policy is tested separately in public-rating.
import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import { MemKV } from './kvmock.mjs';
import current from '../src/index.js';

const entry = new URL('../src/index.js?legacy-board-test', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === entry.href && specifier === './board-access.js') {
      return { shortCircuit: true, url: new URL('./legacy-rows.mjs', import.meta.url).href };
    }
    return next(specifier, context);
  },
});
let legacy;
try { legacy = (await import(entry.href)).default; }
finally { hooks.deregister(); }
export * from '../src/index.js';
console.log('[legacy board fixture · MemKV only · no device verification]');
export default {
  ...legacy,
  async fetch(req, env, ctx) {
    assert.ok(env.PITLANE instanceof MemKV);
    const url = new URL(req.url);
    assert.equal(url.hostname, 'api.test');
    let denial;
    if (/^\/tops\/(drag|straight|lap)\/[^/]+$/.test(url.pathname)) {
      // Exercise the real contract on an isolated snapshot as well. A trace
      // eligible under old rules still MUST NOT be accepted in production.
      const snapshot = new MemKV();
      snapshot.m = structuredClone(env.PITLANE.m);
      const probe = await current.fetch(req.clone(), { ...env, PITLANE: snapshot }, ctx);
      if (req.method === 'POST') {
        assert.ok(probe.status >= 400 && probe.status < 500, 'unverified publication');
        denial = await probe.json();
      } else if (req.method === 'GET') {
        assert.equal(probe.status, 200);
        assert.deepEqual(await probe.json(), []);
      }
    }
    const res = await legacy.fetch(req, env, ctx);
    if (denial && res.ok) {
      assert.equal(denial.code, 'chip_unverified');
      assert.equal(denial.stored, false);
      assert.equal(denial.personal.verified, undefined);
    }
    return res;
  },
};
