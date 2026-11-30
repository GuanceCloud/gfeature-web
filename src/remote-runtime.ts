import type { ResolvedConfig } from './config.js';
import { DeliveryWorkers } from './delivery.js';
import { contextObject } from './context.js';
import { canonicalize } from './jcs.js';
import { AuthorizationError, OfrepClient, remoteResolution, type RemoteFlag } from './ofrep.js';
import { errorResolution } from './resolution.js';
import type { ProviderRuntime, RuntimeEvents } from './runtime-contract.js';
import { message, RuntimeState } from './runtime-state.js';
import { clone } from './schema.js';
import { Telemetry } from './telemetry.js';
import { Transport } from './transport.js';
import { SnapshotSource, type Diagnostics, type JsonObject, type JsonValue, type Resolution } from './types.js';

interface ContextCache {
  key: string;
  context: JsonObject;
  state: RuntimeState;
  flags?: Map<string, RemoteFlag>;
  revision: number;
  etag: string;
  loading?: Promise<void>;
  queue?: Promise<void>;
}

export class RemoteRuntime implements ProviderRuntime {
  readonly transport: Transport;
  readonly logger;
  private readonly ofrep: OfrepClient;
  private readonly state: RuntimeState;
  private readonly caches = new Map<string, ContextCache>();
  private requestSequence = 0;
  private lastAuthorizedRequest = 0;
  private revocation = 0;
  private revision = 0;
  private etag = '';
  private workers: DeliveryWorkers | undefined;
  private startupHealth: Promise<void> | undefined;
  private readonly pending = new Set<Promise<void>>();
  private closed = false;

  constructor(readonly config: ResolvedConfig, readonly telemetry: Telemetry, private readonly events: RuntimeEvents) {
    this.transport = new Transport(config);
    this.logger = config.logger;
    this.state = new RuntimeState(config);
    this.ofrep = new OfrepClient(config, this.transport, telemetry);
  }

  async initialize(context: JsonObject): Promise<boolean> {
    if (this.closed) throw new Error('provider is shut down');
    const cache = this.cacheFor(context);
    if (cache.flags) return cache.state.stale;
    if (!this.config.disableRemoteHealthCheck && !this.state.initialized) {
      this.startupHealth ??= this.checkHealth().catch(error => { this.startupHealth = undefined; throw error; });
      await this.startupHealth;
    }
    if (this.closed) throw new Error('provider is shut down');
    if (this.caches.get(cache.key) !== cache) return false;
    cache.loading ??= this.refreshContext(cache, this.state.initialized).finally(() => { delete cache.loading; });
    await cache.loading;
    return false;
  }

  startWorkers(): void {
    if (this.closed || this.workers) return;
    this.workers = new DeliveryWorkers(this);
    this.workers.start();
  }

  async checkHealth(): Promise<void> {
    const request = ++this.requestSequence;
    try {
      await this.ofrep.checkHealth();
      if (request < this.revocation) throw new Error('authorization changed during health check');
      this.clearError('health');
    } catch (error) {
      if (error instanceof AuthorizationError) this.revoke(request, error);
      this.recordError('health', error);
      throw error;
    }
  }

  async onContextChange(context: JsonObject, previousKey: string | undefined, stillActive: boolean): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    const previousFlags = previousKey === undefined ? undefined : this.caches.get(previousKey)?.flags;
    const cache = this.cacheFor(context);
    if (previousKey !== undefined && cache.key !== previousKey && !stillActive) this.releaseContext(previousKey);
    if (!this.state.initialized) {
      await this.initialize(context);
      return;
    }
    await this.refreshContext(cache, true, previousFlags);
  }

  releaseContext(key: string): void {
    this.caches.delete(key);
    this.state.stale = [...this.caches.values()].some(cache => cache.state.stale);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.caches.clear();
    const wasActive = this.state.initialized || this.workers !== undefined;
    if (wasActive) this.state.beginShutdown();
    await this.startupHealth?.catch(() => undefined);
    await this.workers?.stop();
    this.workers = undefined;
    await Promise.allSettled(this.pending);
    if (wasActive) this.state.finishShutdown();
  }

  async refresh(emitEvents = true): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    if (!this.state.initialized && !this.config.disableRemoteHealthCheck && !this.startupHealth) {
      await this.checkHealth();
    }
    const results = await Promise.allSettled([...this.caches.values()].map(cache => this.refreshContext(cache, emitEvents)));
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Resolution<T> {
    if (!this.state.initialized || this.closed) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    const cache = this.caches.get(canonicalize(context));
    if (!cache?.flags) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'no remote evaluation cache for this context');
    if (cache.state.maxStaleExceeded()) return errorResolution(defaultValue, 'GENERAL', 'remote evaluation cache exceeded max stale duration');
    const result = remoteResolution(cache.flags.get(flagKey), defaultValue);
    cache.state.applyFreshness(result);
    result.metadata['gfeature.snapshot_revision'] = cache.revision;
    return result;
  }

  readyForEvaluation(): boolean { return this.state.initialized && !this.closed; }
  isClosed(): boolean { return this.closed; }

  diagnostics(context?: JsonObject): Diagnostics {
    const cache = context && this.caches.get(canonicalize(context));
    return (cache?.state ?? this.state).diagnostics(cache?.revision ?? this.revision, cache?.etag ?? this.etag);
  }
  currentRevision(): number { return this.revision; }
  currentEtag(): string { return this.etag; }
  setSseConnected(connected: boolean): void { this.state.setSseConnected(connected); }
  recordSseEvent(type: string): void { this.state.recordSseEvent(); this.telemetry.recordSseEvent(type); }
  clearError(operation: string): void { this.state.clearError(operation); }

  recordError(operation: string, error: unknown): void {
    this.state.failure(operation, message(error));
    this.logger.warn('gfeature operation failed', error);
  }

  authorizationGeneration(): number { return ++this.requestSequence; }

  async invalidateSseAuthorization(status: number, request: number): Promise<void> {
    if (request >= this.lastAuthorizedRequest) this.revoke(request, new AuthorizationError(status));
  }

  private revoke(request: number, error: AuthorizationError): void {
    if (this.closed || request < this.revocation) return;
    // A denial invalidates every bulk request already in flight for this credential.
    this.revocation = ++this.requestSequence;
    this.lastAuthorizedRequest = 0;
    this.revision = 0;
    this.etag = '';
    this.startupHealth = undefined;
    this.state.initialized = false;
    this.state.source = SnapshotSource.None;
    this.state.loadedAt = undefined;
    this.state.lastRefreshAt = undefined;
    this.state.refreshFailure(error, false);
    for (const cache of this.caches.values()) {
      delete cache.flags;
      cache.revision = 0;
      cache.etag = '';
      cache.state = new RuntimeState(this.config);
      cache.state.refreshFailure(error, false);
    }
    for (const cache of this.caches.values()) this.events.error(error.message, cache.key);
  }

  private cacheFor(context: JsonObject): ContextCache {
    const key = canonicalize(context);
    let cache = this.caches.get(key);
    if (!cache) {
      cache = { key, context: clone(context), state: new RuntimeState(this.config), revision: 0, etag: '' };
      this.caches.set(key, cache);
    }
    return cache;
  }

  private refreshContext(cache: ContextCache, emitEvents: boolean, previousFlags?: Map<string, RemoteFlag>): Promise<void> {
    const operation = (cache.queue ?? Promise.resolve()).then(() => this.telemetry.operation('gfeature.snapshot.refresh', async () => {
      if (this.closed) throw new Error('provider is shut down');
      const generation = this.revocation;
      try { await this.fetchEvaluations(cache, emitEvents, previousFlags); }
      catch (error) {
        if (this.caches.get(cache.key) !== cache && !this.closed) return;
        if (generation === this.revocation && !(error instanceof AuthorizationError)) this.markRefreshFailure(cache, error, emitEvents);
        throw error;
      }
    }));
    this.pending.add(operation);
    cache.queue = operation.catch(() => undefined).then(() => { this.pending.delete(operation); });
    return operation;
  }

  private async fetchEvaluations(cache: ContextCache, emitEvents: boolean, previousFlags?: Map<string, RemoteFlag>): Promise<void> {
    // Bulk results can change at a time-window boundary without a new snapshot
    // revision, so remote browser refreshes must not be short-circuited by ETag.
    if (this.caches.get(cache.key) !== cache) return;
    const request = ++this.requestSequence;
    let result;
    try {
      result = await this.ofrep.evaluateAll(cache.context);
    } catch (error) {
      if (error instanceof AuthorizationError) this.revoke(request, error);
      throw error;
    }
    if (request < this.revocation) throw new Error('authorization changed during bulk evaluation');
    const minimumRevision = this.revision;
    if (this.caches.get(cache.key) !== cache) return;
    if (result.revision < minimumRevision) {
      throw new Error(`remote revision regressed from ${minimumRevision} to ${result.revision}`);
    }
    this.lastAuthorizedRequest = Math.max(request, this.lastAuthorizedRequest);
    const baseline = cache.flags ?? previousFlags;
    const recovering = cache.state.lastErrorOperation === 'refresh' || (!this.state.initialized && !!this.workers);
    const changed = baseline ? changedKeys(baseline, result.flags) : recovering ? [...result.flags.keys()] : [];
    const revisionChanged = cache.revision !== result.revision;
    this.state.refreshSuccess(SnapshotSource.Remote, true);
    cache.state.initialize();
    cache.flags = result.flags;
    cache.revision = result.revision;
    cache.etag = result.etag;
    cache.state.refreshSuccess(SnapshotSource.Remote, true);
    this.state.stale = [...this.caches.values()].some(entry => entry.state.stale);
    if (result.revision >= this.revision) {
      this.revision = result.revision;
      this.etag = result.etag;
    }
    this.state.initialize();
    this.state.clearError('init');
    this.startWorkers();
    if (!emitEvents) return;
    if (recovering) this.events.ready(cache.revision, cache.key);
    if (changed.length) this.events.changed(changed, cache.revision, cache.key);
    else if (revisionChanged && !recovering) this.events.syncContext();
  }

  private markRefreshFailure(cache: ContextCache, error: unknown, emitEvents: boolean): void {
    const hasData = !!cache.flags;
    const wasStale = cache.state.refreshFailure(error, hasData);
    this.state.refreshFailure(error, hasData);
    this.state.stale = [...this.caches.values()].some(entry => entry.state.stale);
    this.logger.warn('gfeature remote refresh failed', error);
    if (emitEvents && hasData && !wasStale) this.events.stale(message(error), cache.key);
    else if (emitEvents && !hasData) this.events.error(message(error), cache.key);
  }
}

function changedKeys(current: Map<string, RemoteFlag>, next: Map<string, RemoteFlag>): string[] {
  const changed: string[] = [];
  for (const key of new Set([...current.keys(), ...next.keys()])) {
    if (serialized(current.get(key)) !== serialized(next.get(key))) changed.push(key);
  }
  return changed.sort();
}

function serialized(value: RemoteFlag | undefined): string {
  return value === undefined ? '' : canonicalize(JSON.parse(JSON.stringify(value)) as JsonObject);
}
