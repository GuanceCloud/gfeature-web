import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { OpenFeature } from '@openfeature/web-sdk';
import {
  GFeatureWebProvider,
  resolveConfig,
  type GuanceRumClient,
  type HttpTransport,
  type JsonObject,
} from '../src/index.js';

type OfficialGuanceRum = typeof import('@cloudcare/browser-rum').datafluxRum;
type CompatibleOfficialClient = OfficialGuanceRum extends GuanceRumClient ? true : false;
const OFFICIAL_CLIENT_IS_COMPATIBLE: CompatibleOfficialClient = true;

const ROOT = new URL('../../', import.meta.url);

test('official @cloudcare/browser-rum client satisfies the adapter contract', () => {
  assert.equal(OFFICIAL_CLIENT_IS_COMPATIBLE, true);
});

class RumMock implements GuanceRumClient {
  readonly context = new Map<string, unknown>();
  readonly removed: string[] = [];
  readonly actions: Array<{ name: string; context: Record<string, unknown> }> = [];
  readonly errors: Error[] = [];
  actionAttempts = 0;
  failActions = false;
  failFlagContext = false;

  setGlobalContextProperty(key: string, value: unknown): void {
    if (this.failFlagContext && key.startsWith('gfeature_flag_')) throw new Error('RUM context unavailable');
    this.context.set(key, value);
  }
  removeGlobalContextProperty(key: string): void { this.context.delete(key); this.removed.push(key); }
  addAction(name: string, context: Record<string, unknown> = {}): void {
    this.actionAttempts++;
    if (this.failActions) throw new Error('RUM unavailable');
    this.actions.push({ name, context });
  }
  addError(error: Error): void { this.errors.push(error); }
}

test('Guance RUM integration syncs context, deduplicates exposures, and bridges tracking', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const snapshot = vector.snapshot as JsonObject;
  const refreshedSnapshot = JSON.parse(JSON.stringify(snapshot)) as JsonObject;
  refreshedSnapshot.revision = (snapshot.revision as number) + 1;
  refreshedSnapshot.etag = 'snapshot-43';
  let snapshotRequests = 0;
  const transport: HttpTransport = {
    async fetch() {
      snapshotRequests++;
      if (snapshotRequests === 1) return new Response(null, { status: 304 });
      return new Response(JSON.stringify(refreshedSnapshot), { status: 200 });
    },
  };
  const rum = new RumMock();
  const warnings: unknown[][] = [];
  const provider = new GFeatureWebProvider({
    project: 'conformance',
    environment: 'test',
    endpoint: 'https://flags.example.test',
    transport,
    initialSnapshot: snapshot,
    disableSse: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
    logger: {
      debug() {}, info() {}, error() {},
      warn(...values) { warnings.push(values); },
    },
    guanceRum: {
      client: rum,
      exposureFlags: { rollout: 'rollout' },
      trackingAttributeKeys: ['currency'],
    },
  });

  assert.equal(provider.hooks.length, 1);
  try {
    await OpenFeature.setContext({ targetingKey: 'user-3' });
    await OpenFeature.setProviderAndWait(provider);
    assert.equal(rum.context.get('gfeature_project'), 'conformance');
    assert.equal(rum.context.get('gfeature_environment'), 'test');
    assert.equal(rum.context.get('gfeature_revision'), snapshot.revision);
    assert.equal(rum.context.get('gfeature_provider_state'), 'READY');

    const client = OpenFeature.getClient();
    rum.failActions = true;
    assert.equal(client.getBooleanDetails('rollout', false).value, true);
    rum.failActions = false;
    assert.equal(client.getBooleanDetails('rollout', false).variant, 'on');
    client.getBooleanDetails('rollout', false);

    const exposures = () => rum.actions.filter((action) => action.name === 'gfeature_flag_exposure');
    assert.equal(exposures().length, 1);
    assert.equal(rum.actionAttempts, 2);
    assert.equal(rum.context.get('gfeature_flag_rollout_variant'), 'on');
    assert.equal(warnings.length, 1);

    client.track('checkout_completed', { value: 42, currency: 'USD', privateNote: 'do-not-send' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const tracking = rum.actions.find((action) => action.name === 'gfeature_tracking');
    assert.equal(tracking?.context.gfeature_event_name, 'checkout_completed');
    assert.deepEqual({ ...(tracking?.context.gfeature_attributes as object) }, { currency: 'USD' });
    assert.equal(JSON.stringify(rum.actions).includes('do-not-send'), false);
    assert.equal(JSON.stringify(rum.actions).includes('user-3'), false);

    await OpenFeature.setContext({ targetingKey: 'user-4' });
    assert.equal(rum.context.has('gfeature_flag_rollout_variant'), false);
    rum.failFlagContext = true;
    client.getBooleanDetails('rollout', false);
    rum.failFlagContext = false;
    assert.equal(exposures().length, 2);
    assert.equal(rum.context.has('gfeature_flag_rollout_variant'), false);
    client.getBooleanDetails('rollout', false);
    assert.equal(exposures().length, 2);
    assert.equal(rum.context.has('gfeature_flag_rollout_variant'), true);
    assert.equal(warnings.length, 2);

    await provider.refresh();
    assert.equal(rum.context.get('gfeature_revision'), refreshedSnapshot.revision);
    assert.equal(rum.context.has('gfeature_flag_rollout_variant'), false);
    client.getBooleanDetails('rollout', false);
    assert.equal(exposures().length, 3);
  } finally {
    await OpenFeature.close();
  }

  assert(rum.removed.includes('gfeature_project'));
  assert(rum.removed.includes('gfeature_flag_rollout_variant'));
  assert.equal(rum.context.size, 0);
});

test('Guance RUM configuration is copied and rejects unsafe adapters', () => {
  const rum = new RumMock();
  const exposureFlags = { rollout: 'rollout' };
  const config = resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, exposureFlags, trackingAttributeKeys: ['currency'] },
  });
  exposureFlags.rollout = 'mutated';
  assert.equal(config.guanceRum?.exposureFlags.rollout, 'rollout');

  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: {} as never },
  }), /must implement/);
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, exposureFlags: { first: 'same', second: 'same' } },
  }), /duplicated/);
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, exposureFlags: { rollout: 'unsafe-alias' } },
  }), /alias.*invalid/);
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, trackingAttributeKeys: ['currency', 'currency'] },
  }), /duplicates/);
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, trackingAttributeKeys: ['safe.__proto__.value'] },
  }), /invalid field name/);
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, trackingAttributeKeys: ['constructor'] },
  }), /invalid field name/);

  const specialFlag = JSON.parse('{"__proto__":"safe_alias"}') as Record<string, string>;
  const safe = resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    guanceRum: { client: rum, exposureFlags: specialFlag },
  });
  assert.equal(safe.guanceRum?.exposureFlags.__proto__, 'safe_alias');
  assert.equal(Object.getPrototypeOf(safe.guanceRum?.exposureFlags), null);
});
