import {
  ErrorCode,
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
import type { GFeatureWebConfig } from './config.js';
import { resolveProviderConfig } from './config.js';
import { contextObject } from './context.js';
import { GuanceRumBridge } from './guance-rum.js';
import { errorResolution } from './resolution.js';
import { RemoteRuntime } from './remote-runtime.js';
import type { ProviderRuntime, RuntimeEvents } from './runtime-contract.js';
import { message } from './runtime-state.js';
import { SnapshotRuntime } from './snapshot-runtime.js';
import { Telemetry, TelemetryHook } from './telemetry.js';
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
  private initializing: Promise<void> | undefined;
  private readonly healthChecks = new Set<Promise<void>>();

  constructor(config: GFeatureWebConfig) {
    this.config = resolveProviderConfig(config);
    this.telemetry = new Telemetry(this.config);
    this.guanceRum = this.config.guanceRum
      ? new GuanceRumBridge(this.config.guanceRum, () => this.runtime.diagnostics(), this.config.logger)
      : undefined;
    this.hooks = [
      ...(this.telemetry.enabled ? [new TelemetryHook(this.telemetry)] : []),
      ...(this.guanceRum ? [this.guanceRum.hook] : []),
    ];
    const events: RuntimeEvents = {
      stale: (eventMessage) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.Stale, { message: eventMessage }); },
      ready: (revision) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.Ready, { message: 'gfeature refresh recovered', metadata: { revision } }); },
      changed: (flagsChanged, revision) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.ConfigurationChanged, { flagsChanged, message: 'gfeature configuration changed', metadata: { revision } }); },
      error: (eventMessage) => { this.guanceRum?.syncContext(); this.events.emit(ProviderEvents.Error, { message: eventMessage }); },
    };
    this.runtime = this.config.mode === Mode.RemoteOfrep
      ? new RemoteRuntime(this.config, this.telemetry, events)
      : new SnapshotRuntime(this.config, this.telemetry, events);
  }

  async initialize(context?: EvaluationContext): Promise<void> {
    if (this.runtime.isClosed()) throw new Error('provider is shut down');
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
      if (this.config.mode === Mode.RemoteOfrep && !this.config.disableRemoteHealthCheck) await this.checkHealth();
      await this.runtime.initialize(normalized);
      this.runtime.clearError('init');
      this.guanceRum?.syncContext();
    } catch (error) {
      this.runtime.recordError('init', error);
      this.guanceRum?.syncContext();
      throw error;
    }
  }

  async onContextChange(oldContext: EvaluationContext, newContext: EvaluationContext): Promise<void> {
    if (oldContext.targetingKey !== newContext.targetingKey) this.guanceRum?.resetExposures();
    if (this.config.mode === Mode.RemoteOfrep) await this.runtime.onContextChange(contextObject(newContext));
  }

  async onClose(): Promise<void> {
    const closing = this.runtime.shutdown();
    await Promise.allSettled([
      ...(this.initializing ? [this.initializing] : []),
      ...this.healthChecks,
    ]);
    try { await closing; }
    finally { this.guanceRum?.close(); }
  }

  resolveBooleanEvaluation(flagKey: string, defaultValue: boolean, context: EvaluationContext, _logger: Logger): ResolutionDetails<boolean> {
    return this.resolveTyped(flagKey, defaultValue, context, (value): value is boolean => typeof value === 'boolean', 'boolean');
  }

  resolveStringEvaluation(flagKey: string, defaultValue: string, context: EvaluationContext, _logger: Logger): ResolutionDetails<string> {
    return this.resolveTyped(flagKey, defaultValue, context, (value): value is string => typeof value === 'string', 'string');
  }

  resolveNumberEvaluation(flagKey: string, defaultValue: number, context: EvaluationContext, _logger: Logger): ResolutionDetails<number> {
    return this.resolveTyped(flagKey, defaultValue, context, (value): value is number => typeof value === 'number' && Number.isFinite(value), 'number');
  }

  resolveObjectEvaluation<T extends OpenFeatureJsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext, _logger: Logger): ResolutionDetails<T> {
    const result = this.resolve(flagKey, defaultValue as JsonValue, context);
    if ((typeof result.value !== 'object' || result.value === null) && !result.errorCode) {
      return details(errorResolution(defaultValue as JsonValue, 'TYPE_MISMATCH', 'resolved value is not an object')) as ResolutionDetails<T>;
    }
    return details(result) as ResolutionDetails<T>;
  }

  track(trackingEventName: string, context: EvaluationContext, trackingEventDetails: TrackingEventDetails): void {
    if (!this.runtime.readyForEvaluation()) {
      const error = new Error('provider is not initialized');
      this.runtime.recordError('track', error);
      this.telemetry.recordTracking(trackingEventName, error);
      return;
    }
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
      this.telemetry.recordTracking(trackingEventName, error);
      return;
    }
    void Promise.resolve().then(() => {
      if (!this.runtime.readyForEvaluation()) throw new Error('provider is not initialized');
      this.guanceRum?.track(event);
      return this.config.trackingHandler?.(event);
    }).then(
      () => { this.runtime.clearError('track'); this.telemetry.recordTracking(trackingEventName); },
      (error) => { this.runtime.recordError('track', error); this.telemetry.recordTracking(trackingEventName, error); },
    );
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
    try {
      if (this.runtime instanceof RemoteRuntime) await this.runtime.ofrep.checkHealth();
      else {
        const response = await this.telemetry.operation('gfeature.center.health_check', () => this.runtime.transport.request('GET', `${this.config.endpoint}/healthz`));
        if (response.status < 200 || response.status >= 300) throw new Error(`health endpoint returned HTTP ${response.status}`);
      }
      this.runtime.clearError('health');
    } catch (error) {
      this.runtime.recordError('health', error);
      throw error;
    }
  }

  diagnostics(): Diagnostics { return this.runtime.diagnostics(); }

  async updateTrustedSigningKeys(keys: Record<string, TrustedKey>): Promise<void> {
    if (!(this.runtime instanceof SnapshotRuntime)) throw new Error('trusted signing keys are only used in local snapshot mode');
    await this.runtime.updateTrustedSigningKeys(keys);
  }

  private resolveTyped<T extends boolean | number | string>(flagKey: string, defaultValue: T, context: EvaluationContext, predicate: (value: JsonValue) => value is T, label: string): ResolutionDetails<T> {
    const result = this.resolve(flagKey, defaultValue, context);
    if (!predicate(result.value) && !result.errorCode) return details(errorResolution(defaultValue, 'TYPE_MISMATCH', `resolved value is not ${label}`));
    return details(result as Resolution<T>);
  }

  private resolve<T extends JsonValue>(flagKey: string, defaultValue: T, context: EvaluationContext): Resolution<T> {
    let normalized: JsonObject;
    try { normalized = contextObject(context); }
    catch (error) { return errorResolution(defaultValue, 'INVALID_CONTEXT', message(error)); }
    return this.telemetry.evaluation(flagKey, () => this.runtime.evaluate(flagKey, defaultValue, normalized));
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
