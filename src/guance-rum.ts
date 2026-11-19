import type { EvaluationDetails, FlagValue, Hook, HookContext } from '@openfeature/web-sdk';
import { hex } from './encoding.js';
import { sha256 } from './sha256.js';
import type { Diagnostics, GFeatureLogger, JsonValue, TrackingEvent } from './types.js';

const CONTEXT_KEYS = [
  'gfeature_project',
  'gfeature_environment',
  'gfeature_mode',
  'gfeature_provider_state',
  'gfeature_revision',
  'gfeature_snapshot_source',
] as const;
const ALIAS = /^[a-z][a-z0-9_]{0,63}$/;
const ATTRIBUTE_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const RESERVED_ATTRIBUTE_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_EXPOSURES = 4_096;

/** Structural subset implemented by @cloudcare/browser-rum's datafluxRum. */
export interface GuanceRumClient {
  setGlobalContextProperty(key: string, value: unknown): void;
  removeGlobalContextProperty?(key: string): void;
  addAction(name: string, context?: Record<string, unknown>): void;
  addError?(error: Error, context?: Record<string, unknown>): void;
}

export interface GuanceRumConfig {
  client: GuanceRumClient;
  /** Flag key to stable RUM field alias. No flag exposures are sent by default. */
  exposureFlags?: Readonly<Record<string, string>>;
  exposureActionName?: string;
  trackEvents?: boolean;
  trackingActionName?: string;
  /** Only these client.track attributes are copied into RUM. */
  trackingAttributeKeys?: readonly string[];
  reportEvaluationErrors?: boolean;
}

export interface ResolvedGuanceRumConfig {
  client: GuanceRumClient;
  exposureFlags: Readonly<Record<string, string>>;
  exposureActionName: string;
  trackEvents: boolean;
  trackingActionName: string;
  trackingAttributeKeys: readonly string[];
  reportEvaluationErrors: boolean;
}

export function resolveGuanceRumConfig(input: GuanceRumConfig): ResolvedGuanceRumConfig {
  if (!input || typeof input !== 'object') throw new Error('guanceRum must be an object');
  const client = input.client;
  if (!client || typeof client.setGlobalContextProperty !== 'function' || typeof client.addAction !== 'function') {
    throw new Error('guanceRum client must implement setGlobalContextProperty and addAction');
  }
  if (client.removeGlobalContextProperty !== undefined && typeof client.removeGlobalContextProperty !== 'function') {
    throw new Error('guanceRum removeGlobalContextProperty must be a function');
  }
  if (client.addError !== undefined && typeof client.addError !== 'function') {
    throw new Error('guanceRum addError must be a function');
  }

  const source = input.exposureFlags ?? {};
  if (!isRecord(source)) throw new Error('guanceRum exposureFlags must be an object');
  const exposureFlags: Record<string, string> = Object.create(null) as Record<string, string>;
  const aliases = new Set<string>();
  for (const [flagKey, alias] of Object.entries(source)) {
    if (!flagKey || typeof alias !== 'string' || !ALIAS.test(alias)) {
      throw new Error(`guanceRum exposure alias for ${JSON.stringify(flagKey)} is invalid`);
    }
    if (aliases.has(alias)) throw new Error(`guanceRum exposure alias ${alias} is duplicated`);
    aliases.add(alias);
    exposureFlags[flagKey] = alias;
  }

  const attributeKeys = input.trackingAttributeKeys ?? [];
  if (!Array.isArray(attributeKeys) || attributeKeys.some((key) => typeof key !== 'string' || !validAttributeKey(key))) {
    throw new Error('guanceRum trackingAttributeKeys contain an invalid field name');
  }
  if (new Set(attributeKeys).size !== attributeKeys.length) {
    throw new Error('guanceRum trackingAttributeKeys must not contain duplicates');
  }
  if (input.trackEvents !== undefined && typeof input.trackEvents !== 'boolean') {
    throw new Error('guanceRum trackEvents must be boolean');
  }
  if (input.reportEvaluationErrors !== undefined && typeof input.reportEvaluationErrors !== 'boolean') {
    throw new Error('guanceRum reportEvaluationErrors must be boolean');
  }

  return {
    client,
    exposureFlags: Object.freeze(exposureFlags),
    exposureActionName: actionName(input.exposureActionName, 'gfeature_flag_exposure'),
    trackEvents: input.trackEvents ?? true,
    trackingActionName: actionName(input.trackingActionName, 'gfeature_tracking'),
    trackingAttributeKeys: Object.freeze([...attributeKeys]),
    reportEvaluationErrors: input.reportEvaluationErrors ?? false,
  };
}

export class GuanceRumBridge {
  readonly hook: Hook;
  private readonly exposures = new Set<string>();
  private readonly variantContext = new Map<string, string>();
  private revision = -1;

  constructor(
    private readonly config: ResolvedGuanceRumConfig,
    private readonly diagnostics: () => Diagnostics,
    private readonly logger: GFeatureLogger,
  ) {
    this.hook = {
      after: (context, details) => this.recordExposure(context, details),
      error: (context, error) => this.recordEvaluationError(context, error),
    };
  }

  syncContext(): void {
    const diagnostics = this.diagnostics();
    this.rollRevision(diagnostics.revision);
    for (const [key, value] of Object.entries(commonContext(diagnostics))) {
      this.call('set global context', () => this.config.client.setGlobalContextProperty(key, value));
    }
  }

  resetExposures(): void {
    this.exposures.clear();
    this.clearVariantContext();
  }

  track(event: TrackingEvent): void {
    if (!this.config.trackEvents) return;
    const diagnostics = this.diagnostics();
    const selected: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const key of this.config.trackingAttributeKeys) {
      if (Object.hasOwn(event.attributes, key)) selected[key] = event.attributes[key]!;
    }
    const context: Record<string, unknown> = {
      ...commonContext(diagnostics),
      gfeature_event_name: event.name,
      gfeature_event_value: event.value,
    };
    if (Object.keys(selected).length) context.gfeature_attributes = selected;
    this.call('add tracking action', () => this.config.client.addAction(this.config.trackingActionName, context));
  }

  close(): void {
    const remove = this.config.client.removeGlobalContextProperty;
    if (remove) {
      for (const key of [...CONTEXT_KEYS, ...this.variantContext.keys()]) {
        this.call('remove global context', () => remove.call(this.config.client, key));
      }
    }
    this.exposures.clear();
    this.variantContext.clear();
  }

  private recordExposure(context: HookContext, details: EvaluationDetails<FlagValue>): void {
    const alias = Object.hasOwn(this.config.exposureFlags, context.flagKey)
      ? this.config.exposureFlags[context.flagKey]
      : undefined;
    if (!alias) return;
    const diagnostics = this.diagnostics();
    this.rollRevision(diagnostics.revision);
    const variant = details.variant ?? 'unknown';
    const targetingKey = context.context.targetingKey;
    const subject = typeof targetingKey === 'string' ? hex(sha256(targetingKey)) : 'anonymous';
    const id = `${subject}\u0000${diagnostics.revision}\u0000${context.flagKey}\u0000${variant}`;
    const contextKey = `gfeature_flag_${alias}_variant`;
    if (this.variantContext.get(contextKey) !== variant) {
      const stored = this.call('set flag context', () => this.config.client.setGlobalContextProperty(contextKey, variant));
      if (stored) this.variantContext.set(contextKey, variant);
    }
    if (this.exposures.has(id)) return;

    const sent = this.call('add exposure action', () => this.config.client.addAction(this.config.exposureActionName, {
      ...commonContext(diagnostics),
      gfeature_flag_key: context.flagKey,
      gfeature_flag_alias: alias,
      gfeature_variant: variant,
      gfeature_reason: details.reason ?? '',
    }));
    if (sent) {
      if (this.exposures.size >= MAX_EXPOSURES) {
        const oldest = this.exposures.values().next().value as string | undefined;
        if (oldest) this.exposures.delete(oldest);
      }
      this.exposures.add(id);
    }
  }

  private recordEvaluationError(context: HookContext, error: unknown): void {
    const addError = this.config.client.addError;
    if (!this.config.reportEvaluationErrors || !addError) return;
    this.call('add evaluation error', () => addError.call(this.config.client, asError(error), {
      ...commonContext(this.diagnostics()),
      gfeature_flag_key: context.flagKey,
    }));
  }

  private rollRevision(revision: number): void {
    if (this.revision === revision) return;
    this.revision = revision;
    this.exposures.clear();
    this.clearVariantContext();
  }

  private clearVariantContext(): void {
    const remove = this.config.client.removeGlobalContextProperty;
    for (const key of [...this.variantContext.keys()]) {
      const cleared = remove
        ? this.call('remove stale flag context', () => remove.call(this.config.client, key))
        : this.call('reset stale flag context', () => this.config.client.setGlobalContextProperty(key, 'unknown'));
      if (cleared) this.variantContext.delete(key);
    }
  }

  private call(operation: string, callback: () => void): boolean {
    try { callback(); return true; }
    catch (error) { this.logger.warn(`gfeature Guance RUM ${operation} failed`, error); return false; }
  }
}

function commonContext(diagnostics: Diagnostics): Record<string, unknown> {
  return {
    gfeature_project: diagnostics.project,
    gfeature_environment: diagnostics.environment,
    gfeature_mode: diagnostics.mode,
    gfeature_provider_state: diagnostics.state,
    gfeature_revision: diagnostics.revision,
    gfeature_snapshot_source: diagnostics.snapshotSource,
  };
}

function actionName(value: string | undefined, fallback: string): string {
  const result = value ?? fallback;
  if (typeof result !== 'string' || !result.trim() || result.length > 128 || /[\u0000-\u001f\u007f]/.test(result)) {
    throw new Error('guanceRum action names must contain 1 to 128 characters');
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function validAttributeKey(value: string): boolean {
  return ATTRIBUTE_KEY.test(value) && value.split('.').every((segment) => !RESERVED_ATTRIBUTE_SEGMENTS.has(segment));
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
