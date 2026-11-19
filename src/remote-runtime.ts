import type { ResolvedConfig } from './config.js';
import { DeliveryWorkers } from './delivery.js';
import { canonicalize } from './jcs.js';
import { OfrepClient, remoteResolution, type RemoteFlag } from './ofrep.js';
import { errorResolution } from './resolution.js';
import type { ProviderRuntime, RuntimeEvents } from './runtime-contract.js';
import { message, RuntimeState } from './runtime-state.js';
import { clone } from './schema.js';
import { Telemetry } from './telemetry.js';
import { Transport } from './transport.js';
import { SnapshotSource, type Diagnostics, type JsonObject, type JsonValue, type Resolution } from './types.js';

export class RemoteRuntime implements ProviderRuntime {
  readonly transport: Transport;
  readonly logger;
  readonly ofrep: OfrepClient;
  private readonly state: RuntimeState;
  private flags = new Map<string, RemoteFlag>();
  private loaded = false;
  private context: JsonObject = {};
  private contextKey = '';
  private desiredContext: JsonObject = {};
  private contextVersion = 0;
  private revision = 0;
  private etag = '';
  private workers: DeliveryWorkers | undefined;
  private initializing: Promise<boolean> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(readonly config: ResolvedConfig, readonly telemetry: Telemetry, private readonly events: RuntimeEvents) {
    this.transport = new Transport(config);
    this.logger = config.logger;
    this.state = new RuntimeState(config);
    this.ofrep = new OfrepClient(config, this.transport, telemetry);
  }

  async initialize(context: JsonObject): Promise<boolean> {
    if (this.closed) throw new Error('provider is shut down');
    if (this.state.initialized) return this.state.stale;
    if (this.initializing) return this.initializing;
    const operation = this.initializeOnce(context);
    this.initializing = operation;
    try { return await operation; }
    finally { if (this.initializing === operation) this.initializing = undefined; }
  }

  private async initializeOnce(context: JsonObject): Promise<boolean> {
    const request = this.selectContext(context);
    await this.refreshContext(request.context, false, request.version);
    if (this.closed) throw new Error('provider is shut down');
    this.state.initialize();
    this.workers = new DeliveryWorkers(this);
    this.workers.start();
    return false;
  }

  async onContextChange(context: JsonObject): Promise<void> {
    if (this.closed) throw new Error('provider is shut down');
    const request = this.selectContext(context);
    await this.refreshContext(request.context, true, request.version);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.contextVersion++;
    const wasActive = this.state.initialized || this.workers !== undefined;
    if (wasActive) this.state.beginShutdown();
    await this.initializing?.catch(() => undefined);
    await this.workers?.stop();
    this.workers = undefined;
    await this.queue;
    if (wasActive) this.state.finishShutdown();
  }

  refresh(emitEvents = true): Promise<void> {
    if (this.closed) return Promise.reject(new Error('provider is shut down'));
    return this.refreshContext(clone(this.desiredContext), emitEvents, this.contextVersion);
  }

  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Resolution<T> {
    if (!this.state.initialized || this.closed) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider is not initialized');
    if (!this.loaded) return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'provider has no remote evaluation cache');
    if (serializedContext(context) !== this.contextKey) {
      return errorResolution(defaultValue, 'PROVIDER_NOT_READY', 'remote evaluation cache does not match the current context');
    }
    if (this.state.maxStaleExceeded()) return errorResolution(defaultValue, 'GENERAL', 'remote evaluation cache exceeded max stale duration');
    const result = remoteResolution(this.flags.get(flagKey), defaultValue);
    if (this.state.stale && !result.errorCode) result.reason = 'STALE';
    if (this.state.loadedAt) result.metadata['gfeature.snapshot_age_ms'] = Math.max(0, Date.now() - this.state.loadedAt.getTime());
    if (this.revision) result.metadata['gfeature.snapshot_revision'] = this.revision;
    return result;
  }

  readyForEvaluation(): boolean { return this.state.initialized && !this.closed; }
  isClosed(): boolean { return this.closed; }

  diagnostics(): Diagnostics { return this.state.diagnostics(this.revision, this.etag); }
  currentRevision(): number { return this.revision; }
  currentEtag(): string { return this.etag; }
  setSseConnected(connected: boolean): void { this.state.setSseConnected(connected); }
  recordSseEvent(type: string): void { this.state.recordSseEvent(); this.telemetry.recordSseEvent(type); }
  clearError(operation: string): void { this.state.clearError(operation); }

  recordError(operation: string, error: unknown): void {
    this.state.failure(operation, message(error));
    this.logger.warn('gfeature operation failed', error);
  }

  private selectContext(context: JsonObject): { context: JsonObject; version: number } {
    this.desiredContext = clone(context);
    this.contextVersion++;
    return { context: clone(this.desiredContext), version: this.contextVersion };
  }

  private refreshContext(context: JsonObject, emitEvents: boolean, version: number): Promise<void> {
    const operation = this.queue.then(() => this.telemetry.operation('gfeature.snapshot.refresh', async () => {
      if (this.closed) throw new Error('provider is shut down');
      try { await this.fetchEvaluations(context, emitEvents, version); }
      catch (error) {
        if (version === this.contextVersion) this.markRefreshFailure(error, emitEvents);
        throw error;
      }
    }));
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private async fetchEvaluations(context: JsonObject, emitEvents: boolean, version: number): Promise<void> {
    // Bulk results can change at a time-window boundary without a new snapshot
    // revision, so remote browser refreshes must not be short-circuited by ETag.
    const result = await this.ofrep.evaluateAll(context);
    if (version !== this.contextVersion) return;
    if (this.revision && result.revision < this.revision) {
      throw new Error(`remote revision regressed from ${this.revision} to ${result.revision}`);
    }
    const changed = changedKeys(this.flags, result.flags);
    const wasStale = this.state.refreshSuccess(SnapshotSource.Remote, true);
    this.flags = result.flags;
    this.loaded = true;
    this.context = clone(context);
    this.contextKey = serializedContext(this.context);
    this.revision = result.revision;
    this.etag = result.etag;
    if (emitEvents && wasStale) this.events.ready(this.revision);
    if (emitEvents && changed.length) this.events.changed(changed, this.revision);
  }

  private markRefreshFailure(error: unknown, emitEvents: boolean): void {
    const hasData = this.loaded;
    const wasStale = this.state.refreshFailure(error, hasData);
    this.logger.warn('gfeature remote refresh failed', error);
    if (emitEvents && hasData && !wasStale) this.events.stale(message(error));
    else if (emitEvents && !hasData) this.events.error(message(error));
  }
}

function changedKeys(current: Map<string, RemoteFlag>, next: Map<string, RemoteFlag>): string[] {
  if (!current.size) return [];
  const changed: string[] = [];
  for (const key of new Set([...current.keys(), ...next.keys()])) {
    if (serialized(current.get(key)) !== serialized(next.get(key))) changed.push(key);
  }
  return changed.sort();
}

function serialized(value: RemoteFlag | undefined): string {
  return value === undefined ? '' : canonicalize(JSON.parse(JSON.stringify(value)) as JsonObject);
}

function serializedContext(value: JsonObject): string { return canonicalize(value); }
