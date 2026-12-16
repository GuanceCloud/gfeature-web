import {
  ErrorCode,
  MultiProvider,
  OpenFeature,
  OpenFeatureEventEmitter,
  ProviderEvents,
  type EvaluationContext,
  type Hook,
  type JsonValue as OpenFeatureJsonValue,
  type Logger,
  type Provider,
  type ResolutionDetails,
  type TrackingEventDetails,
} from '@openfeature/web-sdk';
import { observeBindings, enableContextFailover, hasMember, scopeEvent } from './bindings.js';
import type { GFeatureWebConfig } from './config.js';
import { resolveProviderConfig } from './config.js';
import { cachedContextKey, contextObject } from './context.js';
import { bindComposite, GuanceRumBridge, resolutionSource, rumSource, shouldReportInvalidTrack, trackCandidate } from './guance-rum.js';
import { matchesRuntimeType } from './validation.js';
import { errorResolution } from './resolution.js';
import { RemoteRuntime } from './remote-runtime.js';
import type { ProviderRuntime, RuntimeEvents } from './runtime-contract.js';
import { message } from './runtime-state.js';
import { SnapshotRuntime } from './snapshot-runtime.js';
import { Telemetry, TelemetryHook } from './telemetry.js';
import { decisionReporters } from './decision-observation.js';
import {
  Mode,
  type Diagnostics,
  type JsonObject,
  type JsonValue,
  type Resolution,
  type TrackingEvent,
  type TrustedKey,
} from './types.js';

export class GFeatureWebProvider implements Provider {
  readonly runsOn = 'client' as const;
  readonly metadata = { name: 'gfeature' } as const;
  readonly events = new OpenFeatureEventEmitter();
  readonly hooks: Hook[];
  private readonly config;
  private readonly telemetry: Telemetry;
  private readonly guanceRum: GuanceRumBridge | undefined;
  private readonly runtime: ProviderRuntime;
  private readonly sourceDiagnostics;
  private readonly domains = new Set<string | undefined>();
  private initializing: Promise<void> | undefined;
  private readonly remoteInitializations = new Set<Promise<void>>();
  private readonly pendingTracks = new Set<Promise<void>>();
  private readonly healthChecks = new Set<Promise<void>>();

  constructor(config: GFeatureWebConfig) {
    this.config = resolveProviderConfig(config);
    this.sourceDiagnostics = rumSource(this.config, context => this.runtime.diagnostics(context));
    this.telemetry = new Telemetry(this.config);
    if (this.telemetry.enabled) decisionReporters.set(this, this.telemetry);
    const events: RuntimeEvents = {
      syncContext: () => this.guanceRum?.syncContext(),
      stale: (eventMessage, key) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.Stale, scopeEvent({ message: eventMessage }, key)); },
      ready: (revision, key) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.Ready, scopeEvent({ message: 'gfeature refresh recovered', metadata: { revision } }, key)); },
      changed: (flagsChanged, revision, key) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.ConfigurationChanged, scopeEvent({ flagsChanged, message: 'gfeature configuration changed', metadata: { revision } }, key)); },
      error: (eventMessage, key) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.Error, scopeEvent({ message: eventMessage }, key)); },
    };
    this.runtime = this.config.mode === Mode.RemoteOfrep
      ? new RemoteRuntime(this.config, this.telemetry, events)
      : new SnapshotRuntime(this.config, this.telemetry, events);
    // Runtime construction can reject an invalid initial snapshot. Install
    // the shared client tracking observer only after that validation succeeds.
    this.guanceRum = this.config.guanceRum
      ? new GuanceRumBridge(this.config.guanceRum, this.metadata, domain => this.domains.add(domain), this.sourceDiagnostics, this.config.logger)
      : undefined;
    this.hooks = [
      ...(this.telemetry.enabled ? [new TelemetryHook(this.telemetry)] : []),
      ...(this.guanceRum ? [this.guanceRum.hook] : []),
    ];
    observeBindings(this, (domain, root) => {
      this.domains.add(domain);
      if (root instanceof MultiProvider) {
        bindComposite(root, this.guanceRum);
        if (this.runtime instanceof RemoteRuntime) enableContextFailover(root);
      }
      return context => {
        const key = cachedContextKey(context);
        if (key === undefined) return;
        const current = OpenFeature.getProvider(domain);
        const stillBound = current === this || this.isCompositeMember(current);
        if (!stillBound) this.domains.delete(domain);
        if (current === root && cachedContextKey(OpenFeature.getContext(domain)) === key) return;
        const active = [...this.domains].some(name => cachedContextKey(OpenFeature.getContext(name)) === key &&
          (OpenFeature.getProvider(name) === this || this.isCompositeMember(OpenFeature.getProvider(name))));
        this.guanceRum?.clearContext(key, active, [domain]);
        if (!active && this.runtime instanceof RemoteRuntime) this.runtime.releaseContext(key);
      };
    });
  }

  private isCompositeMember(provider: Provider): provider is MultiProvider {
    return provider instanceof MultiProvider && hasMember(provider, this);
  }

  async initialize(context?: EvaluationContext): Promise<void> {
    if (this.runtime.isClosed()) throw new Error('provider is shut down');
    if (this.runtime instanceof RemoteRuntime) {
      const operation = this.initializeOnce(context);
      this.remoteInitializations.add(operation);
      try { await operation; }
      finally { this.remoteInitializations.delete(operation); }
      return;
    }
    if (this.runtime.readyForEvaluation()) return;
    if (this.initializing) return this.initializing;
    const operation = this.initializeOnce(context);
    this.initializing = operation;
    try { await operation; }
    finally { if (this.initializing === operation) this.initializing = undefined; }
  }

  private async initializeOnce(context?: EvaluationContext): Promise<void> {
    try {
      const normalized = contextObject(context ?? {});
      await this.runtime.initialize(normalized);
      this.runtime.clearError('init');
      this.guanceRum?.syncContext();
    } catch (error) {
      if (this.runtime instanceof RemoteRuntime && [...this.domains].some(domain => this.isCompositeMember(OpenFeature.getProvider(domain)))) {
        this.runtime.startWorkers();
      }
      this.runtime.recordError('init', error);
      this.guanceRum?.syncContext();
      throw error;
    }
  }

  async onContextChange(oldContext: EvaluationContext, newContext: EvaluationContext): Promise<void> {
    if (this.initializing) await this.initializing;
    if (!this.guanceRum && this.config.mode !== Mode.RemoteOfrep) return;
    const previous = cachedContextKey(oldContext);
    const inactive = [...this.domains].filter(domain => {
      const provider = OpenFeature.getProvider(domain);
      return (provider !== this && !this.isCompositeMember(provider))
        || cachedContextKey(OpenFeature.getContext(domain)) !== previous;
    });
    const stillActive = previous !== undefined && inactive.length < this.domains.size;
    if (previous !== undefined && cachedContextKey(newContext) !== previous) {
      this.guanceRum?.clearContext(previous, stillActive, inactive);
    }
    if (this.runtime instanceof RemoteRuntime) {
      await this.runtime.onContextChange(contextObject(newContext), previous, stillActive);
    }
  }

  async onClose(): Promise<void> {
    this.domains.clear();
    // OpenFeature can make the replacement visible before shutdown completes.
    this.guanceRum?.close();
    const closing = this.runtime.shutdown();
    await Promise.allSettled([
      ...(this.initializing ? [this.initializing] : []),
      ...this.remoteInitializations,
      ...this.healthChecks,
      ...this.pendingTracks,
    ]);
    await closing;
  }

  resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, context: EvaluationContext, _logger: Logger): ResolutionDetails<boolean> {
    return this.resolveTyped(flagKey, defaultValue, context, 'boolean');
  }

  resolveStringEvaluation(flagKey: string, defaultValue: string, context: EvaluationContext, _logger: Logger): ResolutionDetails<string> {
    return this.resolveTyped(flagKey, defaultValue, context, 'string');
  }

  resolveNumberEvaluation(flagKey: string, defaultValue: number, context: EvaluationContext, _logger: Logger): ResolutionDetails<number> {
    return this.resolveTyped(flagKey, defaultValue, context, 'number');
  }

  resolveObjectEvaluation<T extends OpenFeatureJsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, _logger: Logger): ResolutionDetails<T> {
    return this.resolveTyped(flagKey, defaultValue as JsonValue, context, 'object') as ResolutionDetails<T>;
  }

  track(trackingEventName: string, context: EvaluationContext, trackingEventDetails: TrackingEventDetails = {}): void {
    let event: TrackingEvent;
    try {
      const normalizedContext = contextObject(context);
      const { value = 0, ...attributes } = trackingEventDetails;
      if (!Number.isFinite(value)) throw new Error('tracking value must be finite');
      event = {
        name: trackingEventName,
        targetingKey: typeof normalizedContext.targetingKey === 'string' ? normalizedContext.targetingKey : '',
        context: normalizedContext,
        value,
        attributes: contextObject(attributes),
      };
    } catch (error) {
      this.runtime.recordError('track', error);
      if (this.telemetry.enabled && shouldReportInvalidTrack(context)) this.telemetry.recordTracking(trackingEventName, error);
      return;
    }
    const commit = (handler = this.config.trackingHandler) => {
      const failure = (error: unknown) => {
        this.runtime.recordError('track', error);
        this.telemetry.recordTracking(trackingEventName, error);
      };
      if (!this.runtime.readyForEvaluation()) {
        failure(new Error('provider is not initialized'));
        return Promise.resolve();
      }
      return Promise.resolve().then(() => handler?.(event)).then(
        () => { this.runtime.clearError('track'); this.telemetry.recordTracking(trackingEventName); }, failure,
      );
    };
    const ready = this.runtime.readyForEvaluation();
    const operation = (this.guanceRum?.track(context, event, commit, this.config.trackingHandler, ready) ??
      trackCandidate(context, { ready, source: this.sourceDiagnostics, diagnostics: this.runtime.diagnostics(event.context), fields: [], send: undefined, handler: this.config.trackingHandler, commit }))
      .finally(() => this.pendingTracks.delete(operation));
    this.pendingTracks.add(operation);
  }

  async refresh(): Promise<void> { await this.runtime.refresh(); }

  async checkHealth(): Promise<void> {
    if (this.runtime.isClosed()) throw new Error('provider is shut down');
    if (!this.config.endpoint) throw new Error('health check requires an endpoint');
    const operation = this.checkHealthOnce();
    this.healthChecks.add(operation);
    try { await operation; }
    finally { this.healthChecks.delete(operation); }
  }

  private async checkHealthOnce(): Promise<void> {
    if (this.runtime instanceof RemoteRuntime) return this.runtime.checkHealth();
    try {
      const response = await this.telemetry.operation('gfeature.center.health_check', () => this.runtime.transport.request('GET', `${this.config.endpoint}/healthz`));
      if (response.status < 200 || response.status >= 300) throw new Error(`health endpoint returned HTTP ${response.status}`);
      this.runtime.clearError('health');
    } catch (error) {
      this.runtime.recordError('health', error);
      throw error;
    }
  }

  diagnostics(): Diagnostics { return this.runtime.diagnostics(); }

  /** @deprecated Always fails. Signing keys are unsupported for checksum-only delivery. */
  async updateTrustedSigningKeys(keys: Record<string, TrustedKey>): Promise<void> {
    if (!(this.runtime instanceof SnapshotRuntime)) throw new Error('trusted signing keys are only used in local snapshot mode');
    await this.runtime.updateTrustedSigningKeys(keys);
  }

  private resolveTyped<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, type: string): ResolutionDetails<T> {
    const resolved = details(this.telemetry.evaluation(flagKey, defaultValue, () => {
      let normalized: JsonObject;
      try { normalized = contextObject(context); }
      catch (error) {
        const failure = errorResolution(defaultValue, 'INVALID_CONTEXT', message(error));
        if (this.runtime instanceof SnapshotRuntime) this.runtime.evaluate(flagKey, defaultValue, {}, failure);
        return failure;
      }
      const result = this.runtime.evaluate(flagKey, defaultValue, normalized);
      if (!result.errorCode && !matchesRuntimeType(result.value, type)) {
        const failure = errorResolution(defaultValue, 'TYPE_MISMATCH', `resolved value is not ${type}`);
        const version = result.metadata['gfeature.flag_version'];
        if (typeof version === 'string') failure.metadata['gfeature.flag_version'] = version;
        return failure;
      }
      return result;
    }, context));
    if (!this.guanceRum && resolved.flagMetadata) resolutionSource.set(resolved.flagMetadata, this.sourceDiagnostics);
    return resolved;
  }
}

function details<T extends JsonValue>(result: Resolution<T>): ResolutionDetails<T> {
  return {
    value: result.value,
    reason: result.reason,
    flagMetadata: result.metadata,
    ...(result.variant !== undefined ? { variant: result.variant } : {}),
    ...(result.errorCode ? { errorCode: errorCode(result.errorCode) } : {}),
    ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
  };
}

function errorCode(value: string): ErrorCode {
  return (Object.values(ErrorCode) as string[]).includes(value) ? value as ErrorCode : ErrorCode.GENERAL;
}
