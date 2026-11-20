import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ProviderEvents, type EventDetails, type Logger } from '@openfeature/web-sdk';
import { BrowserStorageCache, GFeatureWebProvider, SnapshotSource } from '../src/index.js';
import type { ProviderRuntime } from '../src/runtime-contract.js';
import { consumeSse } from '../src/sse.js';
import type { HttpTransport } from '../src/transport.js';
import type { JsonObject } from '../src/types.js';

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const ROOT = new URL('../../', import.meta.url);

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
  await conflictingCache.save(JSON.stringify(conflict));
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
    payload: JSON.stringify(cached),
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

test('trusted key updates are serialized behind snapshot refreshes', async () => {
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
    let updated = false;
    const update = provider.updateTrustedSigningKeys({ next: new Uint8Array(32) }).then(() => { updated = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(updated, false);
    transport.release();
    await Promise.all([refresh, update]);
    assert.equal(updated, true);
  } finally {
    await provider.onClose();
  }
});

test('trusted key updates cannot race past initial snapshot verification', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/integrity-v1/vector.json', ROOT), 'utf8')) as JsonObject;
  const signed = structuredClone(vector.snapshot as JsonObject);
  signed.integrity = {
    algorithm: 'sha256', canonicalization: 'JCS', checksum: String(vector.expectedChecksum),
    keyId: String(vector.keyId), signatureAlgorithm: 'ed25519', signature: String(vector.expectedSignature),
  };
  const seed = Buffer.from(String(vector.seedBase64), 'base64');
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8',
  });
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const nextDer = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  const provider = new GFeatureWebProvider({
    project: 'integrity', environment: 'test', initialSnapshot: signed,
    requireSignedSnapshots: true,
    trustedSigningKeys: { [String(vector.keyId)]: new Uint8Array(publicDer.subarray(-32)) },
    telemetry: { disabled: true },
  });
  try {
    const initializing = provider.initialize({});
    const update = provider.updateTrustedSigningKeys({ next: new Uint8Array(nextDer.subarray(-32)) });
    await initializing;
    await assert.rejects(update, /not trusted/);
    assert.equal(provider.diagnostics().revision, 1);
  } finally {
    await provider.onClose();
  }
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
  return {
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
  };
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
