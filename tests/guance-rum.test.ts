import { withChecksum } from './checksum.js';
import assert from 'node:assert/strict';
import { INVALID_SPAN_CONTEXT, ProxyTracerProvider, trace, type Attributes } from '@opentelemetry/api';
import { InMemoryMetricExporter, AggregationTemporality, MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ComparisonStrategy, FirstSuccessfulStrategy, InMemoryProvider, MultiProvider, OpenFeature, ProviderEvents } from '@openfeature/web-sdk';
import {
  GFeatureWebProvider,
  getStringDecision,
  Mode,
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
  readonly evaluations: Array<Record<string, unknown>> = [];
  // Exposure and tracking assertions check their own deduplication and order.
  readonly actions: Array<{ name: string; context: Record<string, unknown> }> = [];
  readonly errors: Array<{ error: Error; context: Record<string, unknown> }> = [];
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
    const payload = { ...Object.fromEntries(this.context), ...context };
    if (name === 'gfeature_flag_evaluation') this.evaluations.push(payload);
    else this.actions.push({ name, context: payload });
  }
  addError(error: Error, context: Record<string, unknown> = {}): void { this.errors.push({ error, context }); }
}

function checkoutSnapshot(project: string, variant: string) {
  return { schemaVersion: 1, evaluatorVersion: 1, revision: 1, project, environment: 'test',
    flags: { checkout: { key: 'checkout', type: 'string', enabled: true, variants: { A: 'control', B: 'new' },
      offVariant: 'A', rules: [{ id: 'experiment', percentage: [{ variant, weight: 10_000 }] }] } } };
}

// Keep the inline registration first in this test process: subsequent registrations
// already have a GFeature provider instance.
for (const [primaryUsesRum, backupUsesRum] of [[true, true], [true, false], [false, true], [false, false]] as const) {
  test(`inline MultiProvider counts a payment once (RUM: ${primaryUsesRum}/${backupUsesRum})`, async () => {
    const rum = new RumMock(), handled: string[] = [];
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const meterProvider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter })] });
    const create = (variant: string, withRum: boolean) => new GFeatureWebProvider({
      project: 'shop', environment: 'test', initialSnapshot: checkoutSnapshot('shop', variant),
      ...(withRum ? { guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } } } : {}),
      trackingHandler: event => { handled.push(event.name); }, telemetry: { meterProvider },
    });
    try {
      await OpenFeature.setProviderAndWait('checkout', new MultiProvider([
        { provider: create('B', primaryUsesRum) }, { provider: create('A', backupUsesRum) },
      ], new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
      const client = OpenFeature.getClient('checkout');
      for (let i = 0; i < 2; i++) assert.equal(client.getStringDetails('checkout', '').variant, 'B');
      client.track('paid', { value: NaN });
      client.track('paid');
      await OpenFeature.clearProviders();
      assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]),
        primaryUsesRum || backupUsesRum ? [['gfeature_flag_exposure', 'B'], ['gfeature_tracking', 'B']] : []);
      assert.deepEqual(rum.evaluations.map(a => a.gfeature_variant), primaryUsesRum || backupUsesRum ? ['B', 'B'] : []);
      assert.deepEqual(handled, ['paid']);
      await meterProvider.forceFlush();
      const counts = exporter.getMetrics().flatMap(r => r.scopeMetrics.flatMap(s => s.metrics))
        .filter(m => m.descriptor.name === 'gfeature.tracking.events')
        .flatMap(m => m.dataPoints.map(p => [p.attributes['gfeature.outcome'], p.value]));
      assert.deepEqual(Object.fromEntries(counts), { error: 1, success: 1 });
    } finally { await OpenFeature.clearProviders(); await meterProvider.shutdown(); }
  });
}

test('conversions use the originating domain when two providers share a RUM client', async () => {
  const rum = new RumMock();
  try {
    await OpenFeature.setContext({ targetingKey: 'buyer' });
    for (const [project, variant] of [['shop', 'A'], ['offers', 'B']] as const) {
      const provider = new GFeatureWebProvider({
        project, environment: 'test', initialSnapshot: checkoutSnapshot(project, variant), telemetry: { disabled: true },
        guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
      });
      await OpenFeature.setProviderAndWait(project, provider);
    }
    const shop = OpenFeature.getClient('shop');
    const offers = OpenFeature.getClient('offers');
    assert.equal(offers.getStringDetails('checkout', 'fallback').variant, 'B');
    shop.track('before_exposure');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, null);
    assert.equal(shop.getStringDetails('checkout', 'fallback').variant, 'A');
    assert.equal(offers.getStringDetails('checkout', 'fallback').variant, 'B');
    shop.track('paid');
    offers.track('paid');
    assert.deepEqual(rum.actions.slice(-2).map(({ context }) =>
      [context.gfeature_project, context.gfeature_flag_checkout_variant]), [['shop', 'A'], ['offers', 'B']]);
  } finally { await OpenFeature.close(); }
});

test('two domains sharing a provider attribute payments to the paying user', async () => {
  const rum = new RumMock();
  const snapshot = checkoutSnapshot('shop', 'B');
  const rule = { ...snapshot.flags.checkout.rules[0],
    conditions: [{ attribute: 'targetingKey', operator: 'equals', value: 'buyer-B' }] };
  const provider = new GFeatureWebProvider({ project: 'shop', environment: 'test',
    initialSnapshot: { ...snapshot, flags: { checkout: { ...snapshot.flags.checkout, rules: [rule] } } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } } });
  try {
    await OpenFeature.setProviderAndWait(provider);
    await OpenFeature.setContext('one', { targetingKey: 'buyer-A' });
    await OpenFeature.setContext('two', { targetingKey: 'buyer-B' });
    const a = OpenFeature.getClient('one'), b = OpenFeature.getClient('two');
    assert.equal(a.getStringDetails('checkout', '').variant, 'A');
    assert.equal(b.getStringDetails('checkout', '').variant, 'B');
    a.track('paid');
    b.track('paid');
    assert.deepEqual(rum.actions.slice(-2).map(a => a.context.gfeature_flag_checkout_variant), ['A', 'B']);
  } finally { await OpenFeature.close(); }
});

for (const strategy of ['first', 'compare']) {
  test(`MultiProvider ${strategy} reports only the selected exposure and counts each payment once`, async () => {
    const rum = new RumMock();
    const handled: string[] = [];
    const makeProvider = (project: string, variant: string) => new GFeatureWebProvider({
      project, environment: 'test', initialSnapshot: checkoutSnapshot(project, variant),
      guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
      trackingHandler: () => { handled.push(variant); },
    });
    const a = makeProvider('shop', 'A');
    const b = makeProvider('offers', 'B');
    try {
      await OpenFeature.setContext({ targetingKey: 'buyer' });
      await OpenFeature.setProviderAndWait(new MultiProvider([{ name: 'a', provider: a }, { name: 'b', provider: b }],
        strategy === 'compare' ? new ComparisonStrategy(b) : undefined));
      OpenFeature.clearHooks().addHooks({ before() {} });
      const c = OpenFeature.getClient(), winner = strategy === 'compare' ? 'B' : 'A';
      const rejected = c.getStringDetails('checkout', 'fallback', { hooks: [{ after() { throw Error('rejected'); } }] });
      assert.equal(rejected.value, 'fallback');
      assert.equal(rum.actions.length, 0);
      assert.equal(c.getStringDetails('checkout', '').variant, winner);
      const winningProject = strategy === 'compare' ? 'offers' : 'shop';
      assert.deepEqual(rum.evaluations.map(a => [a.gfeature_project, a.gfeature_outcome, a.gfeature_variant]),
        [[winningProject, 'error', ''], [winningProject, 'success', winner]]);
      c.track('paid', { value: 99 });
      c.track('paid', { value: 99 });
      await OpenFeature.close();
      assert.deepEqual(handled, [winner, winner]);
      assert.deepEqual(rum.actions.map(({ name, context }) => [name,
        context.gfeature_variant ?? context.gfeature_flag_checkout_variant, context.gfeature_event_value]), [
        ['gfeature_flag_exposure', winner, undefined], ['gfeature_tracking', winner, 99], ['gfeature_tracking', winner, 99],
      ]);
    } finally { await OpenFeature.close(); }
  });
}

for (const separateBinding of [false, true]) {
  test(`a nested MultiProvider attributes one exposure and payment to the selected child (separate binding: ${separateBinding})`, async () => {
    const rum = new RumMock(), callbacks: string[] = [], buyer = { targetingKey: 'buyer' };
    const child = (variant: string) => shopProvider(rum, variant, { trackingHandler: () => { callbacks.push(variant); } });
    const inner = new MultiProvider([{ provider: child('A') }, { provider: child('B') }], new FirstSuccessfulStrategy());
    const backup = child('B');
    const outer = new MultiProvider([{ provider: inner }, { provider: backup }], new FirstSuccessfulStrategy());
    try {
      if (separateBinding) await OpenFeature.setProviderAndWait('inner', inner, buyer);
      await OpenFeature.setProviderAndWait('store', outer, buyer);
      const client = OpenFeature.getClient('store');
      const rejected = client.getStringDetails('checkout', '?', { hooks: [{ after() { throw Error('rejected'); } }] });
      assert.equal(rejected.value, '?');
      assert.equal(rum.actions.length, 0);
      for (let i = 0; i < 2; i++) assert.equal(client.getStringDetails('checkout', '?').variant, 'A');
      assert.deepEqual(rum.evaluations.map(a => a.gfeature_variant), ['', 'A', 'A']);
      client.track('paid');
      await OpenFeature.clearProviders();
      assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]),
        [['gfeature_flag_exposure', 'A'], ['gfeature_tracking', 'A']]);
      assert.deepEqual(callbacks, ['A']);
    } finally { await OpenFeature.clearProviders(); }
  });
}

test('a rejected after hook leaves the first successful exposure eligible', async () => {
  const rum = new RumMock();
  const provider = new GFeatureWebProvider({ project: 'shop', environment: 'test',
    initialSnapshot: checkoutSnapshot('shop', 'B'), guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } } });
  try {
    await OpenFeature.setProviderAndWait(provider);
    const c = OpenFeature.getClient();
    await OpenFeature.setContext({ targetingKey: 'buyer' });
    const result = c.getStringDetails('checkout', 'fallback', { hooks: [{ after() { throw Error('rejected'); } }] });
    assert.equal(result.value, 'fallback');
    assert.equal(rum.actions.length, 0);
    c.track('paid');
    assert.equal(rum.actions[0]?.context.gfeature_flag_checkout_variant, undefined);
    c.getStringValue('checkout', 'fallback');
    c.getStringValue('checkout', 'fallback');
    assert.deepEqual(rum.actions.map(a => a.name), ['gfeature_tracking', 'gfeature_flag_exposure']);
  } finally { await OpenFeature.close(); }
});

test('MultiProvider fallback clears the failed provider variant and emits only the successful exposure', async () => {
  const rum = new RumMock();
  const snapshot = checkoutSnapshot('shop', 'A');
  const primary = new GFeatureWebProvider({
    project: 'shop', environment: 'test', telemetry: { disabled: true },
    initialSnapshot: { ...snapshot, flags: { other: { ...snapshot.flags.checkout, key: 'other' } } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
  });
  const fallback = new GFeatureWebProvider({
    project: 'offers', environment: 'test', initialSnapshot: checkoutSnapshot('offers', 'B'),
    telemetry: { disabled: true }, guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
  });
  try {
    await OpenFeature.setContext({ targetingKey: 'buyer' });
    await OpenFeature.setProviderAndWait(new MultiProvider([
      { name: 'primary', provider: primary }, { name: 'fallback', provider: fallback },
    ]));
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', 'fallback').variant, 'B');
    assert.deepEqual(rum.actions.map(({ context }) => [context.gfeature_project, context.gfeature_variant]),
      [['offers', 'B']]);
    assert.ok(client.getBooleanDetails('checkout', false).errorCode);
    assert.equal(rum.actions.length, 1);
    assert.equal(rum.context.has('gfeature_flag_checkout_variant'), false);
  } finally { await OpenFeature.close(); }
});

test('an adapter without removal masks the previous subject variant', async () => {
  const rum = new RumMock();
  const provider = new GFeatureWebProvider({
    project: 'shop', environment: 'test', initialSnapshot: checkoutSnapshot('shop', 'B'),
    telemetry: { disabled: true },
    guanceRum: {
      client: {
        setGlobalContextProperty: rum.setGlobalContextProperty.bind(rum),
        addAction: rum.addAction.bind(rum),
      },
      exposureFlags: { checkout: 'checkout' },
    },
  });
  try {
    await OpenFeature.setContext({ targetingKey: 'one' });
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', 'fallback').variant, 'B');
    await OpenFeature.setContext({ targetingKey: 'two' });
    client.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, null);
  } finally { await OpenFeature.close(); }
});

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
      return new Response(JSON.stringify(withChecksum(refreshedSnapshot)), { status: 200 });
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
    assert.equal(rum.context.has('gfeature_snapshot_revision'), false);
    assert.equal(rum.context.get('gfeature_provider_state'), 'READY');

    const client = OpenFeature.getClient();
    rum.failActions = true;
    assert.equal(client.getBooleanDetails('rollout', false).value, true);
    rum.failActions = false;
    assert.equal(client.getBooleanDetails('rollout', false).variant, 'on');
    client.getBooleanDetails('rollout', false);

    const exposures = () => rum.actions.filter((action) => action.name === 'gfeature_flag_exposure');
    assert.equal(exposures().length, 1);
    assert.equal(rum.actionAttempts, 5);
    assert.equal(rum.context.get('gfeature_flag_rollout_variant'), 'on');
    assert.equal(warnings.length, 2);

    client.track('checkout_completed', { value: 42, currency: 'USD', privateNote: 'do-not-send' });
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
    assert.equal(warnings.length, 3);

    await OpenFeature.setContext({ targetingKey: 'user-3' });
    assert.equal(rum.context.has('gfeature_flag_rollout_variant'), false);
    client.getBooleanDetails('rollout', false);
    assert.equal(rum.context.get('gfeature_flag_rollout_variant'), 'on');
    assert.equal(exposures().length, 2);

    await provider.refresh();
    assert.equal(rum.context.has('gfeature_snapshot_revision'), false);
    assert.equal(rum.context.has('gfeature_flag_rollout_variant'), false);
    client.getBooleanDetails('rollout', false);
    assert.equal(exposures().length, 3);
    client.track('order_paid');
  } finally {
    await OpenFeature.close();
  }

  assert.equal(rum.actions.filter(({ context }) => context.gfeature_event_name === 'order_paid').length, 1);
  assert(rum.removed.includes('gfeature_project'));
  assert(rum.removed.includes('gfeature_flag_rollout_variant'));
  assert.equal(rum.context.size, 0);
});

test('a conversion after an expired snapshot fallback clears only the failed flag variant', async (t) => {
  const rum = new RumMock();
  const initialSnapshot = { schemaVersion: 1, evaluatorVersion: 1, revision: 1, project: 'shop', environment: 'test',
    flags: {
      checkout: { key: 'checkout', type: 'string', enabled: true, variants: { B: 'new' }, offVariant: 'B' },
      banner: { key: 'banner', type: 'boolean', enabled: true, variants: { on: true }, offVariant: 'on' },
    } };
  let online = true;
  const provider = new GFeatureWebProvider({
    project: 'shop', environment: 'test', endpoint: 'https://flags.example.test', initialSnapshot,
    disableSse: true, maxStaleMs: 1_000, telemetry: { disabled: true },
    transport: { async fetch() { return new Response(null, { status: online ? 304 : 503 }); } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout', banner: 'banner' } },
  });
  try {
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', 'old').variant, 'B');
    assert.equal(client.getBooleanDetails('banner', false).variant, 'on');
    online = false;
    await assert.rejects(provider.refresh(), /503/);
    const expired = provider.diagnostics().lastRefreshAt!.getTime() + 1_001;
    t.mock.method(Date, 'now', () => expired);
    const fallback = client.getStringDetails('checkout', 'old');
    assert.equal(fallback.value, 'old');
    assert.equal(fallback.errorCode, 'GENERAL');
    client.track('paid');
    const action = rum.actions.at(-1)!.context;
    assert.equal(action.gfeature_event_name, 'paid');
    assert.equal(action.gfeature_flag_checkout_variant, undefined);
    assert.equal(action.gfeature_flag_banner_variant, 'on');
    assert.equal(rum.errors.length, 0);
  } finally { await OpenFeature.close(); }
});

for (const mode of [Mode.LocalSnapshot, Mode.RemoteOfrep]) {
  test(`a stale ${mode} exposure keeps the assignment reason and is counted once across refreshes`, async () => {
    const rum = new RumMock();
    let online = true;
    const provider = new GFeatureWebProvider({
      project: 'shop', environment: 'test', endpoint: 'https://flags.example.test', mode,
      disableSse: true, disableRemoteHealthCheck: true, telemetry: { disabled: true },
      transport: { async fetch() {
        if (!online) return Response.json({}, { status: 503 });
        return Response.json(mode === Mode.LocalSnapshot ? withChecksum(checkoutSnapshot('shop', 'B')) : {
          metadata: { revision: 1 }, flags: [{ key: 'checkout', value: 'new', variant: 'B',
            reason: 'SPLIT', metadata: { 'gfeature.rule_id': 'experiment' } }],
        });
      } },
      guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
    });
    try {
      await OpenFeature.setContext({ targetingKey: 'buyer' });
      await OpenFeature.setProviderAndWait(provider);
      const client = OpenFeature.getClient();
      online = false;
      await assert.rejects(provider.refresh(), /503/);
      assert.equal(client.getStringDetails('checkout', 'fallback').reason, 'STALE');
      online = true;
      await provider.refresh();
      assert.equal(client.getStringDetails('checkout', 'fallback').reason, 'SPLIT');
      online = false;
      await assert.rejects(provider.refresh(), /503/);
      assert.equal(client.getStringDetails('checkout', 'fallback').reason, 'STALE');
      assert.deepEqual(rum.actions.map(({ context }) =>
        [context.gfeature_reason, context.gfeature_rule_id, context.gfeature_variant, context.gfeature_provider_state]),
      [['SPLIT', 'experiment', 'B', 'STALE']]);
    } finally { await OpenFeature.close(); }
  });
}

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

test('a remote revision-only refresh updates RUM without emitting a flag change', async () => {
  const rum = new RumMock();
  let revision = 142;
  let version = 'R4';
  let changes = 0;
  const provider = new GFeatureWebProvider({
    project: 'shop', environment: 'test', endpoint: 'https://flags.example.test', mode: Mode.RemoteOfrep,
    disableSse: true, disableRemoteHealthCheck: true, telemetry: { disabled: true },
    transport: { async fetch() { return Response.json({ metadata: { revision },
      flags: [{ key: 'checkout', value: 'treatment', variant: 'B', reason: 'SPLIT', metadata: { 'gfeature.flag_version': version } }],
    }); } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
  });
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, () => { changes++; });
  try {
    await OpenFeature.setContext({ targetingKey: 'buyer' });
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', 'control').variant, 'B');
    revision++;
    await provider.refresh();
    assert.equal(changes, 0);
    assert.equal(rum.context.has('gfeature_snapshot_revision'), false);
    assert.equal(rum.context.has('gfeature_flag_checkout_variant'), false);
    client.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_snapshot_revision, 143);
    client.getStringDetails('checkout', 'control');
    assert.equal(rum.actions.at(-1)?.name, 'gfeature_flag_exposure');
    assert.equal(rum.actions.at(-1)?.context.gfeature_snapshot_revision, 143);
    revision++;
    version = 'R5';
    await provider.refresh();
    client.getStringDetails('checkout', 'control');
    assert.deepEqual(rum.evaluations.map(e => [e.gfeature_flag_version, e.gfeature_snapshot_revision]),
      [['R4', 142], ['R4', 143], ['R5', 144]]);
  } finally { await OpenFeature.close(); }
});

test('a fallback and two eligible rules sharing the control variant each emit one exposure', async () => {
  const rum = new RumMock();
  const rules = ['one', 'two'].map((id) => ({
    id, conditions: [{ attribute: 'stage', operator: 'equals', value: id }],
    percentage: [{ variant: 'A', weight: 10_000 }],
  }));
  const provider = new GFeatureWebProvider({
    project: 'checkout', environment: 'test', telemetry: { disabled: true },
    initialSnapshot: { schemaVersion: 1, evaluatorVersion: 1, revision: 1, project: 'checkout', environment: 'test',
      flags: { checkout: { key: 'checkout', type: 'string', enabled: true, variants: { A: 'control' }, offVariant: 'A', rules,
        metadata: { 'gfeature.rule_id': 'flag-level-metadata' } } } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
  });
  try {
    await OpenFeature.setProviderAndWait(provider);
    for (const stage of ['outside', 'one', 'two', 'one']) {
      await OpenFeature.setContext({ targetingKey: 'member', stage });
      assert.equal(OpenFeature.getClient().getStringValue('checkout', 'fallback'), 'control');
    }
    assert.equal(rum.actions[0]?.context.gfeature_meta_gfeature_2erule_5fid, 'flag-level-metadata');
    assert.deepEqual(rum.actions.map(({ context }) => [context.gfeature_reason, context.gfeature_rule_id]), [
      ['DEFAULT', undefined], ['SPLIT', 'one'], ['SPLIT', 'two'],
    ]);
  } finally { await OpenFeature.close(); }
});

test('checkout keeps its exposure through a failed refresh and attributes payments after reweighting', async () => {
  const rum = new RumMock();
  let respond = () => new Response(null, { status: 304 });
  const provider = new GFeatureWebProvider({
    project: 'shop', environment: 'test', endpoint: 'https://flags.test', disableSse: true,
    initialSnapshot: checkoutSnapshot('shop', 'A'), refreshIntervalMs: 3_600_000,
    transport: { fetch: async () => respond() },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
  });
  try {
    await OpenFeature.setContext('orders', { targetingKey: 'buyer' });
    await OpenFeature.setProviderAndWait('orders', provider);
    const client = OpenFeature.getClient('orders');
    assert.equal(client.getStringDetails('checkout', '').variant, 'A');

    respond = () => new Response(null, { status: 503 });
    await assert.rejects(provider.refresh());
    assert.equal(client.getStringDetails('checkout', '').variant, 'A');
    client.track('paid', { value: 19 });

    respond = () => Response.json(withChecksum({ ...checkoutSnapshot('shop', 'B'), revision: 2 }));
    await provider.refresh();
    client.track('paid', { value: 5 });
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    client.track('paid', { value: 7 });

    const exposures = rum.actions.filter(action => action.name === 'gfeature_flag_exposure');
    assert.deepEqual(exposures.map(({ context }) => [context.gfeature_snapshot_revision, context.gfeature_variant]),
      [[1, 'A'], [2, 'B']]);
    const payments = rum.actions.filter(action => action.name === 'gfeature_tracking');
    assert.deepEqual(payments.map(({ context }) => [context.gfeature_event_value, context.gfeature_flag_checkout_variant ?? null]),
      [[19, 'A'], [5, null], [7, 'B']]);
  } finally { await OpenFeature.close(); }
});

test('one user pays from two domains with different targeting attributes', async () => {
  const rum = new RumMock();
  const snapshot = checkoutSnapshot('shop', 'B');
  const mobileRule = { ...snapshot.flags.checkout.rules[0],
    conditions: [{ attribute: 'surface', operator: 'equals', value: 'mobile' }] };
  const provider = new GFeatureWebProvider({ project: 'shop', environment: 'test',
    initialSnapshot: { ...snapshot, flags: { checkout: { ...snapshot.flags.checkout, rules: [mobileRule] } } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } } });
  try {
    await OpenFeature.setProviderAndWait('site', provider);
    await OpenFeature.setProviderAndWait('phone', provider);
    const desktop = { targetingKey: 'buyer', surface: 'desktop' };
    await OpenFeature.setContext('site', desktop);
    await OpenFeature.setContext('phone', { targetingKey: 'buyer', surface: 'mobile' });
    const a = OpenFeature.getClient('site'), b = OpenFeature.getClient('phone');
    assert.equal(a.getStringDetails('checkout', '').variant, 'A');
    assert.equal(b.getStringDetails('checkout', '').variant, 'B');
    a.track('paid'); b.track('paid');
    await OpenFeature.setContext('phone', { ...desktop });
    b.getStringValue('checkout', '');
    await OpenFeature.setContext('phone', { targetingKey: 'next' });
    a.track('paid');
    assert.deepEqual(rum.actions.filter(a => a.name === 'gfeature_tracking')
      .map(a => a.context.gfeature_flag_checkout_variant), ['A', 'B', 'A']);
    assert.equal(rum.actions.filter(a => a.name === 'gfeature_flag_exposure').length, 2);
  } finally { await OpenFeature.close(); }
});

test('a MultiProvider child opting out of payments lets an enabled child report', async () => {
  const rum = new RumMock();
  const handled: boolean[] = [];
  const providers = [false, true].map(trackEvents => new GFeatureWebProvider({
    project: 'shop', environment: 'test', initialSnapshot: checkoutSnapshot('shop', 'B'),
    guanceRum: { client: rum, trackEvents }, trackingHandler: () => { handled.push(trackEvents); },
  }));
  try {
    await OpenFeature.setProviderAndWait(new MultiProvider(providers.map(provider => ({ provider }))));
    const client = OpenFeature.getClient();
    client.track('paid');
    client.getStringValue('checkout', '');
    client.track('paid');
    await OpenFeature.close();
    assert.deepEqual(rum.actions.map(a => a.name), ['gfeature_tracking', 'gfeature_tracking']);
    assert.deepEqual(handled, [true, true]);
  } finally { await OpenFeature.close(); }
});

test('switching to fallback and recovering keeps a single exposure for the same assignment', async () => {
  const rum = new RumMock();
  const options = { project: 'shop', environment: 'test', initialSnapshot: { ...checkoutSnapshot('shop', 'B'), etag: 'snapshot-1' },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } } };
  let healthy = true;
  const primary = new GFeatureWebProvider({ ...options, endpoint: 'https://flags.test', disableSse: true,
    maxStaleMs: 1, refreshIntervalMs: 3_600_000,
    transport: { fetch: async () => new Response(null, { status: healthy ? 304 : 503 }) } });
  const fallback = new GFeatureWebProvider(options);
  try {
    await OpenFeature.setContext({ targetingKey: 'buyer' });
    await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: primary }, { provider: fallback }],
      new FirstSuccessfulStrategy()));
    const c = OpenFeature.getClient();
    assert.equal(c.getStringDetails('checkout', '').variant, 'B');
    healthy = false;
    await assert.rejects(primary.refresh());
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(c.getStringDetails('checkout', '').variant, 'B');
    healthy = true;
    await primary.refresh();
    assert.equal(c.getStringDetails('checkout', '').variant, 'B');
    assert.deepEqual(rum.actions.map(a => a.context.gfeature_variant), ['B']);
  } finally { await OpenFeature.close(); }
});

test('a remote domain keeps its exposure, conversion and error revision while another domain refreshes', async () => {
  const rum = new RumMock();
  let revision = 1;
  const provider = new GFeatureWebProvider({ project: 'shop', environment: 'test', endpoint: 'https://flags.test',
    mode: Mode.RemoteOfrep, disableRemoteHealthCheck: true, disableSse: true,
    transport: { async fetch() { return Response.json({ metadata: { revision }, flags: [
      { key: 'checkout', reason: 'SPLIT', variant: 'B', value: 'treatment' },
      { key: 'missing', reason: 'SPLIT', variant: 'B' }, { key: 'default', reason: 'DEFAULT' },
    ] }); } },
    guanceRum: { client: rum, reportEvaluationErrors: true, exposureFlags: { checkout: 'checkout', missing: 'missing', default: 'default' } } });
  try {
    await OpenFeature.setContext({ targetingKey: 'buyer' });
    await OpenFeature.setProviderAndWait('one', provider);
    await OpenFeature.setProviderAndWait('two', provider);
    const one = OpenFeature.getClient('one');
    assert.equal(one.getStringDetails('missing', '').errorCode, 'PARSE_ERROR');
    assert.equal(one.getStringDetails('default', '').reason, 'DEFAULT');
    assert.equal(one.getStringDetails('checkout', '').variant, 'B');
    revision++;
    await OpenFeature.setContext('two', { targetingKey: 'other' });
    assert.equal(one.getStringDetails('absent', '').errorCode, 'FLAG_NOT_FOUND');
    assert.equal(OpenFeature.getClient('two').getStringDetails('absent', '').errorCode, 'FLAG_NOT_FOUND');
    assert.deepEqual(rum.errors.map(e => e.context.gfeature_snapshot_revision), [1, 1, 2]);
    assert.deepEqual(rum.errors.map(e => e.context.gfeature_error_code), ['PARSE_ERROR', 'FLAG_NOT_FOUND', 'FLAG_NOT_FOUND']);
    one.track('paid');
    one.getStringValue('checkout', '');
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_snapshot_revision, a.context.gfeature_flag_checkout_variant]),
      [['gfeature_flag_exposure', 1, 'B'], ['gfeature_tracking', 1, 'B']]);
  } finally { await OpenFeature.close(); }
});

function shopProvider(rum: RumMock, variant: string, config: Partial<ConstructorParameters<typeof GFeatureWebProvider>[0]> = {}) {
  const project = config.project ?? 'shop';
  return new GFeatureWebProvider({ project, environment: 'test', initialSnapshot: checkoutSnapshot(project, variant),
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } }, ...config });
}

test('a before-hook error after failover clears the RUM assignment for the next payment', async () => {
  const rum = new RumMock();
  const snapshot = checkoutSnapshot('shop', 'A');
  const primary = shopProvider(rum, 'A', { initialSnapshot: { ...snapshot, flags: { other: { ...snapshot.flags.checkout, key: 'other' } } } });
  const backup = shopProvider(rum, 'B');
  try {
    await OpenFeature.setProviderAndWait('checkout', new MultiProvider([{ provider: primary }, { provider: backup }],
      new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
    const client = OpenFeature.getClient('checkout');
    assert.equal(getStringDecision(client, 'checkout', { value: 'fallback' }).variant, 'B');
    const failed = getStringDecision(client, 'checkout', { value: 'fallback', branch: 'safe' }, {
      hooks: [{ before() { throw new Error('invalid business context'); } }],
    });
    assert.deepEqual([failed.errorCode, failed.branchKey, failed.variant], ['GENERAL', 'safe', undefined]);
    client.track('paid', { value: 19 });
    await OpenFeature.clearProviders();
    assert.deepEqual(rum.evaluations.map(e => [e.gfeature_outcome, e.gfeature_variant]), [['success', 'B'], ['error', '']]);
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant ?? null]),
      [['gfeature_flag_exposure', 'B'], ['gfeature_tracking', null]]);
    assert.equal(rum.actions[1]!.context.gfeature_event_name, 'paid');
  } finally { await OpenFeature.clearProviders(); }
});

test('RUM counts each final SDK read, including unlisted flags and errors, without exposing targeting data', async () => {
  const rum = new RumMock();
  const provider = shopProvider(rum, 'B', { guanceRum: { client: rum } });
  try {
    await OpenFeature.setProviderAndWait('counts', provider, { targetingKey: 'private-buyer' });
    const c = OpenFeature.getClient('counts');
    assert.equal(rum.evaluations.length, 0);
    c.getStringDetails('checkout', '');
    c.getStringValue('checkout', '');
    c.getBooleanValue('checkout', false);
    c.getNumberValue('absent', -1);
    assert.deepEqual(rum.evaluations.map(a =>
      [a.gfeature_project, a.gfeature_environment, a.gfeature_flag_key, a.gfeature_variant, a.gfeature_outcome, a.gfeature_snapshot_revision]), [
      ['shop', 'test', 'checkout', 'B', 'success', 1], ['shop', 'test', 'checkout', 'B', 'success', 1],
      ['shop', 'test', 'checkout', '', 'error', undefined], ['shop', 'test', 'absent', '', 'error', undefined],
    ]);
    assert.equal(rum.actions.length, 0);
    assert.deepEqual(rum.evaluations.map(row => row.gfeature_fallback_boolean), [undefined, undefined, false, undefined]);
    assert.deepEqual(rum.evaluations.map(row => row.gfeature_error_code), [undefined, undefined, 'TYPE_MISMATCH', 'FLAG_NOT_FOUND']);
    assert.equal(JSON.stringify(rum.evaluations).includes('private-buyer'), false);
  } finally { await OpenFeature.clearProviders(); }
});

test('a primary without RUM uses the backup allowing the flag in either order', async () => {
  for (const checkoutFirst of [false, true]) {
    const rum = new RumMock();
    const primary = new GFeatureWebProvider({ project: 'shop', environment: 'test', initialSnapshot: checkoutSnapshot('shop', 'B') });
    const banner = shopProvider(rum, 'A', { guanceRum: { client: rum, exposureFlags: { banner: 'banner' } } });
    const checkout = shopProvider(rum, 'A');
    const children = checkoutFirst ? [primary, checkout, banner] : [primary, banner, checkout];
    try {
      await OpenFeature.setProviderAndWait('shop', new MultiProvider(children.map(provider => ({ provider })),
        new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
      const client = OpenFeature.getClient('shop');
      for (let i = 0; i < 2; i++) assert.equal(client.getStringDetails('checkout', '').variant, 'B');
      client.track('paid');
      assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]),
        [['gfeature_flag_exposure', 'B'], ['gfeature_tracking', 'B']]);
    } finally { await OpenFeature.clearProviders(); }
  }
});

function remoteCheckout(rum: RumMock, answer: (user: string) => 'A' | 'B' | 503 | Promise<'A' | 'B' | 503>, reason = 'SPLIT', overrides: Partial<ConstructorParameters<typeof GFeatureWebProvider>[0]> = {}) {
  return new GFeatureWebProvider({ project: 'shop', environment: 'test', endpoint: 'https://flags.test',
    mode: Mode.RemoteOfrep, disableRemoteHealthCheck: true, disableSse: true,
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
    transport: { async fetch(_url, init) {
      const result = await answer(JSON.parse(String(init.body)).context.targetingKey);
      if (result === 503) return new Response(null, { status: 503 });
      return Response.json({ metadata: { revision: 1 }, flags: [{ key: 'checkout', value: result, variant: result, reason }] });
    } }, ...overrides });
}

for (const project of ['', 'checkout']) {
  test(`exposures deduplicate within the DataWay credential and application for project ${JSON.stringify(project)}`, async () => {
    const rum = new RumMock();
    try {
      for (const [domain, token, app] of [['first', 'token-A', 'app'], ['repeat', 'token-A', 'app'],
        ['other-token', 'token-B', 'app'], ['other-app', 'token-A', 'another-app']] as const) {
        const provider = remoteCheckout(rum, () => 'A', 'STATIC', { project, clientToken: token, applicationId: app });
        await OpenFeature.setProviderAndWait(domain, provider, { targetingKey: 'buyer' });
        assert.equal(OpenFeature.getClient(domain).getStringDetails('checkout', '').variant, 'A');
      }
      assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_project]),
        Array(3).fill(['gfeature_flag_exposure', project]));
    } finally { await OpenFeature.clearProviders(); }
  });

  for (const sharedBridge of [true, false]) {
    test(`payment uses the selected DataWay credential for project ${JSON.stringify(project)} (one bridge: ${sharedBridge})`, async () => {
      const rum = new RumMock();
      const guanceRum = { client: rum, exposureFlags: { checkout: 'checkout', price: 'price' } };
      const children = ['checkout', 'price'].map(key => ({ provider: new GFeatureWebProvider({
        endpoint: 'https://flags.test', clientToken: 'token-' + key, applicationId: 'app', environment: 'test', project,
        mode: Mode.RemoteOfrep, disableRemoteHealthCheck: true, disableSse: true,
        ...(key === 'checkout' || !sharedBridge ? { guanceRum } : {}),
        transport: { async fetch() { return Response.json({ metadata: { revision: 1 },
          flags: [{ key, value: 'new', variant: 'B', reason: 'STATIC' }] }); } },
      }) }));
      try {
        await OpenFeature.setProviderAndWait('store', new MultiProvider(children, new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
        const client = OpenFeature.getClient('store');
        assert.equal(client.getStringDetails('checkout', '').variant, 'B');
        assert.equal(client.getStringDetails('price', '').variant, 'B');
        client.track('paid');
        const payment = rum.actions.at(-1)!;
        assert.equal(payment.name, 'gfeature_tracking');
        assert.equal(payment.context.gfeature_project, project);
        assert.equal(payment.context.gfeature_flag_checkout_variant ?? null, null);
        assert.equal(payment.context.gfeature_flag_price_variant, 'B');
      } finally { await OpenFeature.clearProviders(); }
    });
  }
}

for (const rumOnPrimary of [true, false]) {
  for (const reverse of [true, false]) {
    test(`one RUM bridge attributes flags from both children (primary RUM: ${rumOnPrimary}, price first: ${reverse})`, async () => {
      const rum = new RumMock();
      const bridge = { client: rum, exposureFlags: { checkout: 'checkout', price: 'price' } };
      const config = { project: 'shop', environment: 'test', telemetry: { disabled: true } };
      const primary = new GFeatureWebProvider({ ...config, initialSnapshot: checkoutSnapshot('shop', 'A'),
        ...(rumOnPrimary ? { guanceRum: bridge } : {}) });
      let revision = 1;
      const backup = new GFeatureWebProvider({ ...config, mode: Mode.RemoteOfrep, endpoint: 'https://flags.test',
        disableRemoteHealthCheck: true, disableSse: true, ...(rumOnPrimary ? {} : { guanceRum: bridge }),
        transport: { async fetch() { return Response.json({ metadata: { revision },
          flags: [{ key: 'price', value: 'new', variant: 'B', reason: 'SPLIT' }] }); } } });
      try {
        await OpenFeature.setProviderAndWait('store', new MultiProvider([{ provider: primary }, { provider: backup }],
          new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
        const client = OpenFeature.getClient('store');
        const keys = reverse ? ['price', 'checkout'] : ['checkout', 'price'];
        for (const key of keys) {
          for (let i = 0; i < 2; i++) assert.equal(client.getStringDetails(key, '').variant, key === 'price' ? 'B' : 'A');
        }
        client.track('paid');
        assert.deepEqual(rum.actions.map(a => a.name), ['gfeature_flag_exposure', 'gfeature_flag_exposure', 'gfeature_tracking']);
        const fields = () => {
          const action = rum.actions.at(-1)!.context;
          return [action.gfeature_snapshot_revision, action.gfeature_flag_checkout_variant ?? null, action.gfeature_flag_price_variant ?? null];
        };
        assert.deepEqual(fields(), [1, 'A', 'B']);
        revision++;
        await backup.refresh();
        client.track('paid');
        assert.deepEqual(fields(), [1, 'A', null]);
        assert.equal(client.getStringDetails('price', '').variant, 'B');
        client.track('paid');
        assert.deepEqual(fields(), [2, null, 'B']);
      } finally { await OpenFeature.clearProviders(); }
    });
  }
}

for (const scenario of ['one bridge', 'two projects', 'two revisions']) {
  test(`payment follows the last evaluated flag across children with ${scenario}`, async () => {
    const rum = new RumMock(), handled: string[] = [];
    const guanceRum = { client: rum, exposureFlags: { checkout: 'checkout', price: 'price' } };
    const project = scenario === 'two revisions' ? 'shop' : 'offers';
    const revision = scenario === 'two revisions' ? 2 : 1;
    const snapshot = checkoutSnapshot(project, 'B');
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const meterProvider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter })] });
    const primary = shopProvider(rum, 'A', { guanceRum, telemetry: { meterProvider },
      trackingHandler: () => { handled.push('checkout'); } });
    const backup = new GFeatureWebProvider({ project, environment: 'test', telemetry: { meterProvider },
      ...(scenario === 'one bridge' ? {} : { guanceRum }), trackingHandler: () => { handled.push('price'); },
      initialSnapshot: { ...snapshot, revision, flags: { price: { ...snapshot.flags.checkout, key: 'price' } } } });
    try {
      await OpenFeature.setProviderAndWait('store', new MultiProvider([{ provider: primary }, { provider: backup }],
        new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
      const client = OpenFeature.getClient('store');
      for (const key of ['checkout', 'price', 'checkout']) {
        const checkout = key === 'checkout';
        assert.equal(client.getStringDetails(key, '').variant, checkout ? 'A' : 'B');
        client.track('paid');
        const action = rum.actions.at(-1)!.context;
        assert.deepEqual([action.gfeature_project, action.gfeature_snapshot_revision,
          action.gfeature_flag_checkout_variant ?? null, action.gfeature_flag_price_variant ?? null],
          checkout ? ['shop', 1, 'A', null] : [project, revision, null, 'B']);
      }
      assert.equal(rum.actions.filter(a => a.name === 'gfeature_flag_exposure').length, 2);
      await OpenFeature.clearProviders();
      assert.deepEqual(handled, ['checkout', 'price', 'checkout']);
      await meterProvider.forceFlush();
      const counts = exporter.getMetrics().flatMap(r => r.scopeMetrics.flatMap(s => s.metrics))
        .filter(metric => metric.descriptor.name === 'gfeature.tracking.events')
        .flatMap(metric => metric.dataPoints.map(point => [point.attributes['gfeature.project'], point.value]));
      assert.deepEqual(Object.fromEntries(counts), project === 'shop' ? { shop: 3 } : { shop: 2, offers: 1 });
    } finally { await OpenFeature.clearProviders(); await meterProvider.shutdown(); }
  });
}

test('a shared RUM alias follows its own last evaluation across children', async () => {
  const rum = new RumMock();
  const snapshot = checkoutSnapshot('shop', 'A');
  const flag = snapshot.flags.checkout;
  const primary = shopProvider(rum, 'A', {
    initialSnapshot: { ...snapshot, flags: { checkout: flag, banner: { ...flag, key: 'banner' } } },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout', banner: 'banner' } },
  });
  const backup = shopProvider(rum, 'B', {
    initialSnapshot: { ...snapshot, flags: { legacy: { ...checkoutSnapshot('shop', 'B').flags.checkout, key: 'legacy' } } },
    guanceRum: { client: rum, exposureFlags: { legacy: 'checkout' } },
  });
  try {
    await OpenFeature.setProviderAndWait('store', new MultiProvider([{ provider: primary }, { provider: backup }],
      new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
    const client = OpenFeature.getClient('store');
    for (const [key, variant, checkout] of [
      ['checkout', 'A', 'A'], ['legacy', 'B', 'B'], ['banner', 'A', 'B'], ['checkout', 'A', 'A'],
    ] as const) {
      assert.equal(client.getStringDetails(key, '').variant, variant);
      client.track('paid');
      assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, checkout, key);
    }
    assert.equal(rum.actions.filter(a => a.name === 'gfeature_flag_exposure').length, 3);
    assert.equal(rum.actions.filter(a => a.name === 'gfeature_tracking').length, 4);
  } finally { await OpenFeature.clearProviders(); }
});

for (const retiring of ['desk', 'phone']) {
  test(`retiring ${retiring} preserves the remaining domain's shared RUM context`, async () => {
    const rum = new RumMock();
    const context = { targetingKey: 'buyer' };
    const common = () => Object.fromEntries([...rum.context].filter(([key]) => !key.startsWith('gfeature_flag_')));
    try {
      await OpenFeature.setProviderAndWait('desk', shopProvider(rum, 'A', { project: 'desktop' }), context);
      const desktop = common();
      await OpenFeature.setProviderAndWait('phone', shopProvider(rum, 'B', { project: 'mobile' }), context);
      const mobile = common();
      assert.equal(Object.keys(desktop).length, 5);
      assert.equal(mobile.gfeature_project, 'mobile');
      const kept = OpenFeature.getClient(retiring === 'desk' ? 'phone' : 'desk');
      const variant = kept.getStringDetails('checkout', '').variant;
      await OpenFeature.setProviderAndWait(retiring, new InMemoryProvider({}), context);
      assert.deepEqual(common(), retiring === 'desk' ? mobile : desktop);
      assert.equal(rum.context.get('gfeature_flag_checkout_variant'), variant);
      kept.track('paid');
      assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, variant);
      await OpenFeature.close();
      assert.equal(rum.context.size, 0);
    } finally { await OpenFeature.close(); }
  });
}

test('payments keep the evaluating root when standalone and composite domains reuse the same child', async () => {
  const rum = new RumMock();
  const primary = shopProvider(rum, 'A'), backup = shopProvider(rum, 'B');
  const entries = [{ provider: primary }, { provider: backup }];
  try {
    const context = { targetingKey: 'buyer' };
    await OpenFeature.setProviderAndWait('site', new MultiProvider(entries, new FirstSuccessfulStrategy()), context);
    await OpenFeature.setProviderAndWait('phone', backup, context);
    await OpenFeature.setProviderAndWait('compare', new MultiProvider(entries, new ComparisonStrategy(backup)), context);
    const clients = ['site', 'phone', 'compare'].map(domain => OpenFeature.getClient(domain));
    assert.deepEqual(clients.map(c => c.getStringDetails('checkout', '').variant), ['A', 'B', 'B']);
    for (const client of clients) client.track('paid');
    assert.deepEqual(rum.actions.filter(a => a.name === 'gfeature_tracking')
      .map(a => a.context.gfeature_flag_checkout_variant), ['A', 'B', 'B']);
  } finally { await OpenFeature.close(); }
});

test('a 503 on the primary still delivers the new context to the remote backup', async () => {
  const rum = new RumMock(), backupUsers: string[] = [];
  const primary = remoteCheckout(rum, user => user === 'next' ? 503 : 'A');
  const backup = remoteCheckout(rum, user => { backupUsers.push(user); return user === 'next' ? 'B' : 'A'; });
  try {
    await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: primary }, { provider: backup }],
      new FirstSuccessfulStrategy()), { targetingKey: 'first' });
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', '').variant, 'A');
    await OpenFeature.setContext({ targetingKey: 'next' });
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    await backup.refresh();
    client.track('paid');
    assert.deepEqual(backupUsers, ['first', 'next', 'next']);
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
  } finally { await OpenFeature.close(); }
});

test('binding a second remote domain waits for its initial bulk evaluation', async () => {
  const rum = new RumMock(), users: string[] = [];
  const remote = remoteCheckout(rum, user => { users.push(user); return user === 'desk' ? 'A' : 'B'; });
  try {
    await OpenFeature.setProviderAndWait('site', remote, { targetingKey: 'desk' });
    await OpenFeature.setProviderAndWait('phone', remote, { targetingKey: 'mobile' });
    const site = OpenFeature.getClient('site'), phone = OpenFeature.getClient('phone');
    assert.deepEqual([site, phone].map(c => c.getStringDetails('checkout', '').variant), ['A', 'B']);
    assert.deepEqual(users, ['desk', 'mobile']);
    await remote.refresh();
    assert.deepEqual(users, ['desk', 'mobile', 'desk', 'mobile']);
  } finally { await OpenFeature.close(); }
});

test('a reporting child sends the fallback assignment with its original project and revision', async () => {
  const rum = new RumMock(), primarySnapshot = checkoutSnapshot('shop-old', 'A');
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter })] });
  const handled: string[] = [];
  const primary = shopProvider(rum, 'A', { project: 'shop-old', telemetry: { meterProvider },
    trackingHandler: event => { handled.push(event.name); },
    initialSnapshot: { ...primarySnapshot, flags: { banner: { ...primarySnapshot.flags.checkout, key: 'banner' } } } });
  const backup = shopProvider(rum, 'B', { project: 'shop-new', telemetry: { meterProvider }, initialSnapshot: { ...checkoutSnapshot('shop-new', 'B'), revision: 2 },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' }, trackEvents: false } });
  try {
    await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: primary }, { provider: backup }],
      new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    client.track('paid');
    assert.deepEqual(rum.actions.map(a =>
      [a.name, a.context.gfeature_project, a.context.gfeature_snapshot_revision, a.context.gfeature_flag_checkout_variant]),
      [['gfeature_flag_exposure', 'shop-new', 2, 'B'], ['gfeature_tracking', 'shop-new', 2, 'B']]);
    await OpenFeature.close();
    assert.deepEqual(handled, ['paid']);
    await meterProvider.forceFlush();
    const counts = exporter.getMetrics().flatMap(item => item.scopeMetrics.flatMap(scope => scope.metrics))
      .filter(metric => metric.descriptor.name === 'gfeature.tracking.events')
      .flatMap(metric => metric.dataPoints.map(point => [point.attributes['gfeature.project'], point.value]));
    assert.deepEqual(counts, [['shop-new', 1]]);
  } finally { await OpenFeature.close(); await meterProvider.shutdown(); }
});

test('a composite calls the configured payment handler once with exposures disabled', async () => {
  const rum = new RumMock(), handled: string[] = [];
  const primary = shopProvider(rum, 'A', { guanceRum: { client: rum } });
  const backup = shopProvider(rum, 'B', { guanceRum: { client: rum },
    trackingHandler: event => { handled.push(event.name); } });
  try {
    await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: primary }, { provider: backup }],
      new ComparisonStrategy(backup)), { targetingKey: 'buyer' });
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    client.track('paid');
    await OpenFeature.close();
    assert.deepEqual(handled, ['paid']);
    assert.deepEqual(rum.actions.map(a => a.name), ['gfeature_tracking']);
  } finally { await OpenFeature.close(); }
});

test('the strategy result is available to synchronous Ready listeners', async () => {
  const rum = new RumMock(), primary = shopProvider(rum, 'A'), backup = shopProvider(rum, 'B');
  const onReady = () => {
    const client = OpenFeature.getClient('shop-ready');
    client.getStringDetails('checkout', '');
    client.track('paid');
  };
  try {
    OpenFeature.getClient('shop-ready').addHandler(ProviderEvents.Ready, onReady);
    await OpenFeature.setProviderAndWait('shop-ready', new MultiProvider([{ provider: primary }, { provider: backup }],
      new ComparisonStrategy(backup)), { targetingKey: 'buyer' });
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]),
      [['gfeature_flag_exposure', 'B'], ['gfeature_tracking', 'B']]);
  } finally {
    OpenFeature.getClient('shop-ready').removeHandler(ProviderEvents.Ready, onReady);
    await OpenFeature.close();
  }
});

test('local DEFAULT and OFREP STATIC for the same control deduplicate across failover', async () => {
  const rum = new RumMock(), snapshot = checkoutSnapshot('shop', 'B');
  let healthy = true;
  const primary = shopProvider(rum, 'B', { endpoint: 'https://flags.test', disableSse: true, maxStaleMs: 1,
    initialSnapshot: { ...snapshot, etag: 'snapshot-1', flags: { checkout: { ...snapshot.flags.checkout, rules: [] } } },
    transport: { fetch: async () => new Response(null, { status: healthy ? 304 : 503 }) } });
  const backup = remoteCheckout(rum, () => 'A', 'STATIC');
  try {
    await OpenFeature.setProviderAndWait(new MultiProvider([{ provider: primary }, { provider: backup }],
      new FirstSuccessfulStrategy()), { targetingKey: 'buyer' });
    const client = OpenFeature.getClient();
    assert.equal(client.getStringDetails('checkout', '').reason, 'DEFAULT');
    healthy = false;
    await assert.rejects(primary.refresh());
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(client.getStringDetails('checkout', '').reason, 'STATIC');
    client.track('paid');
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]),
      [['gfeature_flag_exposure', 'A'], ['gfeature_tracking', 'A']]);
  } finally { await OpenFeature.close(); }
});

test('standalone and composite bindings share dedup for the same experiment exposure', async () => {
  const rum = new RumMock(), primary = shopProvider(rum, 'B'), backup = shopProvider(rum, 'B');
  try {
    const context = { targetingKey: 'buyer' };
    await OpenFeature.setProviderAndWait('one', primary, context);
    assert.equal(OpenFeature.getClient('one').getStringDetails('checkout', '').variant, 'B');
    await OpenFeature.setProviderAndWait('two', new MultiProvider([{ provider: primary }, { provider: backup }]), context);
    assert.equal(OpenFeature.getClient('two').getStringDetails('checkout', '').variant, 'B');
    OpenFeature.getClient('two').track('paid');
    assert.deepEqual(rum.actions.map(a => a.name), ['gfeature_flag_exposure', 'gfeature_tracking']);
    assert.equal(rum.actions[1]?.context.gfeature_flag_checkout_variant, 'B');
  } finally { await OpenFeature.close(); }
});

test('an exposure masks RUM global flags owned by a different project and user', async () => {
  const rum = new RumMock(), snapshot = checkoutSnapshot('catalog', 'A');
  const catalog = shopProvider(rum, 'A', { project: 'catalog',
    initialSnapshot: { ...snapshot, flags: { banner: { ...snapshot.flags.checkout, key: 'banner' } } },
    guanceRum: { client: rum, exposureFlags: { banner: 'banner' } } });
  try {
    await OpenFeature.setProviderAndWait('catalog', catalog, { targetingKey: 'alice' });
    await OpenFeature.setProviderAndWait('store', shopProvider(rum, 'B'), { targetingKey: 'bob' });
    OpenFeature.getClient('catalog').getStringValue('banner', '');
    OpenFeature.getClient('store').getStringValue('checkout', '');
    assert.deepEqual(rum.actions.map(a => [a.context.gfeature_flag_banner_variant, a.context.gfeature_variant]),
      [['A', 'A'], [null, 'B']]);
  } finally { await OpenFeature.close(); }
});

for (const namedBindings of [true, false]) {
  test(`identical contexts keep each domain's displayed group (named bindings: ${namedBindings})`, async () => {
    const rum = new RumMock(), context = { targetingKey: 'buyer' };
    let group: 'A' | 'B' = 'B';
    const provider = remoteCheckout(rum, () => group);
    const desktop = OpenFeature.getClient('cart-desktop'), mobile = OpenFeature.getClient('cart-mobile');
    try {
      await OpenFeature.setProviderAndWait(provider, context);
      if (namedBindings) {
        await OpenFeature.setProviderAndWait('cart-desktop', provider, context);
        await OpenFeature.setProviderAndWait('cart-mobile', provider, context);
      }
      assert.equal(desktop.getStringDetails('checkout', '').variant, 'B');
      group = 'A'; // A time-window boundary can change OFREP results within one revision.
      await provider.refresh();
      assert.equal(mobile.getStringDetails('checkout', '').variant, 'A');
      desktop.track('paid');
      mobile.track('paid');
      assert.deepEqual(rum.actions.map(action => [action.name, action.context.gfeature_flag_checkout_variant]), [
        ['gfeature_flag_exposure', 'B'], ['gfeature_flag_exposure', 'A'], ['gfeature_tracking', 'B'], ['gfeature_tracking', 'A'],
      ]);
    } finally { await OpenFeature.clearProviders(); }
  });
}

test('replacing a composite closes only children whose final binding was removed', async () => {
  const rum = new RumMock(), context = { targetingKey: 'buyer' };
  const primary = shopProvider(rum, 'A'), shared = shopProvider(rum, 'B');
  try {
    await OpenFeature.setProviderAndWait('store', new MultiProvider([{ provider: primary }, { provider: shared }]), context);
    await OpenFeature.setProviderAndWait('phone', shared, context);
    const phone = OpenFeature.getClient('phone');
    assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
    phone.track('paid');
    await OpenFeature.setProviderAndWait('store', shopProvider(rum, 'A'), context);
    assert.equal(OpenFeature.getProvider('phone'), shared);
    assert.equal(primary.diagnostics().state, 'NOT_READY');
    assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
    phone.track('paid');
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]), [
      ['gfeature_flag_exposure', 'B'], ['gfeature_tracking', 'B'], ['gfeature_tracking', 'B'],
    ]);
  } finally { await OpenFeature.clearProviders(); }
  assert.equal(shared.diagnostics().state, 'NOT_READY');
});

test('a named binding to the default remote provider reconciles each new user', async () => {
  const rum = new RumMock(), users: string[] = [];
  const provider = remoteCheckout(rum, user => { users.push(user); return user === 'mobile' ? 'B' : 'A'; });
  try {
    await OpenFeature.setProviderAndWait(provider, { targetingKey: 'desk' });
    await OpenFeature.setProviderAndWait('app', provider, { targetingKey: 'mobile' });
    const app = OpenFeature.getClient('app');
    assert.equal(app.getStringDetails('checkout', '').variant, 'B');
    await OpenFeature.setContext('app', { targetingKey: 'other' });
    assert.equal(app.getStringDetails('checkout', '').variant, 'A');
    await provider.refresh();
    assert.deepEqual(users, ['desk', 'mobile', 'other', 'desk', 'other']);
    app.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'A');
    await OpenFeature.setProviderAndWait(shopProvider(rum, 'B'));
    assert.equal(OpenFeature.getProvider('app'), provider);
    assert.equal(app.getStringDetails('checkout', '').variant, 'A');
  } finally { await OpenFeature.clearProviders(); }
});

test('Ready waits for the second domain cache and fires once with attributable payments', async () => {
  const rum = new RumMock(), seen: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const provider = remoteCheckout(rum, async user => {
    if (user === 'mobile') await blocked;
    return user === 'mobile' ? 'B' : 'A';
  });
  const app = OpenFeature.getClient('ready-mobile');
  const onReady = () => { seen.push(app.getStringValue('checkout', 'fallback')); app.track('paid'); };
  try {
    await OpenFeature.setProviderAndWait('ready-desk', provider, { targetingKey: 'desk' });
    app.addHandler(ProviderEvents.Ready, onReady);
    const context = { targetingKey: 'mobile' };
    const binding = OpenFeature.setProviderAndWait('ready-mobile', provider, context);
    let secondFinished = false;
    const second = OpenFeature.setProviderAndWait('ready-mobile', provider, context).then(() => {
      secondFinished = true;
      assert.equal(app.providerStatus, 'READY');
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(seen, []);
    assert.equal(secondFinished, false);
    release();
    await Promise.all([binding, second]);
    assert.deepEqual(seen, ['B']);
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_flag_checkout_variant]), [
      ['gfeature_flag_exposure', 'B'], ['gfeature_tracking', 'B'],
    ]);
  } finally {
    release();
    app.removeHandler(ProviderEvents.Ready, onReady);
    await OpenFeature.clearProviders();
  }
});

test('an implicit remote domain loads its own user and continues following the default', async () => {
  const rum = new RumMock(), requested: string[] = [];
  const first = remoteCheckout(rum, user => { requested.push(user); return user === 'phone' ? 'B' : 'A'; });
  try {
    await OpenFeature.setProviderAndWait(first, { targetingKey: 'desk' });
    const phone = OpenFeature.getClient('phone'), desk = OpenFeature.getClient();
    await OpenFeature.setContext('phone', { targetingKey: 'phone' });
    assert.deepEqual(requested, ['desk', 'phone']);
    assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
    assert.equal(desk.getStringDetails('checkout', '').variant, 'A');
    const replacement = remoteCheckout(rum, user => user === 'phone' ? 'A' : 'B');
    await OpenFeature.setProviderAndWait(replacement);
    assert.equal(OpenFeature.getProvider('phone'), replacement);
    assert.equal(phone.getStringDetails('checkout', '').variant, 'A');
    await OpenFeature.clearContext('phone');
    assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
  } finally { await OpenFeature.clearProviders(); }
});

test('a retired domain drops its cache and previous payment assignment', async () => {
  const rum = new RumMock(), requested: string[] = [];
  let phoneGroup: 'A' | 'B' = 'B';
  const shared = remoteCheckout(rum, user => { requested.push(user); return user === 'phone' ? phoneGroup : 'A'; });
  const context = { targetingKey: 'phone' };
  try {
    await OpenFeature.setProviderAndWait('desk', shared, { targetingKey: 'desk' });
    await OpenFeature.setProviderAndWait('phone', shared, context);
    const phone = OpenFeature.getClient('phone');
    assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
    await OpenFeature.setProviderAndWait('phone', shopProvider(rum, 'A'), context);
    phoneGroup = 'A';
    await shared.refresh();
    assert.deepEqual(requested, ['desk', 'phone', 'desk']);
    await OpenFeature.setProviderAndWait('phone', shared, context);
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant ?? null, null);
    assert.equal(phone.getStringDetails('checkout', '').variant, 'A');
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'A');
    assert.deepEqual(requested, ['desk', 'phone', 'desk', 'phone']);
  } finally { await OpenFeature.clearProviders(); }
});

test('FirstSuccessful reconciles with a healthy backup and reports failure when both fail', async () => {
  const rum = new RumMock();
  let primaryHealthy = false;
  const primary = remoteCheckout(rum, user => user === 'old' || primaryHealthy ? 'A' : 503);
  const backup = remoteCheckout(rum, user => user === 'unavailable' ? 503 : 'B');
  const app = OpenFeature.getClient('checkout');
  const errors: string[] = [], groups: string[] = [];
  const changed = () => { groups.push(app.getStringDetails('checkout', '').variant ?? 'fallback'); };
  const error = () => { errors.push('error'); };
  try {
    await OpenFeature.setProviderAndWait('checkout', new MultiProvider([{ provider: primary }, { provider: backup }],
      new FirstSuccessfulStrategy()), { targetingKey: 'old' });
    app.addHandler(ProviderEvents.ContextChanged, changed);
    app.addHandler(ProviderEvents.Error, error);
    await OpenFeature.setContext('checkout', { targetingKey: 'new' });
    assert.deepEqual(groups, ['B']);
    assert.deepEqual(errors, []);
    assert.equal(app.providerStatus, 'READY');
    app.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
    primaryHealthy = true;
    await primary.refresh();
    assert.equal(app.getStringDetails('checkout', '').variant, 'A');
    assert.equal(app.providerStatus, 'READY');
    primaryHealthy = false;
    await OpenFeature.setContext('checkout', { targetingKey: 'unavailable' });
    assert.equal(app.providerStatus, 'ERROR');
    assert.equal(errors.length, 1);
  } finally {
    app.removeHandler(ProviderEvents.ContextChanged, changed);
    app.removeHandler(ProviderEvents.Error, error);
    await OpenFeature.clearProviders();
  }
});

test('remote events and RUM freshness belong to the affected domain', async () => {
  const rum = new RumMock();
  let phone: 'A' | 'B' | 503 = 'B';
  const shared = remoteCheckout(rum, user => user === 'desk' ? 'A' : phone);
  const desk = OpenFeature.getClient('desk'), mobile = OpenFeature.getClient('mobile');
  const events: string[] = [];
  const wrongDomain = () => { events.push('desk'); };
  try {
    await OpenFeature.setProviderAndWait('desk', shared, { targetingKey: 'desk' });
    await OpenFeature.setProviderAndWait('mobile', shared, { targetingKey: 'phone' });
    for (const type of [ProviderEvents.ConfigurationChanged, ProviderEvents.Error, ProviderEvents.Stale]) desk.addHandler(type, wrongDomain);
    phone = 'A';
    await shared.refresh();
    phone = 503;
    await assert.rejects(shared.refresh());
    for (const client of [desk, mobile]) {
      client.getStringValue('checkout', '');
      client.track('paid');
    }
    assert.deepEqual(rum.actions.map(a => a.context.gfeature_provider_state), ['READY', 'READY', 'STALE', 'STALE']);
    await OpenFeature.setContext('mobile', { targetingKey: 'unknown' });
    assert.equal(desk.providerStatus, 'READY');
    assert.equal(mobile.providerStatus, 'ERROR');
    assert.deepEqual(events, []);
  } finally {
    for (const type of [ProviderEvents.ConfigurationChanged, ProviderEvents.Error, ProviderEvents.Stale]) desk.removeHandler(type, wrongDomain);
    await OpenFeature.clearProviders();
  }
});

test('an explicit third-party domain keeps its provider when the default is replaced', async () => {
  const original = new InMemoryProvider({});
  try {
    await OpenFeature.setProviderAndWait('external', original);
    await OpenFeature.setProviderAndWait(original);
    await OpenFeature.setContext('external', { targetingKey: 'buyer' });
    await OpenFeature.setProviderAndWait(shopProvider(new RumMock(), 'B'));
    assert.equal(OpenFeature.getProvider('external'), original);
  } finally { await OpenFeature.clearProviders(); }
});

for (const transition of ['switch user', 'rebind default']) {
  test(`implicit domain forgets the previous payment assignment after ${transition}`, async () => {
    const rum = new RumMock(), buyer = { targetingKey: 'buyer' };
    let group: 'A' | 'B' = 'B';
    const old = remoteCheckout(rum, user => user === 'buyer' ? group : 'A');
    const phone = OpenFeature.getClient('phone');
    try {
      await OpenFeature.setProviderAndWait(old, buyer);
      await OpenFeature.setProviderAndWait('anchor', old, { targetingKey: 'anchor' });
      assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
      if (transition === 'switch user') await OpenFeature.setContext('phone', { targetingKey: 'other' });
      else await OpenFeature.setProviderAndWait(shopProvider(rum, 'A'), buyer);
      assert.equal(phone.getStringDetails('checkout', '').variant, 'A');
      group = 'A';
      if (transition === 'switch user') await OpenFeature.setContext('phone', buyer);
      else await OpenFeature.setProviderAndWait(old, buyer);
      phone.track('paid');
      assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant ?? null, null);
      assert.equal(phone.getStringDetails('checkout', '').variant, 'A');
      phone.track('paid');
      assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'A');
    } finally { await OpenFeature.clearProviders(); }
  });
}

for (const first of ['healthy', 'down']) {
  test(`concurrent remote bindings isolate a 503 when ${first} starts first`, async () => {
    const rum = new RumMock();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const provider = remoteCheckout(rum, async user => { await gate; return user === 'healthy' ? 'A' : 503; });
    const bind = (user: string) => OpenFeature.setProviderAndWait(user, provider, { targetingKey: user });
    try {
      const bindings = first === 'healthy' ? [bind('healthy'), bind('down')] : [bind('down'), bind('healthy')];
      release();
      const results = await Promise.allSettled(bindings);
      assert.deepEqual(results.map(r => r.status), first === 'healthy' ? ['fulfilled', 'rejected'] : ['rejected', 'fulfilled']);
      const client = OpenFeature.getClient('healthy');
      assert.equal(client.getStringDetails('checkout', '').variant, 'A');
      client.track('paid');
      assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'A');
    } finally { release(); await OpenFeature.clearProviders(); }
  });
}

test('FirstSuccessful binds cold and reused domains to a healthy backup', async () => {
  const rum = new RumMock();
  const root = new MultiProvider([{ provider: remoteCheckout(rum, () => 503) },
    { provider: remoteCheckout(rum, user => user === 'down' ? 503 : 'B') }], new FirstSuccessfulStrategy());
  try {
    for (const domain of ['desk', 'phone']) {
      await OpenFeature.setProviderAndWait(domain, root, { targetingKey: domain });
      const client = OpenFeature.getClient(domain);
      assert.equal(client.providerStatus, 'READY');
      assert.equal(client.getStringDetails('checkout', '').variant, 'B');
      client.track('paid');
      assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
    }
    await assert.rejects(OpenFeature.setProviderAndWait('down', root, { targetingKey: 'down' }));
  } finally { await OpenFeature.clearProviders(); }
});

test('retiring a composite leaves a separately bound third-party child open', async () => {
  let closes = 0;
  class SharedProvider extends InMemoryProvider { async onClose() { closes++; } }
  const shared = new SharedProvider({});
  try {
    await OpenFeature.setProviderAndWait('phone', shared);
    await OpenFeature.setProviderAndWait('desk', new MultiProvider([{ provider: shopProvider(new RumMock(), 'A') }, { provider: shared }]));
    await OpenFeature.setProviderAndWait('desk', shopProvider(new RumMock(), 'A'));
    assert.equal(closes, 0);
    assert.equal(OpenFeature.getProvider('phone'), shared);
  } finally { await OpenFeature.clearProviders(); }
  assert.equal(closes, 1);
});

test('implicit domain receives the first completed login and ignores events from a retired default', async () => {
  const rum = new RumMock(), phone = OpenFeature.getClient('phone');
  let first: 'A' | 'B' = 'A';
  const old = remoteCheckout(rum, user => user === 'first' ? first : 'B');
  const groups: string[] = [], changes: string[] = [];
  const changed = () => { groups.push(phone.getStringDetails('checkout', '').variant!); };
  const refreshed = () => { changes.push('refresh'); };
  try {
    await OpenFeature.setProviderAndWait(old, { targetingKey: 'first' });
    phone.addHandler(ProviderEvents.ContextChanged, changed);
    phone.addHandler(ProviderEvents.ConfigurationChanged, refreshed);
    await OpenFeature.setContext('phone', { targetingKey: 'second' });
    assert.deepEqual(groups, ['B']);
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
    await OpenFeature.setProviderAndWait('phone', shopProvider(rum, 'B'));
    changes.length = 0;
    first = 'B';
    await old.refresh();
    assert.deepEqual(changes, []);
  } finally {
    phone.removeHandler(ProviderEvents.ContextChanged, changed);
    phone.removeHandler(ProviderEvents.ConfigurationChanged, refreshed);
    await OpenFeature.clearProviders();
  }
});

test('each domain on a shared composite sees its own stale and recovery transitions', async () => {
  const rum = new RumMock();
  let down = false;
  const make = () => remoteCheckout(rum, () => down ? 503 : 'B');
  const primary = make(), backup = make();
  const root = new MultiProvider([{ provider: primary }, { provider: backup }], new FirstSuccessfulStrategy());
  const observed: string[] = [];
  const clients = ['desk', 'phone'].map(d => OpenFeature.getClient(d));
  const subscriptions = new AbortController();
  try {
    for (const client of clients) {
      const domain = client.metadata.domain!;
      await OpenFeature.setProviderAndWait(domain, root, { targetingKey: domain });
      for (const event of [ProviderEvents.Stale, ProviderEvents.Ready]) {
        client.addHandler(event, () => { observed.push(domain + ':' + event); }, { signal: subscriptions.signal });
      }
    }
    observed.length = 0;
    down = true;
    await Promise.allSettled([primary.refresh(), backup.refresh()]);
    for (const c of clients) assert.equal(c.providerStatus, 'STALE');
    down = false;
    await Promise.all([primary.refresh(), backup.refresh()]);
    for (const c of clients) assert.equal(c.providerStatus, 'READY');
    assert.deepEqual(observed.sort(), ['desk:PROVIDER_READY', 'desk:PROVIDER_STALE', 'phone:PROVIDER_READY', 'phone:PROVIDER_STALE']);
  } finally { subscriptions.abort(); await OpenFeature.clearProviders(); }
});

test('overlapping first logins on an inherited domain keep the latest user', async () => {
  const rum = new RumMock();
  const provider = remoteCheckout(rum, user => user === 'last' ? 'B' : 'A');
  try {
    await OpenFeature.setProviderAndWait(provider, { targetingKey: 'guest' });
    const first = OpenFeature.setContext('phone', { targetingKey: 'first' });
    const last = OpenFeature.setContext('phone', { targetingKey: 'last' });
    await Promise.all([first, last]);
    assert.equal(OpenFeature.getContext('phone').targetingKey, 'last');
    const client = OpenFeature.getClient('phone');
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    client.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
  } finally { await OpenFeature.clearProviders(); }
});

function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

test('a rapid round trip through another user drops the old backup assignment', async () => {
  const rum = new RumMock(), entered = latch(), release = latch();
  let block = false, recovered = false;
  const primary = remoteCheckout(rum, async user => {
    if (block && user === 'v') { entered.open(); await release.wait; }
    return user === 'u' && !recovered ? 503 : 'A';
  });
  const backup = remoteCheckout(rum, user => user === 'u' ? 'B' : 'A');
  const root = new MultiProvider([{ provider: primary }, { provider: backup }], new FirstSuccessfulStrategy());
  const phone = OpenFeature.getClient('phone');
  try {
    await OpenFeature.setProviderAndWait('desk', root, { targetingKey: 'v' });
    await OpenFeature.setProviderAndWait('phone', root, { targetingKey: 'u' });
    assert.equal(phone.getStringDetails('checkout', '').variant, 'B');
    block = true;
    const leaving = OpenFeature.setContext('phone', { targetingKey: 'v' });
    await entered.wait;
    assert.equal(phone.getStringDetails('checkout', '').variant, 'A');
    recovered = true;
    const returning = OpenFeature.setContext('phone', { targetingKey: 'u' });
    release.open();
    await Promise.all([leaving, returning]);
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant ?? null, null);
    assert.equal(phone.getStringDetails('checkout', '').variant, 'A');
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'A');
  } finally { release.open(); await OpenFeature.clearProviders(); }
});

test('a cold primary reports its backup exposure and payment, then recovers by polling', async () => {
  const rum = new RumMock(), retried = latch(), calls: string[] = [];
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter })] });
  let healthy = false;
  const primary = remoteCheckout(rum, () => {
    if (healthy) retried.open();
    return healthy ? 'A' : 503;
  }, 'SPLIT', { telemetry: { meterProvider }, refreshIntervalMs: 20, jitterRatio: 0, trackingHandler: e => { calls.push(e.targetingKey); } });
  const backup = new GFeatureWebProvider({ project: 'backup', environment: 'test', telemetry: { meterProvider }, initialSnapshot: checkoutSnapshot('backup', 'B') });
  const root = new MultiProvider([{ provider: primary }, { provider: backup }], new FirstSuccessfulStrategy());
  try {
    await OpenFeature.setProviderAndWait('phone', root, { targetingKey: 'buyer' });
    const client = OpenFeature.getClient('phone');
    for (let i = 0; i < 2; i++) assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    client.track('paid');
    await Promise.resolve();
    assert.deepEqual(calls, ['buyer']);
    assert.deepEqual(rum.actions.map(a => [a.name, a.context.gfeature_project, a.context.gfeature_flag_checkout_variant]),
      [['gfeature_flag_exposure', 'backup', 'B'], ['gfeature_tracking', 'backup', 'B']]);
    healthy = true;
    await retried.wait;
    await new Promise(resolve => setImmediate(resolve));
    client.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
    assert.equal(client.getStringDetails('checkout', '').variant, 'A');
    client.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'A');
    await OpenFeature.clearProviders();
    await meterProvider.forceFlush();
    const counts = exporter.getMetrics().flatMap(r => r.scopeMetrics.flatMap(s => s.metrics))
      .filter(m => m.descriptor.name === 'gfeature.tracking.events')
      .flatMap(m => m.dataPoints.map(p => [p.attributes['gfeature.project'], p.value]));
    assert.deepEqual(Object.fromEntries(counts), { backup: 2, shop: 1 });
    assert.deepEqual(calls, ['buyer', 'buyer', 'buyer']);
  } finally { await OpenFeature.clearProviders(); await meterProvider.shutdown(); }
});

test('an equal binding keeps the exposure, and a failed binding can retry the same context', async () => {
  const rum = new RumMock(), buyer = { targetingKey: 'buyer' };
  let attempts = 0;
  const provider = remoteCheckout(rum, () => ++attempts === 1 ? 503 : 'B');
  try {
    await assert.rejects(OpenFeature.setProviderAndWait('phone', provider, buyer));
    await OpenFeature.setProviderAndWait('phone', provider, buyer);
    const client = OpenFeature.getClient('phone');
    assert.equal(client.getStringDetails('checkout', '').variant, 'B');
    await OpenFeature.setProviderAndWait('phone', provider, { ...buyer });
    client.track('paid');
    assert.equal(attempts, 2);
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
  } finally { await OpenFeature.clearProviders(); }
});

test('a late lower revision cannot install into an independent binding', { timeout: 2500 }, async () => {
  const entered = latch(), release = latch();
  const provider = new GFeatureWebProvider({
    project: 'shop', environment: 'test', endpoint: 'https://flags.test',
    mode: Mode.RemoteOfrep, disableRemoteHealthCheck: true, disableSse: true,
    transport: { async fetch(_url, init) {
      const slow = JSON.parse(String(init.body)).context.targetingKey === 'slow';
      if (slow) { entered.open(); await release.wait; }
      const revision = slow ? 1 : 2, variant = slow ? 'B' : 'A';
      return Response.json({ metadata: { revision, etag: String(revision) },
        flags: [{ key: 'checkout', value: variant, variant, reason: 'SPLIT' }] });
    } },
  });
  try {
    const slow = OpenFeature.setProviderAndWait('desk', provider, { targetingKey: 'slow' });
    await entered.wait;
    await OpenFeature.setProviderAndWait('phone', provider, { targetingKey: 'fast' });
    assert.equal(OpenFeature.getClient('phone').getStringDetails('checkout', '').variant, 'A');
    release.open();
    await assert.rejects(slow, /revision regressed/);
    assert.equal(OpenFeature.getClient('desk').getStringDetails('checkout', 'fallback').value, 'fallback');
    assert.equal(provider.diagnostics().revision, 2);
    assert.equal(provider.diagnostics().etag, '2');
    await assert.rejects(provider.refresh(), /revision regressed/);
  } finally { release.open(); await OpenFeature.clearProviders(); }
});

test('late context failure leaves the latest user ready and delivers ContextChanged', async () => {
  const rum = new RumMock(), entered = latch(), release = latch(), live = new AbortController();
  class SlowBackup extends InMemoryProvider {
    async onContextChange(_previous: unknown, next: { targetingKey?: string }) {
      if (next.targetingKey === 'old') { entered.open(); await release.wait; throw Error('old request failed'); }
    }
  }
  const root = new MultiProvider([{ provider: remoteCheckout(rum, user => user === 'old' ? 503 : 'B') },
    { provider: new SlowBackup({}) }], new FirstSuccessfulStrategy());
  const phone = OpenFeature.getClient('phone'), events: string[] = [];
  try {
    await OpenFeature.setProviderAndWait('phone', root, { targetingKey: 'initial' });
    phone.addHandler(ProviderEvents.ContextChanged, () => { events.push(phone.getStringDetails('checkout', '').variant!); }, { signal: live.signal });
    phone.addHandler(ProviderEvents.Error, () => { events.push('error'); }, { signal: live.signal });
    const old = OpenFeature.setContext('phone', { targetingKey: 'old' });
    await entered.wait;
    await OpenFeature.setContext('phone', { targetingKey: 'new' });
    release.open();
    await old;
    assert.deepEqual(events, ['B']);
    assert.equal(phone.providerStatus, 'READY');
    phone.track('paid');
    assert.equal(rum.actions.at(-1)?.context.gfeature_flag_checkout_variant, 'B');
  } finally { release.open(); live.abort(); await OpenFeature.clearProviders(); }
});

test('a retired initialization cannot notify the replacement binding', async () => {
  const entered = latch(), release = latch(), live = new AbortController(), rum = new RumMock();
  const old = remoteCheckout(rum, async () => { entered.open(); await release.wait; return 'A' as const; });
  try {
    const pending = OpenFeature.setProviderAndWait('phone', old, { targetingKey: 'old' });
    await entered.wait;
    await OpenFeature.setProviderAndWait('phone', shopProvider(rum, 'B'), { targetingKey: 'new' });
    const late: string[] = [];
    for (const event of [ProviderEvents.Ready, ProviderEvents.Error]) {
      OpenFeature.getClient('phone').addHandler(event, () => { late.push(event); }, { signal: live.signal });
    }
    // Registering a Ready handler on an already-ready client invokes it immediately.
    late.length = 0;
    release.open(); await pending;
    assert.deepEqual(late, []);
  } finally { release.open(); live.abort(); await OpenFeature.clearProviders(); }
});

test('a reused composite initializes its third-party fallback for each domain', async () => {
  const loaded: string[] = [];
  class Backup extends InMemoryProvider {
    async initialize(context?: { targetingKey?: string }) {
      if (context?.targetingKey === 'down') throw Error('unavailable');
      loaded.push(context!.targetingKey!);
    }
  }
  const root = new MultiProvider([{ provider: remoteCheckout(new RumMock(), user => user === 'first' ? 'A' : 503) },
    { provider: new Backup({ checkout: { variants: { B: 'B' }, disabled: false, defaultVariant: 'B' } }) }], new FirstSuccessfulStrategy());
  try {
    await OpenFeature.setProviderAndWait('desk', root, { targetingKey: 'first' });
    await OpenFeature.setProviderAndWait('phone', root, { targetingKey: 'second' });
    assert.deepEqual(loaded, ['first', 'second']);
    assert.equal(OpenFeature.getClient('phone').getStringDetails('checkout', '').variant, 'B');
    await assert.rejects(OpenFeature.setProviderAndWait('tablet', root, { targetingKey: 'down' }));
  } finally { await OpenFeature.clearProviders(); }
});

test('replacing a standalone third-party binding leaves its composite fallback open', async () => {
  let closes = 0, payments = 0;
  class Backup extends InMemoryProvider {
    async onClose() { closes++; }
    track() { if (!closes) payments++; }
  }
  const shared = new Backup({ checkout: { variants: { B: 'B' }, disabled: false, defaultVariant: 'B' } });
  try {
    await OpenFeature.setProviderAndWait('phone', shared);
    await OpenFeature.setProviderAndWait('desk', new MultiProvider([{ provider: remoteCheckout(new RumMock(), () => 503) },
      { provider: shared }], new FirstSuccessfulStrategy()));
    await OpenFeature.setProviderAndWait('phone', shopProvider(new RumMock(), 'A'));
    assert.equal(closes, 0);
    const desk = OpenFeature.getClient('desk');
    assert.equal(desk.getStringDetails('checkout', '').variant, 'B');
    desk.track('paid');
    assert.equal(payments, 1);
  } finally { await OpenFeature.clearProviders(); }
  assert.equal(closes, 1);
});

test('evaluation metadata comes from the returned flag and extra metric dimensions are opt-in', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/evaluation-metadata/vectors.json', ROOT), 'utf8'));
  const snapshot = checkoutSnapshot('shop', 'B');
  const rum = new RumMock();
  const spanAttrs: Attributes[] = [];
  const tracer = new ProxyTracerProvider().getTracer('test');
  tracer.startSpan = name => {
    const span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    if (name === 'gfeature.evaluate') span.setAttributes = attrs => { spanAttrs.push(attrs); return span; };
    return span;
  };
  const longValue = 'é'.repeat(257);
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const meterProvider = new MeterProvider({ readers: [new PeriodicExportingMetricReader({ exporter })] });
  const provider = new GFeatureWebProvider({
    project: 'shop', environment: 'test', initialSnapshot: { ...snapshot, revision: 142, flags: {
      checkout: { ...snapshot.flags.checkout, metadata: { ...vector.metadata, long: longValue } },
    } },
    telemetry: { meterProvider, tracerProvider: { getTracer: () => tracer }, metricMetadataKeys: ['a.b', 'long'] },
    guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } },
  });
  try {
    await OpenFeature.setProviderAndWait('metadata', provider, { targetingKey: 'buyer' });
    const client = OpenFeature.getClient('metadata');
    assert.equal(client.getStringDetails('checkout', '').flagMetadata['gfeature.flag_version'], 'R4');
    const expected = { ...vector.additionalEventAttributes, gfeature_meta_long: longValue, gfeature_flag_version: 'R4', gfeature_snapshot_revision: 142 };
    for (const attrs of [spanAttrs[0]!, rum.evaluations[0]!, rum.actions[0]!.context]) {
      for (const [key, value] of Object.entries(expected)) assert.equal(attrs[key], value, key);
      assert.equal(Object.hasOwn(attrs, 'gfeature_revision'), false);
    }
    client.getStringValue('missing', '');
    assert.equal(Object.hasOwn(rum.evaluations[1]!, 'gfeature_flag_version'), false);
    await meterProvider.forceFlush();
    const measures = exporter.getMetrics().flatMap(r => r.scopeMetrics.flatMap(s => s.metrics));
    for (const name of ['gfeature.evaluations', 'gfeature.evaluation.duration']) {
      const point = measures.find(m => m.descriptor.name === name)?.dataPoints.find(p => p.attributes['gfeature.flag_key'] === 'checkout');
      assert.equal(point?.attributes.gfeature_flag_version, 'R4');
      assert.equal(point?.attributes.gfeature_snapshot_revision, 142);
      assert.equal(point?.attributes.gfeature_meta_a_2eb, false);
      assert.equal(point?.attributes.gfeature_meta_owner, undefined);
      assert.equal(point?.attributes.gfeature_meta_long, undefined);
      assert.equal(point?.attributes.gfeature_snapshot_age_ms, undefined);
    }
  } finally {
    await OpenFeature.clearProviders();
    await meterProvider.shutdown();
  }
});
