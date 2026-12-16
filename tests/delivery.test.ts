import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { withChecksum } from './checksum.js';
import { OpenFeature, ProviderEvents, type EventDetails, type Logger } from '@openfeature/web-sdk';
import { BrowserStorageCache, GFeatureWebProvider, Mode, SnapshotSource } from '../src/index.js';
import type { ProviderRuntime } from '../src/runtime-contract.js';
import { consumeSse } from '../src/sse.js';
import type { HttpTransport } from '../src/transport.js';
import type { JsonObject } from '../src/types.js';

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const ROOT = new URL('../../', import.meta.url);

test('Backend checksum is required for network and browser cache delivery', async () => {
  const payload = await readFile(new URL('testdata/snapshot-integrity/backend-checksum.json', ROOT), 'utf8');
  const cache = new BrowserStorageCache(new MemoryStorage(), 'ws1', 'prod');
  let reply = payload;
  let status = 200;
  const documentTag = '"snapshot-5-server_snapshot"';
  let responseTag = 'W/' + documentTag;
  const config = {
    endpoint: 'https://flags.example.test', project: 'ws1', environment: 'prod', cache,
    disableSse: true, refreshIntervalMs: 3_600_000, retryInitialMs: 3_600_000, retryMaxMs: 3_600_000,
    maxStaleMs: 3650 * 24 * 60 * 60 * 1_000, telemetry: { disabled: true }, logger,
    transport: { fetch: async (_url: string, init: RequestInit) => {
      if (status === 304) assert.equal(new Headers(init.headers).get('if-none-match'), documentTag);
      return new Response(status === 304 ? null : reply, { status, headers: { ETag: responseTag } });
    } },
  };
  const live = new GFeatureWebProvider(config);
  try {
    await live.initialize({});
    assert.equal(live.resolveStringEvaluation('layout', 'fallback', {}, logger).value, '紧凑');

    status = 304;
    await live.refresh();
    responseTag = 'W/"snapshot-5-client_eval"';
    await assert.rejects(live.refresh(), /ETag|matching conditional request/);
    status = 200;
    await assert.rejects(live.refresh(), /ETag/);
    responseTag = 'W/' + documentTag;

    const { integrity, ...bare } = JSON.parse(payload) as JsonObject;
    const metadata = integrity as JsonObject;
    const invalid = [
      bare,
      { ...bare, integrity: null },
      { ...bare, integrity: { ...metadata, algorithm: 'sha512' } },
      { ...bare, integrity: { ...metadata, canonicalization: 'jcs' } },
      { ...bare, integrity: { ...metadata, checksum: 'A'.repeat(64) } },
      { ...bare, integrity: { ...metadata, signature: '' } },
      { ...bare, revision: 6, integrity },
    ];
    for (const candidate of invalid) {
      reply = JSON.stringify(candidate);
      await assert.rejects(live.refresh());
      assert.equal(live.diagnostics().revision, 5);

      const emptyCache = new BrowserStorageCache(new MemoryStorage(), 'ws1', 'prod');
      const network = new GFeatureWebProvider({ ...config, cache: emptyCache });
      try { await assert.rejects(network.initialize({}), /initial snapshot refresh failed/); }
      finally { await network.onClose(); }

      const cached = new GFeatureWebProvider({
        project: 'ws1', environment: 'prod', logger,
        cache: { async load() { return { payload: reply, storedAt: Date.now() }; }, async save() {} },
      });
      try { await assert.rejects(cached.initialize({}), /no valid snapshot/); }
      finally { await cached.onClose(); }
    }
  } finally {
    await live.onClose();
  }

  status = 503;
  const cached = new GFeatureWebProvider(config);
  try {
    await cached.initialize({});
    assert.equal(cached.diagnostics().snapshotSource, SnapshotSource.Cache);
    assert.equal(cached.diagnostics().revision, 5);
    assert.equal(cached.resolveStringEvaluation('layout', 'fallback', {}, logger).value, '紧凑');
  } finally {
    await cached.onClose();
  }

  reply = payload;
  status = 200;
  assert.throws(() => new GFeatureWebProvider({ ...config, requireSignedSnapshots: true }), /signing is disabled/);
});

test('304 for an application-provided bare snapshot preserves the verified browser cache', async () => {
  const cache = new BrowserStorageCache(new MemoryStorage(), 'demo', 'web');
  const endpoint = 'https://flags.example.test';
  const scoped = cache.forCredentials(endpoint, '', 'demo', 'web');
  await scoped.save(JSON.stringify(snapshot(1, true)));
  const { integrity: _integrity, ...initialSnapshot } = snapshot(2, false);
  const config = { project: 'demo', environment: 'web', endpoint, disableSse: true, cache, logger };
  const seeded = new GFeatureWebProvider({
    ...config, initialSnapshot,
    transport: { async fetch(_input, init) {
      assert.equal(new Headers(init.headers).get('if-none-match'), 'snapshot-2');
      return new Response(null, { status: 304 });
    } },
  });
  try {
    await seeded.initialize({});
    assert.equal(seeded.diagnostics().revision, 2);
    assert.equal(seeded.diagnostics().state, 'READY');
  } finally {
    await seeded.onClose();
  }

  const offline = new GFeatureWebProvider({
    ...config, transport: { async fetch() { return new Response(null, { status: 503 }); } },
  });
  try {
    await offline.initialize({});
    assert.equal(offline.diagnostics().revision, 1);
    assert.equal(offline.diagnostics().snapshotSource, SnapshotSource.Cache);
  } finally {
    await offline.onClose();
  }
});

test('custom caches receive the validator in the third save argument', async () => {
  const validated: boolean[] = [];
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    transport: new SnapshotTransport(snapshot(1, true)), disableSse: true,
    cache: {
      async load() { return undefined; },
      async save(payload, _rejected, validate) {
        if (validate) validated.push(await validate(payload), await validate('{}'));
      },
    },
  });
  try {
    await provider.initialize({});
    assert.deepEqual(validated, [true, false]);
  } finally {
    await provider.onClose();
  }
});

test('verified browser storage cache is used as a stale offline fallback', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  await cache.save(JSON.stringify(snapshot(99, false))); // Legacy entry has no known center.
  const transport = new SnapshotTransport(snapshot(2, true));
  const online = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    initialSnapshot: snapshot(1, false),
    transport,
    cache,
    disableSse: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
  });
  await online.initialize({});
  assert.equal(online.diagnostics().revision, 2);
  await online.onClose();

  const options = {
    project: 'demo', environment: 'web', cache, disableSse: true,
    transport: { async fetch() { throw new Error('offline'); } }, telemetry: { disabled: true },
  };
  const offline = new GFeatureWebProvider({ ...options, endpoint: 'https://flags.example.test/' });
  const other = new GFeatureWebProvider({ ...options, endpoint: 'https://other.example.test' });
  try {
    await offline.initialize({});
    assert.equal(offline.diagnostics().snapshotSource, SnapshotSource.Cache);
    assert.equal(offline.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
    await assert.rejects(other.initialize({}), /offline/);
  } finally {
    await Promise.all([offline.onClose(), other.onClose()]);
  }
});

test('denied and empty snapshot responses invalidate browser storage, but transient failures retain it', async () => {
  const endpoint = 'https://flags.example.test';
  const cache = new BrowserStorageCache(new MemoryStorage(), 'demo', 'web');
  let response = () => json(snapshot(1, true));
  let sentEtag: string | null = null;
  const options = {
    project: 'demo', environment: 'web', endpoint, cache, disableSse: true, refreshIntervalMs: 3_600_000, maxPayloadBytes: 1024,
    telemetry: { disabled: true }, transport: {
      async fetch(_input: string, init: RequestInit) {
        sentEtag = new Headers(init.headers).get('if-none-match');
        return response();
      },
    },
  };
  const provider = new GFeatureWebProvider(options);
  const restarted = new GFeatureWebProvider(options);
  try {
    await provider.initialize({});
    response = () => json({}, 503);
    await assert.rejects(provider.refresh(), /503/);
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
    response = () => json({ errorCode: 'FORBIDDEN', oversized: 'x'.repeat(4096) }, 403);
    await assert.rejects(provider.refresh(), /403/);
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, false);
    response = () => json({}, 503);
    await assert.rejects(restarted.initialize({}), /503/);

    response = () => json(snapshot(1, true));
    await provider.refresh();
    assert.equal(sentEtag, null);
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
    response = () => json({ errorCode: 'VIEW_EMPTY', metadata: { revision: 2 } }, 404);
    await provider.refresh();
    assert.equal(provider.diagnostics().revision, 2);
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).errorCode, 'FLAG_NOT_FOUND');
    response = () => json(snapshot(1, true));
    await assert.rejects(restarted.initialize({}), /at or below the empty-view revision/);
    response = () => json(snapshot(3, true));
    await restarted.initialize({});
    assert.equal(restarted.diagnostics().revision, 3);
  } finally {
    await Promise.all([provider.onClose(), restarted.onClose()]);
  }
});

for (const [initialEmpty, status, recoverEmpty] of [
  [true, 503, true], [true, 503, false], [false, 403, false], [false, 403, true],
] as const) {
  test(`recovery from ${status} emits Ready once (empty: ${initialEmpty} -> ${recoverEmpty})`, async () => {
    const emptyRevision = initialEmpty ? 2 : 6;
    const empty = () => json({ errorCode: 'VIEW_EMPTY', metadata: { revision: emptyRevision } }, 404);
    const full = () => json(snapshot(5, true));
    let reply = initialEmpty ? empty : full;
    const provider = new GFeatureWebProvider({
      project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
      disableSse: true, refreshIntervalMs: 3_600_000, logger, transport: { fetch: async () => reply() },
    });
    try {
      await OpenFeature.setProviderAndWait(provider);
      const client = OpenFeature.getClient();
      const events: string[] = [];
      for (const event of [ProviderEvents.Error, ProviderEvents.Ready]) {
        provider.events.addHandler(event, () => { events.push(event); });
      }
      reply = () => json({}, status);
      await assert.rejects(provider.refresh(), new RegExp(String(status)));
      assert.equal(client.providerStatus, 'ERROR');
      assert.equal(provider.diagnostics().state, 'NOT_READY');
      if (status === 403) assert.equal(client.getBooleanDetails('feature', false).errorCode, 'PROVIDER_NOT_READY');
      reply = recoverEmpty ? empty : full;
      await provider.refresh();
      await provider.refresh();
      assert.deepEqual(events, [ProviderEvents.Error, ProviderEvents.Ready]);
      assert.equal(client.providerStatus, 'READY');
      assert.equal(provider.diagnostics().state, 'READY');
      assert.equal(provider.diagnostics().revision, recoverEmpty ? emptyRevision : 5);
      assert.equal(client.getBooleanValue('feature', false), !recoverEmpty);
    } finally { await OpenFeature.clearProviders(); }
  });
}

test('leaving an empty view announces added flags once and older empty responses keep the latest snapshot', async () => {
  const empty = (revision: number) => json({ errorCode: 'VIEW_EMPTY', metadata: { revision } }, 404);
  let reply = () => empty(2);
  const cache = new BrowserStorageCache(new MemoryStorage(), 'demo', 'web');
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test', cache,
    disableSse: true, refreshIntervalMs: 3_600_000, logger,
    transport: { fetch: async () => reply() },
  });
  const changes: EventDetails[] = [];
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, event => { if (event) changes.push(event); });
  try {
    await provider.initialize({});
    await provider.refresh();
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).errorCode, 'FLAG_NOT_FOUND');
    reply = () => json(snapshot(4, true));
    await provider.refresh();
    await provider.refresh();
    assert.deepEqual(changes.map(e => [e.flagsChanged, e.metadata?.revision]), [[['feature'], 4]]);
    for (const revision of [1, 3, 4]) {
      reply = () => empty(revision);
      await assert.rejects(provider.refresh(), /VIEW_EMPTY/);
      assert.equal(provider.diagnostics().revision, 4);
      assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
    }
    reply = () => json(snapshot(3, false));
    await assert.rejects(provider.refresh(), /regressed/);
    assert.equal(changes.length, 1);
    reply = () => empty(5);
    await provider.refresh();
    assert.equal(provider.diagnostics().revision, 5);
    assert.deepEqual(changes.map(e => e.flagsChanged), [['feature'], ['feature']]);
  } finally { await provider.onClose(); }
});

test('browser evaluation observes another provider invalidating its cache', async () => {
  const endpoint = 'https://flags.example.test';
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const scoped = cache.forCredentials(endpoint, '', 'demo', 'web');
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', endpoint, cache, disableSse: true,
    transport: new SnapshotTransport(snapshot(1, true)), telemetry: { disabled: true },
  });
  try {
    await provider.initialize({});
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
    await scoped.invalidate();
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, false);
  } finally {
    await provider.onClose();
  }
});

test('late browser writers cannot overwrite a newer invalidation or empty revision', async () => {
  const storage = new class extends MemoryStorage {
    onWrite?: (key: string) => void;
    override setItem(key: string, value: string): void {
      this.onWrite?.(key);
      super.setItem(key, value);
    }
  }();
  const first = new BrowserStorageCache(storage, 'demo', 'web');
  const second = new BrowserStorageCache(storage, 'demo', 'web');
  const older = await first.invalidate();
  storage.onWrite = (key) => {
    if (!key.includes(`:epoch:${older.epoch}:revision:`)) return;
    delete storage.onWrite;
    void second.invalidate(12);
  };
  await first.save(JSON.stringify(snapshot(5, true)), undefined, undefined, older.epoch);
  assert.equal(await first.load(), undefined);
  assert.equal(first.invalidation()?.emptyRevision, 12);
  storage.onWrite = (key) => {
    if (!key.endsWith(':invalidation')) return;
    delete storage.onWrite;
    void second.invalidate(14);
  };
  await first.invalidate();
  assert.equal(first.invalidation()?.emptyRevision, 14);
});

test('clearing browser storage keeps credential-scoped invalidations', async () => {
  const cache = new BrowserStorageCache(new MemoryStorage(), 'demo', 'web');
  for (const token of ['', 'client']) {
    const scoped = cache.forCredentials('https://flags.example.test', token, 'demo', 'web');
    const state = await scoped.invalidate(2);
    await scoped.save(JSON.stringify(snapshot(3, true)), undefined, undefined, state.epoch);
    await cache.clear();
    assert.equal(await scoped.load(), undefined);
    assert.deepEqual(scoped.invalidation(), state);
    await assert.rejects(scoped.save(JSON.stringify(snapshot(1, true))), /superseded/);
  }
});

test('late SSE authorization denial cannot invalidate a newer successful GET', async () => {
  let release!: (response: Response) => void;
  const handshake = new Promise<Response>((resolve) => { release = resolve; });
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
  let revision = 1;
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test',
    timeoutMs: 3_000, refreshIntervalMs: 3_600_000, retryInitialMs: 3_600_000, retryMaxMs: 3_600_000,
    telemetry: { disabled: true }, transport: {
      async fetch(input: string) {
        if (input.endsWith('/events')) {
          notifyStarted();
          return handshake;
        }
        return json(snapshot(revision, true));
      },
    },
  });
  try {
    await provider.initialize({});
    await started;
    revision = 2;
    await provider.refresh();
    release(json({ errorCode: 'FORBIDDEN' }, 403));
    await until(() => provider.diagnostics().lastErrorOperation === 'sse');
    assert.equal(provider.diagnostics().revision, 2);
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
  } finally {
    release(json({ errorCode: 'FORBIDDEN' }, 403));
    await provider.onClose();
  }
});

test('a persisted empty revision prevents restart fallback before its epoch was written', async () => {
  const storage = new class extends MemoryStorage {
    failEpoch = false;
    override setItem(key: string, value: string): void {
      if (this.failEpoch && key.endsWith(':invalidation')) throw new Error('storage write interrupted');
      super.setItem(key, value);
    }
  }();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  await cache.save(JSON.stringify(snapshot(1, true)));
  storage.failEpoch = true;
  await assert.rejects(cache.invalidate(2), /storage write interrupted/);
  const restarted = new BrowserStorageCache(storage, 'demo', 'web');
  assert.equal(restarted.invalidation()?.emptyRevision, 2);
  assert.equal(await restarted.load(), undefined);
});

test('a verified browser snapshot repairs rejected storage entries', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const corruptKey = `${cache.key}:revision:99:${'0'.repeat(64)}`;
  storage.setItem(corruptKey, '{not-json');

  await assert.rejects(cache.load());
  await assert.rejects(cache.save('{not-json'));
  assert.notEqual(storage.getItem(corruptKey), null);

  await cache.save(JSON.stringify(snapshot(4, true)));
  assert.equal(JSON.parse((await cache.load())!.payload).revision, 4);
  assert.equal(storage.getItem(corruptKey), null);
});

test('a delayed repair preserves a newer snapshot saved by another provider', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const peer = cache.forCredentials('https://flags.example.test', '', 'demo', 'web');
  storage.setItem(peer.key, '{broken');
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', endpoint: 'https://flags.example.test', disableSse: true, cache,
    transport: { async fetch() {
      await peer.save(JSON.stringify(snapshot(2, true)));
      return Response.json(snapshot(1, false));
    } },
  });
  try {
    await provider.initialize({});
    assert.equal(JSON.parse((await peer.load())!.payload).revision, 2);
  } finally {
    await provider.onClose();
  }
});

test('browser cache repair fails closed on storage errors', async () => {
  const cache = new BrowserStorageCache(new ReadFailureStorage(), 'demo', 'web');
  await assert.rejects(cache.save(JSON.stringify(snapshot(4, true))), /storage read failed/);
});

test('the runtime rebuilds a schema-rejected browser cache after a verified refresh', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const scoped = cache.forCredentials('https://flags.example.test', '', 'demo', 'web');
  storage.setItem(scoped.key, JSON.stringify({ version: 1, storedAt: Date.now(), payload: JSON.stringify({ revision: 99 }) }));
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test', project: 'demo', environment: 'web',
    transport: new SnapshotTransport(snapshot(4, true)), cache, disableSse: true,
    refreshIntervalMs: 3_600_000, telemetry: { disabled: true },
  });

  try {
    await provider.initialize({});
    assert.equal(provider.diagnostics().revision, 4);
    assert.equal(JSON.parse((await scoped.load())!.payload).revision, 4);
  } finally {
    await provider.onClose();
  }
});

test('reading a rejected high legacy revision preserves a validated lower anchor during repair', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  await cache.save(JSON.stringify(snapshot(7, true)));
  const rejected = JSON.stringify({ revision: 99 });
  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt: Date.now(), payload: rejected }));
  assert.equal((await cache.load())?.payload, rejected);
  await cache.save(JSON.stringify(snapshot(4, false)), rejected);
  assert.equal(JSON.parse((await cache.load())!.payload).revision, 7);
});

test('browser storage cache is monotonic across shared writers', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt: Date.now(), payload: JSON.stringify(snapshot(3, true)) }));
  const newest = await cache.load();
  await cache.save(JSON.stringify(snapshot(2, false)));
  const retained = await cache.load();
  assert.equal(JSON.parse(newest!.payload).revision, 3);
  assert.equal(JSON.parse(retained!.payload).revision, 3);
  assert.equal(retained!.storedAt, newest!.storedAt);

  await Promise.all([cache.save(JSON.stringify(snapshot(4, false))), cache.save(JSON.stringify(snapshot(5, true)))]);
  assert.equal(JSON.parse((await cache.load())!.payload).revision, 5);

  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt: Date.now(), payload: JSON.stringify(snapshot(6, false)) }));
  assert.equal(JSON.parse((await cache.load())!.payload).revision, 6);
  await cache.save(JSON.stringify(snapshot(5, true)));
  assert.equal(JSON.parse((await cache.load())!.payload).revision, 6);
  assert.notEqual(storage.getItem(cache.key), null);
});

test('same-revision legacy cache is anchored before an old tab can roll it back', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const storedAt = Date.now() - 10_000;
  const currentPayload = JSON.stringify(snapshot(3, true));
  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt, payload: currentPayload }));

  await cache.save(currentPayload);
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  assert(keys.some((key) => key?.startsWith(`${cache.key}:revision:3:`)));

  storage.setItem(cache.key, JSON.stringify({
    version: 1,
    storedAt: Date.now(),
    payload: JSON.stringify(snapshot(2, false)),
  }));
  const retained = await cache.load();
  assert.equal(JSON.parse(retained!.payload).revision, 3);
  assert.equal(retained!.storedAt, storedAt);
});

test('an existing browser anchor keeps the oldest same-revision cache age', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const payload = JSON.stringify(snapshot(3, true));
  const oldTime = Date.now() - 2 * 60 * 60 * 1_000;
  const newTime = Date.now() - 10 * 60 * 1_000;
  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt: newTime, payload }));
  await cache.save(payload);

  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt: oldTime, payload }));
  await cache.load();
  storage.setItem(cache.key, JSON.stringify({ version: 1, storedAt: newTime, payload }));

  assert.equal((await cache.load())!.storedAt, oldTime);
});

test('browser storage cache fails closed on conflicting immutable revisions', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  await cache.save(JSON.stringify(snapshot(3, true)));
  const conflict = snapshot(3, false);
  conflict.etag = 'conflicting-revision-3';
  const conflictingStorage = new MemoryStorage();
  const conflictingCache = new BrowserStorageCache(conflictingStorage, 'demo', 'web');
  await conflictingCache.save(JSON.stringify(withChecksum(conflict)));
  const conflictingKey = versionEntryKey(conflictingStorage);
  storage.setItem(conflictingKey, conflictingStorage.getItem(conflictingKey)!);
  await assert.rejects(cache.load(), /conflicting immutable content/);
  await cache.save(JSON.stringify(snapshot(4, true)));
  assert.equal(JSON.parse((await cache.load())!.payload).revision, 4);
});

test('browser storage cache retries when cleanup replaces its selected entry', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  await cache.save(JSON.stringify(snapshot(2, false)));

  const replacementStorage = new MemoryStorage();
  const replacementCache = new BrowserStorageCache(replacementStorage, 'demo', 'web');
  await replacementCache.save(JSON.stringify(snapshot(3, true)));
  const replacementKey = versionEntryKey(replacementStorage);
  const replacementValue = replacementStorage.getItem(replacementKey)!;
  storage.onNextRead((selected) => {
    storage.removeItem(selected);
    storage.setItem(replacementKey, replacementValue);
  });

  assert.equal(JSON.parse((await cache.load())!.payload).revision, 3);
});

test('browser cache reselects when cleanup follows the selected payload read', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  await cache.save(JSON.stringify(snapshot(2, false)));

  const replacementStorage = new MemoryStorage();
  const replacementCache = new BrowserStorageCache(replacementStorage, 'demo', 'web');
  await replacementCache.save(JSON.stringify(snapshot(3, true)));
  const replacementKey = versionEntryKey(replacementStorage);
  const replacementValue = replacementStorage.getItem(replacementKey)!;
  storage.onAfterNextRead((selected) => {
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
    for (const key of keys) if (key === selected || key?.startsWith(`${selected}:age:`)) storage.removeItem(key);
    storage.setItem(replacementKey, replacementValue);
  });

  assert.equal(JSON.parse((await cache.load())!.payload).revision, 3);
});

test('future browser cache timestamps fail closed', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  storage.setItem(cache.key, JSON.stringify({
    version: 1,
    storedAt: Date.now() + 60_000,
    payload: JSON.stringify(snapshot(1, true)),
  }));
  const provider = new GFeatureWebProvider({ project: 'demo', environment: 'web', cache, telemetry: { disabled: true } });
  try {
    await provider.initialize({});
    const result = provider.resolveBooleanEvaluation('feature', false, {}, logger);
    assert.equal(result.value, false);
    assert.equal(result.errorCode, 'GENERAL');
  } finally {
    await provider.onClose();
  }
});

test('snapshot generated time prevents fresh browser storage from extending stale use', async () => {
  const storage = new MemoryStorage();
  const cache = new BrowserStorageCache(storage, 'demo', 'web');
  const cached = snapshot(1, true);
  cached.generatedAt = new Date(Date.now() - 60_000).toISOString();
  storage.setItem(cache.key, JSON.stringify({
    version: 1,
    storedAt: Date.now(),
    payload: JSON.stringify(withChecksum(cached)),
  }));
  const provider = new GFeatureWebProvider({
    project: 'demo', environment: 'web', cache, maxStaleMs: 1_000, telemetry: { disabled: true },
  });
  try {
    await provider.initialize({});
    const result = provider.resolveBooleanEvaluation('feature', false, {}, logger);
    assert.equal(result.value, false);
    assert.equal(result.errorCode, 'GENERAL');
  } finally {
    await provider.onClose();
  }
});

test('fetch-stream SSE triggers a full snapshot refresh and configuration event', async () => {
  const transport = new StreamingTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    transport,
    refreshIntervalMs: 3_600_000,
    retryInitialMs: 500,
    telemetry: { disabled: true },
  });
  const changed: EventDetails[] = [];
  provider.events.addHandler(ProviderEvents.ConfigurationChanged, (details) => { if (details) changed.push(details); });
  try {
    await provider.initialize({});
    await until(() => provider.diagnostics().revision === 2);
    assert.equal(provider.resolveBooleanEvaluation('feature', false, {}, logger).value, true);
    assert.deepEqual(changed[0]?.flagsChanged, ['feature']);
    assert.equal(transport.lastEventId, '1');
  } finally {
    await provider.onClose();
  }
});

test('a trust update during refresh is rejected', async () => {
  const transport = new DelayedSnapshotTransport();
  const provider = new GFeatureWebProvider({
    endpoint: 'https://flags.example.test',
    project: 'demo',
    environment: 'web',
    initialSnapshot: snapshot(1, false),
    transport,
    disableSse: true,
    refreshIntervalMs: 3_600_000,
    telemetry: { disabled: true },
  });
  try {
    await provider.initialize({});
    transport.pause = true;
    const refresh = provider.refresh();
    await transport.started;
    await assert.rejects(provider.updateTrustedSigningKeys({ next: new Uint8Array(32) }), /signing is disabled/);
    transport.release();
    await refresh;
  } finally {
    await provider.onClose();
  }
});

test('legacy signed initial snapshots are rejected at initialization', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/integrity-v1/cache-roundtrip.json', ROOT), 'utf8')) as JsonObject;
  const provider = new GFeatureWebProvider({ project: 'integrity', environment: 'test', initialSnapshot: vector.snapshot as JsonObject });
  try { await assert.rejects(provider.initialize({}), /signing is disabled/); }
  finally { await provider.onClose(); }
});

test('SSE event limit counts empty data lines', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data:\n'.repeat(1_025)));
      controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'web', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentRevision: () => 0,
    currentEtag: () => '',
    setSseConnected() {},
    recordSseEvent() {},
    logger,
  } as unknown as ProviderRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /SSE event exceeds/);
});

test('rejected SSE handshakes cancel response bodies', async () => {
  for (const candidate of [
    { status: 503, contentType: 'text/event-stream', error: /HTTP 503/ },
    { status: 200, contentType: 'application/json', error: /invalid content type/ },
  ]) {
    let canceled = false;
    let released = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { canceled = true; } });
    const runtime = {
      config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'web', maxSseEventBytes: 1_024 },
      transport: { stream: async () => ({
        response: new Response(body, { status: candidate.status, headers: { 'content-type': candidate.contentType } }),
        release() { released = true; },
      }) },
      currentRevision: () => 0,
      currentEtag: () => '',
      setSseConnected() {},
      recordSseEvent() {},
      logger,
    } as unknown as ProviderRuntime;
    await assert.rejects(consumeSse(runtime, new AbortController().signal), candidate.error);
    assert.equal(canceled, true);
    assert.equal(released, true);
  }
});

test('SSE abort cancels a pending reader without awaiting source cleanup', async () => {
  let canceled = false;
  let connected!: () => void;
  const ready = new Promise<void>((resolve) => { connected = resolve; });
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
      return new Promise<void>(() => undefined);
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'web', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentRevision: () => 0,
    currentEtag: () => '',
    setSseConnected(value: boolean) { if (value) connected(); },
    recordSseEvent() {},
    logger,
  } as unknown as ProviderRuntime;
  const controller = new AbortController();
  const consuming = consumeSse(runtime, controller.signal);
  await ready;
  controller.abort(new Error('stop SSE'));
  await assert.rejects(within(consuming), /SSE stream closed/);
  assert.equal(canceled, true);
});

test('SSE error cleanup is interrupted by a later shutdown abort', async () => {
  let canceled = false;
  let released = false;
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      canceled = true;
      return new Promise<void>(() => undefined);
    },
  });
  const runtime = {
    config: {
      endpoint: 'https://flags.example.test', project: 'demo', environment: 'web',
      maxSseEventBytes: 1_024, timeoutMs: 60_000,
    },
    transport: { stream: async () => ({
      response: new Response(body, { status: 503, headers: { 'content-type': 'text/event-stream' } }),
      release() { released = true; },
    }) },
    currentRevision: () => 0,
    currentEtag: () => '',
    setSseConnected() {},
    recordSseEvent() {},
    logger,
  } as unknown as ProviderRuntime;
  const controller = new AbortController();
  const consuming = consumeSse(runtime, controller.signal);
  await until(() => canceled);
  controller.abort(new Error('shutdown'));
  await assert.rejects(within(consuming), /HTTP 503/);
  assert.equal(released, true);
});

test('SSE line limit applies to one-byte network chunks', async () => {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ <= 1_024) controller.enqueue(Uint8Array.of(0x61));
      else controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'web', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentRevision: () => 0,
    currentEtag: () => '',
    setSseConnected() {},
    recordSseEvent() {},
    logger,
  } as unknown as ProviderRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /SSE line exceeds/);
});

test('malformed SSE revision types never trigger refresh', async () => {
  let refreshes = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"revision":"2"}\n\n'));
      controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'web', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentRevision: () => 0,
    currentEtag: () => '',
    setSseConnected() {},
    recordSseEvent() {},
    refresh: async () => { refreshes++; },
    logger: { warn() {} },
  } as unknown as ProviderRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /SSE stream closed/);
  assert.equal(refreshes, 0);
});

test('one network chunk may contain many bounded SSE events', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ok\n\n'.repeat(300)));
      controller.close();
    },
  });
  const runtime = {
    config: { endpoint: 'https://flags.example.test', project: 'demo', environment: 'web', maxSseEventBytes: 1_024 },
    transport: { stream: async () => ({ response: new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), release() {} }) },
    currentRevision: () => 0,
    currentEtag: () => '',
    setSseConnected() {},
    recordSseEvent() {},
    logger,
  } as unknown as ProviderRuntime;
  await assert.rejects(consumeSse(runtime, new AbortController().signal), /^Error: SSE stream closed$/);
});

class SnapshotTransport implements HttpTransport {
  constructor(private readonly current: JsonObject) {}
  async fetch(input: string): Promise<Response> {
    if (input.endsWith('/snapshot')) return json(this.current, 200, { etag: String(this.current.etag) });
    return json({ error: 'not found' }, 404);
  }
}

class StreamingTransport implements HttpTransport {
  private revision = 1;
  lastEventId = '';

  async fetch(input: string, init: RequestInit): Promise<Response> {
    if (input.endsWith('/snapshot')) return json(snapshot(this.revision, this.revision === 2), 200, { etag: `snapshot-${this.revision}` });
    if (!input.endsWith('/events')) return json({ error: 'not found' }, 404);
    this.lastEventId ||= new Headers(init.headers).get('last-event-id') ?? '';
    const signal = init.signal;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.revision = 2;
        controller.enqueue(new TextEncoder().encode('id: 2\nevent: snapshot\ndata: {"revision":2,"etag":"snapshot-2"}\n\n'));
        signal?.addEventListener('abort', () => controller.close(), { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
}

class DelayedSnapshotTransport implements HttpTransport {
  pause = false;
  readonly started: Promise<void>;
  private start!: () => void;
  private readonly released: Promise<void>;
  private finish!: () => void;

  constructor() {
    this.started = new Promise((resolve) => { this.start = resolve; });
    this.released = new Promise((resolve) => { this.finish = resolve; });
  }

  release(): void { this.finish(); }

  async fetch(input: string): Promise<Response> {
    if (!input.endsWith('/snapshot')) return json({ error: 'not found' }, 404);
    if (this.pause) {
      this.start();
      await this.released;
    }
    return json(snapshot(this.pause ? 2 : 1, this.pause), 200, { etag: this.pause ? 'snapshot-2' : 'snapshot-1' });
  }
}

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  private nextRead: ((key: string) => void) | undefined;
  private afterNextRead: ((key: string) => void) | undefined;
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null {
    const hook = this.nextRead;
    this.nextRead = undefined;
    hook?.(key);
    const value = this.values.get(key) ?? null;
    const after = this.afterNextRead;
    this.afterNextRead = undefined;
    after?.(key);
    return value;
  }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, value); }
  onNextRead(hook: (key: string) => void): void { this.nextRead = hook; }
  onAfterNextRead(hook: (key: string) => void): void { this.afterNextRead = hook; }
}

class ReadFailureStorage extends MemoryStorage {
  override getItem(_key: string): string | null { throw new Error('storage read failed'); }
}

function versionEntryKey(storage: Storage): string {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  const key = keys.find((candidate) => candidate?.includes(':revision:') && !candidate.includes(':age:'));
  assert(key);
  return key;
}

function snapshot(revision: number, enabled: boolean): JsonObject {
  return withChecksum({
    schemaVersion: 1,
    evaluatorVersion: 1,
    project: 'demo',
    environment: 'web',
    revision,
    etag: `snapshot-${revision}`,
    flags: {
      feature: {
        key: 'feature', type: 'boolean', enabled: true, offVariant: enabled ? 'on' : 'off', variants: { on: true, off: false },
      },
    },
  });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert(condition());
}

async function within<T>(promise: Promise<T>, duration = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('operation timed out')), duration); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

for (const project of ['', 'checkout']) {
  test(`DataWay snapshot and offline cache with project ${JSON.stringify(project)}`, async (t) => {
    const raw = await readFile(new URL('testdata/snapshot-integrity/backend-checksum.json', new URL('../../', import.meta.url)), 'utf8');
    const cache = new BrowserStorageCache(new MemoryStorage(), undefined, 'prod');
    let status = 200;
    let requested: URL | undefined;
    const config = {
      endpoint: 'https://site.invalid', clientToken: 'tok', project, environment: 'prod', cache, applicationId: 'app',
      refreshIntervalMs: 3_600_000, disableSse: true, logger,
      transport: { async fetch(url: string) {
        requested = new URL(url);
        return new Response(raw, { status });
      } },
    };
    const provider = new GFeatureWebProvider(config);
    await provider.initialize({});
    assert.equal(requested?.searchParams.get('project'), project || null);
    assert.equal(requested?.searchParams.get('environment'), 'prod');
    assert.equal((await provider.resolveStringEvaluation('layout', '?', {}, logger)).value, '紧凑');
    await provider.onClose();
    for (const override of [{ clientToken: '', project: 'other' }, { environment: 'wrong' }]) {
      const other = new GFeatureWebProvider({ ...config, ...override });
      try { await assert.rejects(other.initialize({}), /scope/); }
      finally { await other.onClose(); }
    }
    status = 503;
    const restored = new GFeatureWebProvider(config);
    t.after(() => restored.onClose());
    await restored.initialize({});
    assert.equal(restored.diagnostics().snapshotSource, SnapshotSource.Cache);
    assert.equal(restored.diagnostics().revision, 5);
    for (const override of [{ endpoint: 'https://elsewhere.invalid' }, { clientToken: 'other' }, { applicationId: 'other' }]) {
      const other = new GFeatureWebProvider({ ...config, ...override });
      try { await assert.rejects(other.initialize({}), /503/); }
      finally { await other.onClose(); }
    }
    status = 403;
    await assert.rejects(restored.refresh(), /403/);
    status = 503;
    const denied = new GFeatureWebProvider(config);
    try { await assert.rejects(denied.initialize({}), /503/); }
    finally { await denied.onClose(); }
  });
}

test('DataWay OFREP sends project only when provided and evaluates ordinary responses', async () => {
  for (const project of [undefined, 'shopping']) {
    const paths: string[] = [];
    const config = {
      endpoint: 'https://site.invalid', clientToken: 'tok', environment: 'prod', applicationId: 'app',
      ...(project ? { project } : {}), mode: Mode.RemoteOfrep, disableSse: true,
      refreshIntervalMs: 3_600_000, logger,
      transport: { async fetch(url: string) {
        const request = new URL(url);
        assert.equal(request.searchParams.get('project'), project ?? null);
        assert.equal(request.searchParams.get('environment'), 'prod');
        paths.push(request.pathname);
        if (request.pathname.endsWith('/healthz')) return new Response();
        const flag = { key: 'checkout', value: true, variant: 'on', reason: 'TARGETING_MATCH' };
        return Response.json({ flags: [flag], metadata: { revision: 7 } });
      } },
    };
    const provider = new GFeatureWebProvider(config);
    try {
      const ctx = { targetingKey: 'pro' };
      await provider.initialize(ctx);
      const result = await provider.resolveBooleanEvaluation('checkout', false, ctx, logger);
      assert.equal(result.value, true);
      assert.equal(result.variant, 'on');
      assert.deepEqual(paths, ['/v1/gfeature/healthz', '/v1/gfeature/ofrep/v1/evaluate/flags']);
    } finally { await provider.onClose(); }
  }
});
