import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { OpenFeature, FirstSuccessfulStrategy, MultiProvider, NOOP_PROVIDER } from '@openfeature/web-sdk';
import type { MeterProvider } from '@opentelemetry/api';
import { GFeatureWebProvider, Mode, getBooleanDecision, getStringDecision } from '../src/index.js';

const ROOT = new URL('../../', import.meta.url);

for (const mode of [Mode.LocalSnapshot, Mode.RemoteOfrep]) {
  const endpoint = process.env.GFEATURE_TEST_OFREP_ENDPOINT;
  test(`business decisions via the public client in ${mode}`, { skip: mode === Mode.RemoteOfrep && !endpoint }, async () => {
    const snapshot = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/snapshot.json', ROOT), 'utf8'));
    snapshot.flags.zero.variants.alias = 'old';
    const config = { project: 'rollout', environment: 'test', disableSse: true, mode,
      ...(mode === Mode.LocalSnapshot ? { initialSnapshot: snapshot } : { endpoint: endpoint! }) };
    const provider = new GFeatureWebProvider(config);
    const user = { targetingKey: 'user-3' };
    await OpenFeature.setContext(user);
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    try {
      const ok = getStringDecision(client, 'version-targeting', { value: 'fallback', branch: 'safe' });
      assert.deepEqual([ok.value, ok.variant, ok.branchKey, ok.branchSource], ['old', 'control', 'control', 'evaluation']);
      for (const branch of ['safe', undefined]) {
        const failed = getBooleanDecision(client, 'version-targeting', { value: false, ...(branch && { branch }) });
        assert.deepEqual([failed.value, failed.reason, failed.errorCode, failed.variant, failed.branchKey, failed.branchSource],
          [false, 'ERROR', 'TYPE_MISMATCH', undefined, branch, branch ? 'caller' : 'none']);
      }
      if (mode === Mode.LocalSnapshot) {
        const bad = { ...user, invalid: Number.NaN };
        await OpenFeature.setContext(bad);
        const inferred = getStringDecision(client, 'version-targeting', { value: 'old' });
        assert.deepEqual([inferred.errorCode, inferred.variant, inferred.branchKey, inferred.branchSource],
          ['INVALID_CONTEXT', undefined, 'control', 'snapshot']);
        const ambiguous = getStringDecision(client, 'zero', { value: 'old' });
        const override = getStringDecision(client, 'version-targeting', { value: 'old', branch: 'safe' });
        assert.deepEqual([ambiguous.variant, ambiguous.branchKey, ambiguous.branchSource], [undefined, undefined, 'none']);
        assert.deepEqual([override.variant, override.branchKey, override.branchSource], [undefined, 'safe', 'caller']);
      }
    } finally { await OpenFeature.close(); }
  });
}

test('a decision reports only the final client outcome, including composite reads and hook errors', async () => {
  const counts: string[][] = [];
  const meter = (provider: string) => ({ getMeter: () => ({
    createCounter: (name: string) => ({ add(n: number, a: Record<string, string>) {
      if (name === 'gfeature.evaluations' && n > 0) counts.push([provider, a['gfeature.outcome']!, a['feature_flag.result.variant']!]);
    } }),
    createHistogram: () => ({ record() {} }),
  }) } as unknown as MeterProvider);
  const base = { project: 'rollout', environment: 'test' };
  const snapshot = JSON.parse(await readFile(new URL('testdata/evaluator-rollout/snapshot.json', ROOT), 'utf8'));
  const first = new GFeatureWebProvider({ ...base, telemetry: { meterProvider: meter('primary') }, initialSnapshot: { ...snapshot, flags: { zero: snapshot.flags.zero } } });
  const second = new GFeatureWebProvider({ ...base, telemetry: { meterProvider: meter('backup') }, initialSnapshot: snapshot });
  await OpenFeature.setContext({ targetingKey: 'buyer' });
  await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: first }, { provider: second }], new FirstSuccessfulStrategy()));
  const client = OpenFeature.getClient();
  try {
    const ok = getStringDecision(client, 'version-targeting', { value: 'default' });
    assert.equal(ok.branchKey, 'control');
    const early = getStringDecision(client, 'version-targeting', { value: 'default', branch: 'safe' }, {
      hooks: [{ before() { throw new Error('invalid business context'); } }],
    });
    assert.deepEqual([early.value, early.errorCode, early.variant, early.branchKey, early.branchSource],
      ['default', 'GENERAL', undefined, 'safe', 'caller']);
    assert.deepEqual(counts, [['backup', 'success', 'control'], ['primary', 'error', '']]);
    const rejected = getStringDecision(client, 'version-targeting', { value: 'default', branch: 'safe' }, {
      hooks: [{ after() { throw new Error('application rejected result'); } }],
    });
    assert.deepEqual([rejected.reason, rejected.variant, rejected.branchKey, rejected.branchSource], ['ERROR', undefined, 'safe', 'caller']);
    const missing = getStringDecision(client, 'missing', { value: 'default' });
    assert.equal(missing.branchSource, 'none');
    assert.deepEqual(counts.map(([_, ...outcome]) => outcome), [['success', 'control'], ['error', ''], ['error', ''], ['error', '']]);
  } finally { await OpenFeature.close(); }
});

test('a successful result without a variant has no application branch', async () => {
  await OpenFeature.setProviderAndWait(NOOP_PROVIDER);
  try {
    const d = getBooleanDecision(OpenFeature.getClient(), 'unassigned', { value: false, branch: 'safe' });
    assert.deepEqual([d.value, d.errorCode, d.variant, d.branchKey, d.branchSource], [false, undefined, undefined, undefined, 'none']);
  } finally { await OpenFeature.close(); }
});
