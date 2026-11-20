import type { ResolvedConfig } from './config.js';
import { ProviderState, SnapshotSource, type Diagnostics, type Resolution } from './types.js';

export class RuntimeState {
  initialized = false;
  stopping = false;
  stale = false;
  source = SnapshotSource.None;
  loadedAt: Date | undefined;
  lastRefreshAt: Date | undefined;
  lastError = '';
  lastErrorAt: Date | undefined;
  lastErrorOperation = '';
  sseConnected = false;
  lastSseEventAt: Date | undefined;

  constructor(private readonly config: ResolvedConfig) {}

  load(source: SnapshotSource, at = new Date()): void {
    this.source = source;
    this.loadedAt = new Date(at);
  }

  initialize(): void {
    this.initialized = true;
    this.stopping = false;
    if (!this.lastRefreshAt && this.loadedAt) this.lastRefreshAt = new Date(this.loadedAt);
  }

  beginShutdown(): void { this.stopping = true; this.initialized = false; }
  finishShutdown(): void { this.stopping = false; this.sseConnected = false; }

  refreshSuccess(source: SnapshotSource, dataLoaded: boolean): boolean {
    const wasStale = this.stale;
    const now = new Date();
    this.lastRefreshAt = now;
    if (dataLoaded) this.load(source, now);
    else this.source = source;
    this.stale = false;
    this.clearError('refresh');
    return wasStale;
  }

  refreshFailure(error: unknown, hasData: boolean): boolean {
    const wasStale = this.stale;
    this.stale = hasData;
    this.failure('refresh', message(error));
    return wasStale;
  }

  failure(operation: string, error: string): void {
    this.lastError = error;
    this.lastErrorAt = new Date();
    this.lastErrorOperation = operation;
  }

  clearError(operation: string): void {
    if (this.lastErrorOperation !== operation) return;
    this.lastError = '';
    this.lastErrorAt = undefined;
    this.lastErrorOperation = '';
  }

  maxStaleExceeded(): boolean {
    if (!this.stale || !this.lastRefreshAt) return false;
    const age = Date.now() - this.lastRefreshAt.getTime();
    return age < 0 || age > this.config.maxStaleMs;
  }

  applyFreshness(result: Resolution): void {
    if (this.stale && !result.errorCode) {
      result.metadata['gfeature.evaluation_reason'] = result.reason;
      result.reason = 'STALE';
    }
    if (this.loadedAt) result.metadata['gfeature.snapshot_age_ms'] = Math.max(0, Date.now() - this.loadedAt.getTime());
  }

  setSseConnected(connected: boolean): void {
    this.sseConnected = connected;
    if (connected) this.clearError('sse');
  }

  recordSseEvent(): void { this.lastSseEventAt = new Date(); }

  diagnostics(revision: number, etag: string): Diagnostics {
    let state = ProviderState.NotReady;
    if (this.stopping) state = ProviderState.Stopping;
    else if (this.initialized && this.stale) state = ProviderState.Stale;
    else if (this.initialized) state = ProviderState.Ready;
    return {
      state,
      mode: this.config.mode,
      project: this.config.project,
      environment: this.config.environment,
      revision,
      etag,
      snapshotSource: this.source,
      ...(this.loadedAt ? { loadedAt: new Date(this.loadedAt) } : {}),
      ...(this.lastRefreshAt ? { lastRefreshAt: new Date(this.lastRefreshAt) } : {}),
      lastError: this.lastError,
      ...(this.lastErrorAt ? { lastErrorAt: new Date(this.lastErrorAt) } : {}),
      lastErrorOperation: this.lastErrorOperation,
      sseConnected: this.sseConnected,
      ...(this.lastSseEventAt ? { lastSseEventAt: new Date(this.lastSseEventAt) } : {}),
    };
  }
}

export function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
