import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserStorageCache } from '../src/cache.js';
import { resolveConfig } from '../src/config.js';
import { evaluate } from '../src/evaluator.js';
import { verifyIntegrity } from '../src/integrity.js';
import { canonicalize } from '../src/jcs.js';
import { validateJsonValue } from '../src/schema.js';
import type { JsonObject } from '../src/types.js';
import { validateSnapshot } from '../src/validation.js';

test('segment overlap validation does not scan excluded targets for every include', () => {
  const excluded = ['blocked'];
  Object.defineProperty(excluded, 'includes', { value: () => { throw new Error('quadratic overlap scan'); } });
  assert.doesNotThrow(() => validateSnapshot(snapshot(['allowed'], excluded)));
});

test('security hardening: prototype lookup, sparse arrays, dot segments, and scoped browser cache clear', async () => {
  const base = snapshot(['allowed'], []);
  const invalidIntegrity: JsonObject = {
    ...base,
    integrity: { algorithm: 'sha256', canonicalization: 'JCS', checksum: '0'.repeat(64), keyId: 'toString', signatureAlgorithm: 'ed25519', signature: 'A'.repeat(86) + '==' },
  };
  await assert.rejects(verifyIntegrity(invalidIntegrity, {}, true), /signing is disabled/);

  const protoRuleSnapshot: JsonObject = {
    schemaVersion: 1, evaluatorVersion: 1, project: 'demo', environment: 'web', revision: 1,
    segments: {},
    flags: {
      feature: {
        key: 'feature', type: 'boolean', enabled: true, offVariant: 'off', variants: { on: true, off: false },
        rules: [{ id: 'r1', segment: 'toString', serve: { variant: 'on' } }],
      },
    },
  };
  assert.equal(evaluate(protoRuleSnapshot, 'feature', false, { targetingKey: 'u1' }).variant, 'off');

  const sparse: unknown[] = [];
  sparse[10] = 1;
  assert.throws(() => validateJsonValue(sparse, 'sparse'), /sparse array/);
  assert.throws(() => canonicalize(sparse as never), /sparse array/);

  assert.throws(() => resolveConfig({ project: '..', environment: 'web', initialSnapshot: base }), /dot segments/);

  const map = new Map<string, string>();
  const storage: Storage = {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.get(k) ?? null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, v); },
  };
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const scoped = cache.forCredentials('https://flags.example.test', 'tok-1', 'demo', 'web');
  await scoped.save(JSON.stringify(base));
  assert(map.size > 0);
  await cache.clear();
  assert.equal(map.size, 0);
});

function snapshot(included: string[], excluded: string[]): JsonObject {
  return {
    schemaVersion: 1, evaluatorVersion: 1, project: 'demo', environment: 'web', revision: 1,
    segments: { audience: { key: 'audience', included, excluded } },
    flags: { feature: { key: 'feature', type: 'boolean', enabled: true, offVariant: 'off', variants: { on: true, off: false } } },
  };
}
