import type { ResolvedConfig } from './config.js';
import { DeliveryWorkers } from './delivery.js';
import { utf8Length } from './encoding.js';
import { changedFlagKeys, sameRevision } from './revision.js';
import { errorResolution } from './resolution.js';
import { checkpointForSnapshot } from './revision-guard.js';
import type { ProviderRuntime, RuntimeEvents } from './runtime-contract.js';
import { message, RuntimeState } from './runtime-state.js';
import { Snapshot } from './snapshot.js';
import { parseJsonObject } from './strict-json.js';
import { Telemetry } from './telemetry.js';
import { Transport } from './transport.js';
import { SnapshotSource, type Diagnostics, type JsonObject, type JsonValue, type Resolution, type TrustedKey } from './types.js';

// RFC 9110 entity-tag syntax. Preserve legacy unquoted snapshot tags verbatim.
function tagForWeakComparison(tag: string): string {
  return /^W\/"[!\x23-\x7e\x80-\xff]*"$/.test(tag) ? tag.slice(2) : tag;
}

export class SnapshotRuntime implements ProviderRuntime {
  readonly transport: Transport;
  readonly logger;
  private readonly state: RuntimeState;
  private readonly initial?: Snapshot;
  private snapshot: Snapshot | undefined;
  private emptyRevision = 0;
  private empty = false;
  // Without a usable snapshot a failed refresh emits Error, not Stale. Keep
  // this transition separate from lastError, which SSE can overwrite.
  private refreshError = false;
  private cacheEpoch: string | undefined;
  private generation = 0;
  private workers: DeliveryWorkers | undefined;
  private initializing: Promise<boolean> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private rejectedPayload: string | undefined;

  constructor(readonly config: ResolvedConfig, readonly telemetry: Telemetry, private readonly events: RuntimeEvents) {
    this.transport = new Transport(config);
    this.logger = config.logger;
    this.state = new RuntimeState(config);
    if (config.initialSnapshot) this.initial = new Snapshot(config.initialSnapshot);
  }

  async initialize(_context: JsonObject): Promise<boolean> {
    if (this.closed) throw new Error('provider is shut down');
    if (this.state.initialized) return this.state.stale;
    if (this.initializing) return this.initializing;
    const operation = this.initializeOnce();
    this.initializing = operation;
    try { return await operation; }
    finally { if (this.initializing === operation) this.initializing = undefined; }
  }

  private async initializeOnce(): Promise<boolean> {
    await this.enqueue(async () => {
      if (this.closed) throw new Error('provider is shut down');
      this.syncInvalidation();
      if (this.initial && !this.snapshot && this.cacheEpoch === undefined) {
        const generation = this.generation;
        this.verifyScope(this.initial);
        await this.initial.verify({}, this.config.requireSignedSnapshots);
        await this.guardSnapshot(this.initial);
        this.syncInvalidation();
        if (generation === this.generation) {
          this.snapshot = this.initial;
          this.state.load(SnapshotSource.Initial);
        }
      }
      await this.loadCache();
    });
    if (this.closed) throw new Error('provider is shut down');
    if (this.config.endpoint) {
      try { await this.refresh(false); }
      catch (error) { if (!this.snapshot) throw new Error(`initial snapshot refresh failed: ${message(error)}`, { cause: error }); }
    }
    if (this.closed) throw new Error('provider is shut down');
    if (!this.snapshot && !this.empty) throw new Error('no valid snapshot is available');
    if (!this.config.endpoint && this.state.source === SnapshotSource.Cache) {
      this.state.failure('refresh', 'using cached snapshot without an endpoint');
      this.state.stale = true;
    }
    this.state.initialize();
    if (this.config.endpoint) { this.workers = new DeliveryWorkers(this); this.workers.start(); }
    return this.state.stale;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    const wasActive = this.state.initialized || this.workers !== undefined;
    if (wasActive) this.state.beginShutdown();
    await this.initializing?.catch(() => undefined);
    await this.workers?.stop();
    this.workers = undefined;
    await this.queue;
    if (wasActive) this.state.finishShutdown();
  }

  async refresh(emitEvents = true): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    if (!this.config.endpoint) throw new Error('refresh requires an endpoint');
    await this.enqueue(() => this.telemetry.operation('gfeature.snapshot.refresh', async () => {
      if (this.closed) throw new Error('provider is shut down');
      try { await this.fetchSnapshot(emitEvents); }
      catch (error) { this.markRefreshFailure(error, emitEvents); throw error; }
    }));
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const queued = this.queue.then(operation);
    this.queue = queued.catch(() => undefined);
    return queued;
  }

  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject, failure?: Resolution<T>): Resolution<T> {
    if (!this.state.initialized || this.closed) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    try { this.syncInvalidation(); }
    catch { return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'snapshot cache invalidation is unavailable'); }
    if (this.empty) return errorResolution(defaultValue, 'FLAG_NOT_FOUND', 'snapshot view is empty');
    if (!this.snapshot) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider has no usable snapshot');
    if (this.state.maxStaleExceeded()) return errorResolution(defaultValue, 'GENERAL', 'snapshot exceeded max stale duration');
    const result = failure ?? this.snapshot.evaluate(flagKey, defaultValue, context);
    if (result.errorCode) this.snapshot.annotateFallback(flagKey, result);
    this.state.applyFreshness(result);
    return result;
  }

  readyForEvaluation(): boolean { return this.state.initialized && !this.closed; }
  isClosed(): boolean { return this.closed; }

  diagnostics(): Diagnostics {
    return this.state.diagnostics(this.currentRevision(), this.currentEtag(), this.refreshError);
  }
  currentRevision(): number { return this.snapshot?.revision ?? (this.empty ? this.emptyRevision : 0); }
  currentEtag(): string { return this.snapshot?.etag ?? ''; }
  setSseConnected(connected: boolean): void { this.state.setSseConnected(connected); }
  recordSseEvent(type: string): void { this.state.recordSseEvent(); this.telemetry.recordSseEvent(type); }
  clearError(operation: string): void { this.state.clearError(operation); }

  recordError(operation: string, error: unknown): void {
    this.state.failure(operation, message(error));
    this.logger.warn('gfeature operation failed', error);
  }

  async updateTrustedSigningKeys(_keys: Record<string, TrustedKey>): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    throw new Error('snapshot signing is disabled');
  }

  private async loadCache(): Promise<void> {
    if (!this.config.cache) return;
    const generation = this.generation;
    let cached;
    try { cached = await this.config.cache.load(); }
    catch (error) {
      this.logger.warn('gfeature cache load failed', error);
      return;
    }
    if (!cached) return;
    let snapshot: Snapshot;
    try {
      if (utf8Length(cached.payload) > this.config.maxPayloadBytes) throw new Error(`cache exceeds ${this.config.maxPayloadBytes} bytes`);
      snapshot = Snapshot.fromJson(cached.payload);
      await snapshot.verifyDeliveredIntegrity({}, this.config.requireSignedSnapshots);
      this.verifyScope(snapshot);
    } catch (error) {
      this.rejectedPayload = cached.payload;
      this.logger.warn('gfeature cached snapshot was rejected', error);
      return;
    }
    try {
      if (this.snapshot && this.snapshot.revision >= snapshot.revision) return;
      await this.guardSnapshot(snapshot);
      this.syncInvalidation();
      if (generation !== this.generation) return;
      this.snapshot = snapshot;
      const generatedAt = snapshot.generatedAt?.getTime();
      this.state.load(SnapshotSource.Cache, new Date(generatedAt === undefined ? cached.storedAt : Math.min(cached.storedAt, generatedAt)));
    } catch (error) {
      this.logger.warn('gfeature cached snapshot was rejected', error);
    }
  }

  authorizationGeneration(): number {
    this.syncInvalidation();
    return this.generation;
  }

  async invalidateSseAuthorization(status: number, generation: number): Promise<void> {
    if (this.closed || this.authorizationGeneration() !== generation) return;
    await this.invalidate();
    this.markRefreshFailure(new Error(`SSE authorization failed: HTTP ${status}`), true);
  }

  private syncInvalidation(): void {
    const state = this.config.cache?.invalidation?.();
    if (state?.epoch !== this.cacheEpoch) {
      this.clearSnapshot();
      this.cacheEpoch = state?.epoch;
    }
    this.emptyRevision = Math.max(this.emptyRevision, state?.emptyRevision ?? 0);
  }

  private clearSnapshot(): void {
    this.generation += 1;
    this.snapshot = undefined;
    this.empty = false;
    this.state.source = SnapshotSource.None;
    this.state.loadedAt = undefined;
  }

  private async invalidate(emptyRevision?: number): Promise<void> {
    this.clearSnapshot();
    if (this.config.cache?.invalidate) {
      const state = await this.config.cache.invalidate(emptyRevision);
      this.cacheEpoch = state.epoch;
    } else {
      await this.config.cache?.clear?.();
    }
  }

  private async fetchSnapshot(emitEvents: boolean): Promise<void> {
    this.syncInvalidation();
    const generation = this.generation;
    const cacheEpoch = this.cacheEpoch;
    const current = this.snapshot;
    const headers: Record<string, string> = {};
    if (current?.etag) headers['if-none-match'] = current.etag;
    const response = await this.transport.request(
      'GET',
      this.config.clientToken ? `${this.config.endpoint}/snapshot` : `${this.config.endpoint}/api/v1/runtime/projects/${encodeURIComponent(this.config.project)}/environments/${encodeURIComponent(this.config.environment)}/snapshot`,
      undefined,
      headers,
      true,
    );
    this.syncInvalidation();
    if (generation !== this.generation) throw new Error('snapshot response was superseded by invalidation');
    const responseEtag = response.headers.get('etag');
    if (response.status === 304) {
      if (!current?.etag) throw new Error('snapshot endpoint returned 304 without a current snapshot ETag');
      if (responseEtag !== null && tagForWeakComparison(responseEtag) !== tagForWeakComparison(current.etag)) {
        throw new Error('304 response ETag does not match the conditional request');
      }
      this.markRefreshSuccess(current.revision, emitEvents, false);
      await this.saveCache(current, cacheEpoch);
      return;
    }
    if (response.status !== 200) {
      const revision = response.status === 404 ? emptyViewRevision(response.body) : undefined;
      if (revision !== undefined) {
        if (revision < this.emptyRevision || (current && revision <= current.revision)) {
          throw new Error('VIEW_EMPTY revision is older than or conflicts with an applied revision');
        }
        const changed = !this.empty || revision !== this.emptyRevision;
        this.emptyRevision = revision;
        if (changed) await this.invalidate(revision);
        this.empty = true;
        this.markRefreshSuccess(revision, emitEvents, false, !!current);
        if (emitEvents && current) this.events.changed(Object.keys(current.data.flags as JsonObject).sort(), revision);
        return;
      }
      if (response.status < 500 && response.status !== 408 && response.status !== 429) await this.invalidate();
      throw new Error(`snapshot endpoint returned HTTP ${response.status}`);
    }
    const candidate = Snapshot.fromJson(response.body);
    await candidate.verifyDeliveredIntegrity({}, this.config.requireSignedSnapshots);
    this.verifyScope(candidate);
    if (responseEtag !== null && tagForWeakComparison(responseEtag) !== tagForWeakComparison(candidate.etag)) {
      throw new Error('snapshot response ETag does not match the snapshot document');
    }
    if (candidate.revision <= this.emptyRevision) throw new Error('snapshot revision is at or below the empty-view revision');
    if (current && candidate.revision < current.revision) throw new Error(`snapshot revision regressed from ${current.revision} to ${candidate.revision}`);
    if (current && candidate.revision === current.revision && !sameRevision(current, candidate)) throw new Error(`snapshot revision ${candidate.revision} changed immutable content`);
    await this.guardSnapshot(candidate);
    this.syncInvalidation();
    if (generation !== this.generation) throw new Error('snapshot response was superseded by invalidation');
    const wasEmpty = this.empty;
    this.empty = false;
    this.snapshot = candidate;
    this.markRefreshSuccess(candidate.revision, emitEvents, true, wasEmpty);
    if (emitEvents && wasEmpty) this.events.changed(Object.keys(candidate.data.flags as JsonObject).sort(), candidate.revision);
    else if (emitEvents && current && current.revision !== candidate.revision) this.events.changed(changedFlagKeys(current, candidate), candidate.revision);
    await this.saveCache(candidate, cacheEpoch);
  }

  private async saveCache(snapshot: Snapshot, cacheEpoch: string | undefined): Promise<void> {
    if (!this.config.cache) return;
    const payload = snapshot.toJson();
    if (utf8Length(payload) > this.config.maxPayloadBytes) throw new Error(`snapshot exceeds ${this.config.maxPayloadBytes} bytes`);
    const validate = async (entryPayload: string): Promise<boolean> => {
      try {
        if (utf8Length(entryPayload) > this.config.maxPayloadBytes) return false;
        const parsed = Snapshot.fromJson(entryPayload);
        await parsed.verifyDeliveredIntegrity({}, this.config.requireSignedSnapshots);
        this.verifyScope(parsed);
        return true;
      } catch {
        return false;
      }
    };
    try {
      await snapshot.verifyDeliveredIntegrity({}, this.config.requireSignedSnapshots);
      await this.config.cache.save(payload, this.rejectedPayload, validate, cacheEpoch);
      this.rejectedPayload = undefined;
    } catch (error) {
      this.logger.warn('gfeature cache write failed', error);
    }
  }

  private markRefreshSuccess(revision: number, emitEvents: boolean, loaded: boolean, viewChanged = false): void {
    this.generation += 1;
    const wasStale = this.state.refreshSuccess(SnapshotSource.Endpoint, loaded);
    const notify = wasStale || this.refreshError || viewChanged;
    this.refreshError = false;
    if (emitEvents && notify) this.events.ready(revision);
  }

  private markRefreshFailure(error: unknown, emitEvents: boolean): void {
    const hadSnapshot = !!this.snapshot;
    const wasStale = this.state.refreshFailure(error, hadSnapshot);
    this.logger.warn('gfeature snapshot refresh failed', error);
    if (emitEvents && hadSnapshot && !wasStale) this.events.stale(message(error));
    else if (emitEvents && !hadSnapshot) {
      this.refreshError = true;
      this.events.error(message(error));
    }
  }

  private verifyScope(snapshot: Snapshot): void {
    if (snapshot.environment !== this.config.environment || (!this.config.clientToken && snapshot.project !== this.config.project)) {
      throw new Error(`snapshot scope mismatch (project ${snapshot.project}, environment ${snapshot.environment})`);
    }
  }

  private async guardSnapshot(snapshot: Snapshot): Promise<void> {
    const guard = this.config.snapshotRevisionGuard;
    if (!guard) return;
    try { await guard.checkAndAdvance(checkpointForSnapshot(snapshot)); }
    catch (error) { throw new Error(`snapshot revision guard rejected checkpoint: ${message(error)}`, { cause: error }); }
  }
}

function emptyViewRevision(payload: Uint8Array): number | undefined {
  if (payload.byteLength > 4096) return undefined;
  try {
    const error = parseJsonObject(new TextDecoder('utf-8', { fatal: true }).decode(payload));
    const metadata = error.metadata;
    if (error.errorCode !== 'VIEW_EMPTY' || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
    const revision = metadata.revision;
    return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0 ? revision : undefined;
  } catch {
    return undefined;
  }
}
