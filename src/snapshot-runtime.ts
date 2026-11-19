import type { ResolvedConfig } from './config.js';
import { DeliveryWorkers } from './delivery.js';
import { utf8Length } from './encoding.js';
import { changedFlagKeys, sameRevision } from './revision.js';
import { errorResolution } from './resolution.js';
import { checkpointForSnapshot } from './revision-guard.js';
import type { ProviderRuntime, RuntimeEvents } from './runtime-contract.js';
import { message, RuntimeState } from './runtime-state.js';
import { Snapshot } from './snapshot.js';
import { Telemetry } from './telemetry.js';
import { Transport } from './transport.js';
import { copyTrustedKeys } from './trusted-keys.js';
import { SnapshotSource, type Diagnostics, type JsonObject, type JsonValue, type Resolution, type TrustedKey } from './types.js';

export class SnapshotRuntime implements ProviderRuntime {
  readonly transport: Transport;
  readonly logger;
  private readonly state: RuntimeState;
  private readonly initial?: Snapshot;
  private snapshot?: Snapshot;
  private workers: DeliveryWorkers | undefined;
  private initializing: Promise<boolean> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private rejectedPayload: string | undefined;
  private trustedKeys: Record<string, TrustedKey>;

  constructor(readonly config: ResolvedConfig, readonly telemetry: Telemetry, private readonly events: RuntimeEvents) {
    this.transport = new Transport(config);
    this.logger = config.logger;
    this.state = new RuntimeState(config);
    this.trustedKeys = copyTrustedKeys(config.trustedSigningKeys);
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
      if (this.initial && !this.snapshot) {
        this.verifyScope(this.initial);
        await this.initial.verify(this.trustedKeys, this.config.requireSignedSnapshots);
        await this.guardSnapshot(this.initial);
        this.snapshot = this.initial;
        this.state.load(SnapshotSource.Initial);
      }
      await this.loadCache();
    });
    if (this.closed) throw new Error('provider is shut down');
    if (this.config.endpoint) {
      try { await this.refresh(false); }
      catch (error) { if (!this.snapshot) throw new Error(`initial snapshot refresh failed: ${message(error)}`, { cause: error }); }
    }
    if (this.closed) throw new Error('provider is shut down');
    if (!this.snapshot) throw new Error('no valid snapshot is available');
    if (!this.config.endpoint && this.state.source === SnapshotSource.Cache) {
      this.state.failure('refresh', 'using cached snapshot without an endpoint');
      this.state.stale = true;
    }
    this.state.initialize();
    if (this.config.endpoint) { this.workers = new DeliveryWorkers(this); this.workers.start(); }
    return this.state.stale;
  }

  async onContextChange(_context: JsonObject): Promise<void> {}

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

  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Resolution<T> {
    if (!this.state.initialized || this.closed) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    if (!this.snapshot) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider has no usable snapshot');
    if (this.state.maxStaleExceeded()) return errorResolution(defaultValue, 'GENERAL', 'snapshot exceeded max stale duration');
    const result = this.snapshot.evaluate(flagKey, defaultValue, context);
    if (this.state.stale && !result.errorCode) result.reason = 'STALE';
    if (this.state.loadedAt) result.metadata['gfeature.snapshot_age_ms'] = Math.max(0, Date.now() - this.state.loadedAt.getTime());
    return result;
  }

  readyForEvaluation(): boolean { return this.state.initialized && !this.closed; }
  isClosed(): boolean { return this.closed; }

  diagnostics(): Diagnostics { return this.state.diagnostics(this.currentRevision(), this.currentEtag()); }
  currentRevision(): number { return this.snapshot?.revision ?? 0; }
  currentEtag(): string { return this.snapshot?.etag ?? ''; }
  setSseConnected(connected: boolean): void { this.state.setSseConnected(connected); }
  recordSseEvent(type: string): void { this.state.recordSseEvent(); this.telemetry.recordSseEvent(type); }
  clearError(operation: string): void { this.state.clearError(operation); }

  recordError(operation: string, error: unknown): void {
    this.state.failure(operation, message(error));
    this.logger.warn('gfeature operation failed', error);
  }

  async updateTrustedSigningKeys(keys: Record<string, TrustedKey>): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    const copy = copyTrustedKeys(keys);
    for (const [key, value] of Object.entries(copy)) if (!key || !value) throw new Error(`trusted signing key ${JSON.stringify(key)} is invalid`);
    await this.enqueue(async () => {
      if (this.closed) throw new Error('provider is shut down');
      await this.snapshot?.verify(copy, this.config.requireSignedSnapshots);
      this.trustedKeys = copy;
    });
  }

  private async loadCache(): Promise<void> {
    if (!this.config.cache) return;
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
      await snapshot.verify(this.trustedKeys, this.config.requireSignedSnapshots);
      this.verifyScope(snapshot);
    } catch (error) {
      this.rejectedPayload = cached.payload;
      this.logger.warn('gfeature cached snapshot was rejected', error);
      return;
    }
    try {
      if (this.snapshot && this.snapshot.revision >= snapshot.revision) return;
      await this.guardSnapshot(snapshot);
      this.snapshot = snapshot;
      const generatedAt = snapshot.generatedAt?.getTime();
      this.state.load(SnapshotSource.Cache, new Date(generatedAt === undefined ? cached.storedAt : Math.min(cached.storedAt, generatedAt)));
    } catch (error) {
      this.logger.warn('gfeature cached snapshot was rejected', error);
    }
  }

  private async fetchSnapshot(emitEvents: boolean): Promise<void> {
    const current = this.snapshot;
    const headers: Record<string, string> = {};
    if (current?.etag) headers['if-none-match'] = current.etag;
    const response = await this.transport.request(
      'GET',
      this.config.clientToken ? `${this.config.endpoint}/snapshot` : `${this.config.endpoint}/api/v1/runtime/projects/${encodeURIComponent(this.config.project)}/environments/${encodeURIComponent(this.config.environment)}/snapshot`,
      undefined,
      headers,
    );
    if (response.status === 304) {
      if (!current) throw new Error('snapshot endpoint returned 304 without a current snapshot');
      const wasStale = this.state.refreshSuccess(SnapshotSource.Endpoint, false);
      if (emitEvents && wasStale) this.events.ready(current.revision);
      await this.saveCache(current);
      return;
    }
    if (response.status !== 200) throw new Error(`snapshot endpoint returned HTTP ${response.status}`);
    const candidate = Snapshot.fromJson(response.body);
    await candidate.verify(this.trustedKeys, this.config.requireSignedSnapshots);
    this.verifyScope(candidate);
    if (current && candidate.revision < current.revision) throw new Error(`snapshot revision regressed from ${current.revision} to ${candidate.revision}`);
    if (current && candidate.revision === current.revision && !sameRevision(current, candidate)) throw new Error(`snapshot revision ${candidate.revision} changed immutable content`);
    await this.guardSnapshot(candidate);
    const wasStale = this.state.refreshSuccess(SnapshotSource.Endpoint, true);
    this.snapshot = candidate;
    if (emitEvents && wasStale) this.events.ready(candidate.revision);
    if (emitEvents && current && current.revision !== candidate.revision) this.events.changed(changedFlagKeys(current, candidate), candidate.revision);
    await this.saveCache(candidate);
  }

  private async saveCache(snapshot: Snapshot): Promise<void> {
    if (!this.config.cache) return;
    const payload = snapshot.toJson();
    if (utf8Length(payload) > this.config.maxPayloadBytes) throw new Error(`snapshot exceeds ${this.config.maxPayloadBytes} bytes`);
    try {
      await this.config.cache.save(payload, this.rejectedPayload);
      this.rejectedPayload = undefined;
    } catch (error) {
      this.logger.warn('gfeature cache write failed', error);
    }
  }

  private markRefreshFailure(error: unknown, emitEvents: boolean): void {
    const hadSnapshot = !!this.snapshot;
    const wasStale = this.state.refreshFailure(error, hadSnapshot);
    this.logger.warn('gfeature snapshot refresh failed', error);
    if (emitEvents && hadSnapshot && !wasStale) this.events.stale(message(error));
    else if (emitEvents && !hadSnapshot) this.events.error(message(error));
  }

  private verifyScope(snapshot: Snapshot): void {
    if (snapshot.project !== this.config.project || snapshot.environment !== this.config.environment) {
      throw new Error(`snapshot scope is ${snapshot.project}/${snapshot.environment}, want ${this.config.project}/${this.config.environment}`);
    }
  }

  private async guardSnapshot(snapshot: Snapshot): Promise<void> {
    const guard = this.config.snapshotRevisionGuard;
    if (!guard) return;
    try { await guard.checkAndAdvance(checkpointForSnapshot(snapshot)); }
    catch (error) { throw new Error(`snapshot revision guard rejected checkpoint: ${message(error)}`, { cause: error }); }
  }
}
