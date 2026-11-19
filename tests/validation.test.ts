import assert from 'node:assert/strict';
import test from 'node:test';
import type { JsonObject } from '../src/types.js';
import { validateSnapshot } from '../src/validation.js';

test('segment overlap validation does not scan excluded targets for every include', () => {
  const excluded = ['blocked'];
  Object.defineProperty(excluded, 'includes', { value: () => { throw new Error('quadratic overlap scan'); } });
  assert.doesNotThrow(() => validateSnapshot(snapshot(['allowed'], excluded)));
});

function snapshot(included: string[], excluded: string[]): JsonObject {
  return {
    schemaVersion: 1, evaluatorVersion: 1, project: 'demo', environment: 'web', revision: 1,
    segments: { audience: { key: 'audience', included, excluded } },
    flags: { feature: { key: 'feature', type: 'boolean', enabled: true, offVariant: 'off', variants: { on: true, off: false } } },
  };
}
