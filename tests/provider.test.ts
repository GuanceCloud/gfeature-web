import type { MeterProvider } from '@opentelemetry/api';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { withChecksum } from './checksum.js';
import {
  OpenFeature,
  ProviderEvents,
  ProviderStatus as OpenFeatureProviderStatus,
  type EventDetails,
  type Logger,
} from '@openfeature/web-sdk';
import { GFeatureWebProvider, Mode, ProviderState, resolveConfig } from '../src/index.js';
import { contextObject } from '../src/context.js';
import type { HttpTransport } from '../src/transport.js';
import type { JsonObject } from '../src/types.js';

const ROOT = new URL('../../', import.meta.url);
const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

test('official OpenFeature web client resolves synchronously from a snapshot', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const tracked: string[] = [];
  const provider = new GFeatureWebProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: vectors.snapshot as JsonObject,
    trackingHandler: (event) => { tracked.push(event.name); },
  });
  assert.equal(provider.hooks.length, 1);
  assert.equal(provider.resolveBooleanEvaluation('rollout', false, {}, logger).errorCode, 'PROVIDER_NOT_READY');
  await OpenFeature.setProviderAndWait(provider);
  await OpenFeature.setContext({ targetingKey: 'user-3' });
  const client = OpenFeature.getClient();
  const details = client.getBooleanDetails('rollout', false);
  assert.equal(details.value, true);
  assert.equal(details.variant, 'on');
  assert.equal(details.reason, 'SPLIT');
  assert.equal(client.getNumberValue('disabled', Number.MAX_SAFE_INTEGER + 1), 0);
  client.track('rollout-seen', { value: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(tracked, ['rollout-seen']);
  assert.equal(provider.diagnostics().state, ProviderState.Ready);
  await OpenFeature.close();
  assert.equal(provider.resolveBooleanEvaluation('rollout', false, {}, logger).errorCode, 'PROVIDER_NOT_READY');
  await assert.rejects(provider.refresh(), /shut down/);
  await assert.rejects(provider.checkHealth(), /shut down/);
  await assert.rejects(provider.updateTrustedSigningKeys({}), /shut down/);
  provider.track('closed', {}, {});
  assert.equal(provider.diagnostics().lastErrorOperation, 'track');
});

test('tracking contains synchronous handler failures', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const provider = new GFeatureWebProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: vectors.snapshot as JsonObject,
    trackingHandler: () => { throw new Error('tracking boom'); },
    telemetry: { disabled: true },
  });
  await provider.initialize({});
  assert.doesNotThrow(() => provider.track('checkout', {}, { value: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(provider.diagnostics().lastErrorOperation, 'track');
  assert.match(provider.diagnostics().lastError, /tracking boom/);
  await provider.onClose();
});

test('tracking normalizes dates and rejects non-finite values', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const events: Array<{ value: number; attributes: Record<string, unknown> }> = [];
  const provider = new GFeatureWebProvider({
    project: 'conformance', environment: 'test', initialSnapshot: vectors.snapshot as JsonObject,
    trackingHandler: (event) => { events.push(event); }, telemetry: { disabled: true },
  });
  await provider.initialize({});
  const createdAt = new Date('2026-07-01T02:03:04.005Z');
  provider.track('checkout', {}, { value: 1, createdAt });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(events[0]?.attributes.createdAt, createdAt.toISOString());
  provider.track('invalid', {}, { value: Number.NaN });
  assert.equal(events.length, 1);
  assert.equal(provider.diagnostics().lastErrorOperation, 'track');
  await provider.onClose();
});

test('non-interoperable context numbers return INVALID_CONTEXT', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const provider = new GFeatureWebProvider({
    project: 'conformance', environment: 'test', initialSnapshot: vectors.snapshot as JsonObject,
    telemetry: { disabled: true },
  });
  await provider.initialize({});
  try {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const details = provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3', value }, logger);
      assert.equal(details.value, false);
      assert.equal(details.errorCode, 'INVALID_CONTEXT');
    }
    const circular: Record<string, unknown> = { targetingKey: 'user-3' };
    circular.self = circular;
    const circularDetails = provider.resolveBooleanEvaluation('rollout', false, circular as never, logger);
    assert.equal(circularDetails.errorCode, 'INVALID_CONTEXT');
    const unicodeDetails = provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3', value: '\uD800' }, logger);
    assert.equal(unicodeDetails.errorCode, 'INVALID_CONTEXT');
  } finally {
    await provider.onClose();
  }
});

test('evaluation context normalizes OpenFeature datetime values', () => {
  const createdAt = new Date('2026-07-01T02:03:04.005Z');
  assert.deepEqual(contextObject({ createdAt, nested: [createdAt] }), {
    createdAt: createdAt.toISOString(), nested: [createdAt.toISOString()],
  });
  const literal = '2026-01-01T08:00:00.120+08:00';
  assert.deepEqual(contextObject({ whole: new Date('2026-01-01T00:00:00Z'), fraction: new Date(literal), literal }), {
    whole: '2026-01-01T00:00:00Z', fraction: '2026-01-01T00:00:00.12Z', literal,
  });
  assert.throws(() => contextObject({ createdAt: new Date(Number.NaN) }), /invalid date/);
});

test('evaluation context rejects shared graphs before normalization expands them', () => {
  assert.throws(() => contextObject({
    targetingKey: 'user-3', attributes: sharedJsonGraph(),
  }), /evaluation context exceeds JSON graph work budget 100000/);
});

test('shutdown before initialization is terminal', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const provider = new GFeatureWebProvider({
    project: 'conformance',
    environment: 'test',
    initialSnapshot: vectors.snapshot as JsonObject,
    telemetry: { disabled: true },
  });
  await provider.onClose();
  await assert.rejects(provider.initialize({}), /shut down/);
  assert.equal(provider.diagnostics().state, ProviderState.NotReady);
});

test('concurrent local initialization owns one worker and shutdown stops polling', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const source = vectors.snapshot as JsonObject;
  let requests = 0;
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'conformance',
    environment: 'test',
    initialSnapshot: source,
    transport: { fetch: async () => {
      requests++;
      return json(withChecksum(source));
    } },
    disableSse: true,
    refreshIntervalMs: 5,
    jitterRatio: 0,
    telemetry: { disabled: true },
  });
  await Promise.all([provider.initialize({}), provider.initialize({})]);
  assert.equal(requests, 1);
  await sleep(15);
  await provider.onClose();
  const stoppedAt = requests;
  await sleep(20);
  assert.equal(requests, stoppedAt);
});

test('concurrent remote initialization owns one worker and shutdown stops polling', async () => {
  const transport = new RemoteTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    disableRemoteHealthCheck: true,
    refreshIntervalMs: 5,
    jitterRatio: 0,
    telemetry: { disabled: true },
  });
  await Promise.all([
    provider.initialize({ targetingKey: 'alice' }),
    provider.initialize({ targetingKey: 'alice' }),
  ]);
  assert.equal(transport.targetingKeys.length, 1);
  await sleep(15);
  await provider.onClose();
  const stoppedAt = transport.targetingKeys.length;
  await sleep(20);
  assert.equal(transport.targetingKeys.length, stoppedAt);
});

test('shutdown waits for an in-flight startup health check', async () => {
  let startHealth!: () => void;
  let releaseHealth!: () => void;
  const healthStarted = new Promise<void>((resolve) => { startHealth = resolve; });
  const healthRelease = new Promise<void>((resolve) => { releaseHealth = resolve; });
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'remote',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport: { fetch: async (input) => {
      assert(input.endsWith('/healthz'));
      startHealth();
      await healthRelease;
      return new Response(null, { status: 204 });
    } },
    telemetry: { disabled: true },
  });
  const initialization = provider.initialize({ targetingKey: 'alice' });
  await healthStarted;
  let closed = false;
  const closing = provider.onClose().then(() => { closed = true; });
  await sleep(0);
  assert.equal(closed, false);
  const failed = assert.rejects(initialization, /shut down/);
  releaseHealth();
  await Promise.all([failed, closing]);
  assert.equal(closed, true);
});

test('remote mode bulk-loads each static context and keeps evaluation synchronous', async () => {
  const transport = new RemoteTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
  });
  const changed: EventDetails[] = [];
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, (details) => { if (details) changed.push(details); });
  try {
    await OpenFeature.setContext({ targetingKey: 'alice' });
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    assert.equal(client.getStringValue('welcome', 'fallback'), 'hello-alice');
    const codeDefault = client.getStringDetails('code-default', 'fallback');
    assert.equal(codeDefault.value, 'fallback');
    const missing = client.getStringDetails('missing-value', 'fallback');
    assert.equal(missing.flagMetadata?.['gfeature.flag_version'], 'R5');
    assert.deepEqual([missing.value, missing.variant, missing.errorCode], ['fallback', undefined, 'PARSE_ERROR']);
    assert.equal(codeDefault.reason, 'DEFAULT');
    assert.equal(codeDefault.errorCode, undefined);
    await OpenFeature.setContext({ targetingKey: 'bob' });
    const details = client.getStringDetails('welcome', 'fallback');
    assert.equal(details.value, 'hello-bob');
    assert.equal(details.variant, 'bob');
    assert.deepEqual(changed[0]?.flagsChanged, ['welcome']);
    assert.equal(transport.healthChecks, 1);
    assert.deepEqual(transport.targetingKeys, ['alice', 'bob']);
    assert.equal(transport.contextChangeUsedEtag, false);
    await provider.refresh();
    assert.equal(transport.anyBulkRequestUsedEtag, false);
  } finally {
    await OpenFeature.close();
  }
});

test('a failed bulk refresh retains a flag until a successful empty response removes it', async () => {
  let respond = () => json({ metadata: { revision: 1 }, flags: [
    { key: 'welcome', value: 'hello', variant: 'on', reason: 'TARGETING_MATCH' },
  ] });
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test', project: 'demo', environment: 'web',
    mode: Mode.RemoteOfrep, disableSse: true, disableRemoteHealthCheck: true,
    transport: { fetch: async () => respond() }, telemetry: { disabled: true }, logger,
  });
  try {
    await OpenFeature.setContext({ targetingKey: 'reader' });
    await OpenFeature.setProviderAndWait(provider);
    const client = OpenFeature.getClient();
    const read = () => client.getStringDetails('welcome', 'fallback');
    assert.equal(read().value, 'hello');

    respond = () => json({}, 503);
    await assert.rejects(provider.refresh(), /503/);
    const stale = read();
    assert.deepEqual([stale.value, stale.variant, stale.reason], ['hello', 'on', 'STALE']);

    respond = () => json({ metadata: { revision: 2 }, flags: [] });
    await provider.refresh();
    const removed = read();
    assert.deepEqual([removed.value, removed.variant, removed.reason, removed.errorCode], ['fallback', undefined, 'ERROR', 'FLAG_NOT_FOUND']);
  } finally {
    await OpenFeature.close();
  }
});

test('remote mode requires targetingKey before becoming ready', async () => {
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport: new RemoteTransport(),
    disableSse: true,
    logger,
    telemetry: { disabled: true },
  });
  await assert.rejects(provider.initialize({}), /targetingKey/);
  await provider.onClose();
});

test('remote mode rejects malformed errorCode fields', async () => {
  const transport = new RemoteTransport();
  transport.malformedErrorCode = true;
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    disableRemoteHealthCheck: true,
    telemetry: { disabled: true },
  });
  await assert.rejects(provider.initialize({ targetingKey: 'alice' }), /invalid errorCode/);
  await provider.onClose();
});

test('official Web SDK is READY while diagnostics expose initial degradation', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'conformance',
    environment: 'test',
    initialSnapshot: vectors.snapshot as JsonObject,
    transport: { fetch: async () => json({ error: 'offline' }, 503) },
    disableSse: true,
    retryInitialMs: 10_000,
    telemetry: { disabled: true },
  });
  try {
    await OpenFeature.setProviderAndWait(provider);
    assert.equal(OpenFeature.getClient().providerStatus, OpenFeatureProviderStatus.READY);
    assert.equal(provider.diagnostics().state, ProviderState.Stale);
  } finally {
    await OpenFeature.close();
  }
});

test('remote refreshes never restore an older context or expose its values', async () => {
  const transport = new RacingRemoteTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    disableRemoteHealthCheck: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
  });
  try {
    await provider.initialize({ targetingKey: 'alice' });
    const contextChange = provider.onContextChange(
      { targetingKey: 'alice' },
      { targetingKey: 'bob' },
    );
    await transport.bobStarted;
    assert.equal(provider.resolveStringEvaluation('welcome', 'fallback', { targetingKey: 'bob' }, logger).value, 'fallback');
    const refresh = provider.refresh();
    transport.releaseBob();
    await Promise.all([contextChange, refresh]);
    assert.deepEqual(transport.targetingKeys, ['alice', 'bob', 'bob']);
    assert.equal(provider.resolveStringEvaluation('welcome', 'fallback', { targetingKey: 'bob' }, logger).value, 'hello-bob');
  } finally {
    await provider.onClose();
  }
});

test('remote refresh rejects an unsolicited 304 instead of extending context results', async () => {
  const transport = new RemoteTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    disableRemoteHealthCheck: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
  });
  try {
    await provider.initialize({ targetingKey: 'alice' });
    transport.notModified = true;
    await assert.rejects(provider.refresh(), /unexpected HTTP 304/);
    assert.equal(provider.diagnostics().state, ProviderState.Stale);
  } finally {
    await provider.onClose();
  }
});

test('remote mode rejects bulk results without a positive revision', async () => {
  const transport = new RemoteTransport();
  transport.revision = undefined;
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    disableRemoteHealthCheck: true,
    telemetry: { disabled: true },
  });
  try {
    await assert.rejects(provider.initialize({ targetingKey: 'alice' }), /invalid revision/);
  } finally {
    await provider.onClose();
  }
});

test('remote mode retains the current map when a replica returns a lower revision', async () => {
  const transport = new RemoteTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    mode: Mode.RemoteOfrep,
    transport,
    disableSse: true,
    disableRemoteHealthCheck: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
  });
  try {
    await provider.initialize({ targetingKey: 'alice' });
    transport.revision = 6;
    await assert.rejects(provider.refresh(), /regressed from 7 to 6/);
    assert.equal(provider.resolveStringEvaluation('welcome', 'fallback', { targetingKey: 'alice' }, logger).value, 'hello-alice');
    assert.equal(provider.diagnostics().revision, 7);
  } finally {
    await provider.onClose();
  }
});

class RemoteTransport implements HttpTransport {
  healthChecks = 0;
  targetingKeys: string[] = [];
  contextChangeUsedEtag = false;
  anyBulkRequestUsedEtag = false;
  notModified = false;
  malformedErrorCode = false;
  revision: unknown = 7;

  async fetch(input: string, init: RequestInit): Promise<Response> {
    if (input.endsWith('/healthz')) {
      this.healthChecks++;
      return json({ status: 'ok' });
    }
    if (!input.endsWith('/ofrep/v1/evaluate/flags')) return json({ error: 'not found' }, 404);
    if (this.notModified) return new Response(null, { status: 304 });
    const body = JSON.parse(String(init.body)) as { context: { targetingKey: string } };
    this.targetingKeys.push(body.context.targetingKey);
    const usedEtag = header(init.headers, 'if-none-match') !== '';
    this.anyBulkRequestUsedEtag ||= usedEtag;
    if (this.targetingKeys.length === 2) this.contextChangeUsedEtag = usedEtag;
    const key = body.context.targetingKey;
    if (this.malformedErrorCode) {
      return json({ flags: [{ key: 'welcome', value: true, errorCode: 0 }], metadata: { revision: 7 } });
    }
    return json({
      flags: [
        { key: 'welcome', value: `hello-${key}`, variant: key, reason: 'TARGETING_MATCH', metadata: { audience: key } },
        { key: 'code-default', reason: 'DEFAULT' },
        { key: 'missing-value', reason: 'SPLIT', variant: 'B', metadata: { 'gfeature.flag_version': 'R5' } },
      ],
      metadata: { ...(this.revision === undefined ? {} : { revision: this.revision }), etag: 'snapshot-7' },
    }, 200, { etag: 'snapshot-7' });
  }
}

class RacingRemoteTransport implements HttpTransport {
  readonly targetingKeys: string[] = [];
  readonly bobStarted: Promise<void>;
  private startBob!: () => void;
  private readonly bobRelease: Promise<void>;
  private release!: () => void;

  constructor() {
    this.bobStarted = new Promise((resolve) => { this.startBob = resolve; });
    this.bobRelease = new Promise((resolve) => { this.release = resolve; });
  }

  releaseBob(): void { this.release(); }

  async fetch(input: string, init: RequestInit): Promise<Response> {
    if (!input.endsWith('/ofrep/v1/evaluate/flags')) return json({ error: 'not found' }, 404);
    const body = JSON.parse(String(init.body)) as { context: { targetingKey: string } };
    const key = body.context.targetingKey;
    this.targetingKeys.push(key);
    if (key === 'bob' && this.targetingKeys.filter((value) => value === 'bob').length === 1) {
      this.startBob();
      await this.bobRelease;
    }
    return json({
      flags: [{ key: 'welcome', value: `hello-${key}`, variant: key, reason: 'TARGETING_MATCH' }],
      metadata: { revision: 7, etag: 'snapshot-7' },
    });
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function header(headers: HeadersInit | undefined, name: string): string {
  return new Headers(headers).get(name) ?? '';
}

function sleep(duration: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, duration));
}

function sharedJsonGraph(): JsonObject {
  let value: JsonObject = { leaf: true };
  for (let level = 0; level < 16; level++) value = { left: value, right: value };
  return value;
}

test('DataWay fetches the configured project and environment after public config resolution', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8'));
  const paths: string[] = [];
  const resolved = resolveConfig({
    endpoint: 'https://dataway.test', project: 'conformance', environment: 'test', applicationId: 'rum-checkout', clientToken: 'example', disableSse: true,
    transport: { async fetch(input, init) {
      const url = new URL(input);
      paths.push(url.pathname);
      assert.equal(url.searchParams.has('app_id'), false);
      assert.equal(url.searchParams.get('project'), 'conformance');
      assert.equal(url.searchParams.get('environment'), 'test');
      assert.equal(new Headers(init.headers).get('X-Application-Id'), 'rum-checkout');
      assert.equal(url.searchParams.get('to_headless'), 'true');
      assert.equal(url.searchParams.has('token'), false);
      assert.equal(new Headers(init.headers).get('X-Token'), 'example');
      assert.equal(new Headers(init.headers).has('Authorization'), false);
      return Response.json(withChecksum(vectors.snapshot));
    } },
  });
  const provider = new GFeatureWebProvider(resolved);
  try {
    await provider.initialize({ targetingKey: 'user-3' });
    assert.deepEqual(paths, ['/v1/gfeature/snapshot']);
    assert.equal((await provider.resolveBooleanEvaluation('rollout', false, { targetingKey: 'user-3' }, logger)).value, true);
  } finally {
    await provider.onClose();
  }
});

for (const delayed of ['health', 'bulk', 'failed bulk']) {
  test(`remote initialization uses a login received during ${delayed}`, async () => {
    const bulk = new RemoteTransport();
    let started!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    const provider = new GFeatureWebProvider({
      endpoint: 'https://flags.example.test', project: 'demo', environment: 'web',
      mode: Mode.RemoteOfrep, disableSse: true, telemetry: { disabled: true },
      transport: { async fetch(url, init) {
        const response = await bulk.fetch(url, init);
        if (delayed === 'health' ? url.endsWith('/healthz') : String(init.body).includes('guest')) {
          started();
          await resume;
          if (delayed === 'failed bulk') return new Response(null, { status: 503 });
        }
        return response;
      } },
    });
    await OpenFeature.setContext({ targetingKey: 'guest' });
    const initialized = OpenFeature.setProviderAndWait(provider);
    try {
      await blocked;
      const login = OpenFeature.setContext({ targetingKey: 'member' });
      release();
      await Promise.all([initialized, login]);
      assert.equal(OpenFeature.getClient().getStringValue('welcome', 'fallback'), 'hello-member');
      await provider.refresh();
      assert.deepEqual(bulk.targetingKeys, delayed === 'health' ? ['member', 'member'] : ['guest', 'member', 'member']);
    } finally { release(); await OpenFeature.close(); }
  });
}

test('the first flag added to an initialized empty remote environment emits a change', async () => {
  let revision = 1;
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test', project: 'demo', environment: 'web',
    mode: Mode.RemoteOfrep, disableSse: true, disableRemoteHealthCheck: true,
    transport: { async fetch() { return json({ metadata: { revision }, flags: revision === 1 ? [] : [
      { key: 'checkout', reason: 'SPLIT', variant: 'B', value: true },
    ] }); } },
  });
  const changes: EventDetails[] = [];
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, (event) => { if (event) changes.push(event); });
  try {
    await provider.initialize({ targetingKey: 'member' });
    revision++;
    await provider.refresh();
    await provider.refresh();
    assert.deepEqual(changes.map((event) => event.flagsChanged), [['checkout']]);
  } finally { await provider.onClose(); }
});

test('close drains accepted tracking events including an asynchronous handler', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const initialSnapshot = vectors.snapshot as JsonObject;
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const completed: string[] = [];
  const provider = new GFeatureWebProvider({
    project: 'conformance', environment: 'test', initialSnapshot,
    trackingHandler: async ({ name }) => { await wait; completed.push(name); },
    telemetry: { disabled: true },
  });
  await OpenFeature.setProviderAndWait(provider);
  let closed = false;
  OpenFeature.getClient().track('order_paid');
  const closing = OpenFeature.close().then(() => { closed = true; });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(closed, false);
  } finally { release(); await closing; }
  assert.deepEqual(completed, ['order_paid']);
});

test('a remote result with the wrong type records a failed evaluation', async () => {
  const measurements: Record<string, unknown>[] = [];
  const meterProvider = { getMeter: () => ({
    createCounter: (name: string) => ({ add(_count: number, attributes: Record<string, unknown>) {
      if (name === 'gfeature.evaluations') measurements.push(attributes);
    } }),
    createHistogram: () => ({ record() {} }),
  }) } as unknown as MeterProvider;
  const result = { key: 'checkout', value: 'blue', variant: 'B', reason: 'SPLIT' };
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test', mode: Mode.RemoteOfrep,
    disableRemoteHealthCheck: true, disableSse: true, telemetry: { meterProvider },
    transport: { async fetch() { return Response.json({ flags: [result], metadata: { revision: 1 } }); } },
  });
  const context = { targetingKey: 'user-7' };
  try {
    await provider.initialize(context);
    const evaluation = await provider.resolveBooleanEvaluation('checkout', false, context, logger);
    assert.equal(evaluation.errorCode, 'TYPE_MISMATCH');
    assert.deepEqual(measurements.map((m) => [m['gfeature.outcome'], m['gfeature.error_code'], m['feature_flag.result.variant']]), [
      ['error', 'TYPE_MISMATCH', ''],
    ]);
  } finally { await provider.onClose(); }
});

test('shared remote provider keeps and refreshes active domain caches independently', async () => {
  const transport = new RemoteTransport();
  const provider = new GFeatureWebProvider({ endpoint: 'https://flags.test', project: 'demo', environment: 'web',
    mode: Mode.RemoteOfrep, transport, disableRemoteHealthCheck: true, disableSse: true, refreshIntervalMs: 3_600_000 });
  try {
    await OpenFeature.setContext({ targetingKey: 'initial' });
    await OpenFeature.setProviderAndWait('one', provider);
    await OpenFeature.setProviderAndWait('two', provider);
    await OpenFeature.setContext('one', { targetingKey: 'alice' });
    await OpenFeature.setContext('two', { targetingKey: 'bob' });
    const a = OpenFeature.getClient('one'), b = OpenFeature.getClient('two');
    assert.equal(a.getStringDetails('welcome', '').variant, 'alice');
    assert.equal(b.getStringDetails('welcome', '').variant, 'bob');
    transport.targetingKeys.length = 0;
    await provider.refresh();
    assert.deepEqual(transport.targetingKeys.sort(), ['alice', 'bob']);
    await OpenFeature.setContext('one', { targetingKey: 'bob' });
    await OpenFeature.setContext('two', { targetingKey: 'next' });
    assert.equal(a.getStringDetails('welcome', '').variant, 'bob');
  } finally { await OpenFeature.close(); }
});
