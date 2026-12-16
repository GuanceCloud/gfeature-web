import { MultiProvider, OpenFeature, type Client } from '@openfeature/web-sdk';
import type { EvaluationDetails, FlagValue, Hook, HookContext } from '@openfeature/web-sdk';
import type { GFeatureWebConfig, ResolvedConfig } from './config.js';
import { assignmentOwner } from './bindings.js';
import { cachedContextKey, contextObject } from './context.js';
import { canonicalize } from './jcs.js';
import { localFallbackVariants, metadataAttributes } from './evaluation-metadata.js';
import { hex } from './encoding.js';
import { sha256 } from './sha256.js';
import type { Diagnostics, GFeatureLogger, JsonObject, JsonValue, TrackingEvent } from './types.js';

const CONTEXT_KEYS = [
  'gfeature_project',
  'gfeature_environment',
  'gfeature_mode',
  'gfeature_provider_state',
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

type GlobalVariant = { owner: symbol; contextId: string; variant: string };
type Variants = Record<string, string>;
type VariantField = { key: string; variant: string; order: number };
type Source = ((context?: JsonObject) => Diagnostics) & { readonly scope: string };

// Providers sharing a RUM client and a business name can read different workspaces.
export function rumSource(config: ResolvedConfig, diagnostics: (context?: JsonObject) => Diagnostics): Source {
  const scope = config.clientToken
    ? 'dataway:' + hex(sha256(JSON.stringify([config.endpoint, config.clientToken, config.applicationId, config.project])))
    : 'project:' + config.project;
  return Object.assign(diagnostics, { scope });
}

export const resolutionSource = new WeakMap<object, Source>();
type Assignment = Pick<Diagnostics, 'environment' | 'revision'> & {
  scope: string;
  fields: Map<string, { source: Source; variant: string; order: number }>;
};
type TrackingHandler = GFeatureWebConfig['trackingHandler'];
type TrackCandidate = {
  ready: boolean;
  client?: GuanceRumClient;
  diagnostics: Diagnostics;
  source: Source;
  origin?: { source: Source; diagnostics: Diagnostics; order: number };
  fields: VariantField[];
  send: ((source: Diagnostics, variants: Variants) => void) | undefined;
  handler: TrackingHandler;
  commit: (handler: TrackingHandler) => Promise<void>;
};

let evaluationOrder = 0;

function currentAssignment(assignment: Assignment | undefined, context: JsonObject) {
  let origin: TrackCandidate['origin'];
  const fields: VariantField[] = [];
  if (assignment) {
    for (const [field, { source, variant, order }] of assignment.fields) {
      const diagnostics = origin?.source === source ? origin.diagnostics : source(context);
      if (diagnostics.revision !== assignment.revision) continue;
      fields.push({ key: field, variant, order });
      if (!origin || order > origin.order) origin = { source, diagnostics, order };
    }
  }
  return { origin, fields };
}

function variantValues(fields: VariantField[]): Variants {
  return Object.fromEntries(fields.map(({ key, variant }) => [key, variant]));
}

function latestAssignment(candidates: TrackCandidate[]): TrackCandidate | undefined {
  let latest: TrackCandidate | undefined;
  for (const candidate of candidates) {
    if (candidate.origin && candidate.origin.order > (latest?.origin?.order ?? 0)) latest = candidate;
  }
  return latest;
}

function finishTrack(candidates: TrackCandidate[]): Promise<void> {
  const assigned = latestAssignment(candidates);
  const reporter = assigned?.send ? assigned : candidates.find(candidate => candidate.send);
  const available = candidates.filter(candidate => candidate.ready);
  if (!available.length) return candidates[0]!.commit(undefined);
  const serving = available.filter(candidate => candidate.diagnostics.state === 'READY' || candidate.diagnostics.state === 'STALE');
  const owner = assigned && serving.find(candidate => candidate.source === assigned.origin?.source);
  const source = owner ?? [assigned, reporter].find(candidate => candidate && serving.includes(candidate)) ?? serving[0] ?? available[0]!;
  const clients = new Set(candidates.map(candidate => candidate.client));
  for (const client of clients) {
    if (!client) continue;
    const group = candidates.filter(candidate => candidate.client === client);
    const winner = latestAssignment(group);
    const sender = winner?.send ? winner : group.find(candidate => candidate.send);
    if (!sender?.send) continue;
    const origin = winner?.origin ?? (sender.ready ? sender : source);
    const fields = group.flatMap(candidate => {
      const other = candidate.origin;
      return other && other.source.scope === origin.source.scope &&
        other.diagnostics.environment === origin.diagnostics.environment && other.diagnostics.revision === origin.diagnostics.revision
        ? candidate.fields : [];
    });
    // Different children may use the same alias. Its latest evaluation wins.
    sender.send(origin.diagnostics, variantValues(fields.sort((a, b) => a.order - b.order)));
  }
  const handler = source.handler ?? reporter?.handler ?? candidates.find(candidate => candidate.handler)?.handler;
  return source.commit(handler);
}

class RumState {
  readonly globals = new Map<string, GlobalVariant>();
  readonly contexts = new Map<symbol, Record<string, unknown>>();
  readonly exposures = new Set<string>();
}

type Dispatch = { context: object; root: object; candidates: TrackCandidate[]; done: Promise<void>; invalidReported?: boolean };
let dispatch: Dispatch | undefined;

export function shouldReportInvalidTrack(context: object): boolean {
  if (dispatch?.context !== context) return true;
  if (dispatch.invalidReported) return false;
  dispatch.invalidReported = true;
  return true;
}

export function trackCandidate(context: object, candidate: TrackCandidate): Promise<void> {
  if (dispatch?.context !== context) return finishTrack([candidate]);
  dispatch.candidates.push(candidate);
  return dispatch.done;
}
// Provider.track receives a fresh context without client metadata. Keep the calling
// domain for the duration of the synchronous OpenFeature dispatch, including clients
// created before the provider was registered and clients using the default provider.
let trackingDomain: string | undefined;
let trackingObservers = 0;
let restoreTrack: (() => void) | undefined;
function observeTrackingDomain(): void {
  if (trackingObservers > 0) { trackingObservers++; return; }
  const prototype: Client = Object.getPrototypeOf(OpenFeature.getClient());
  const track = prototype.track;
  const observed: Client['track'] = function (this: Client, name, details) {
    const previous = trackingDomain;
    trackingDomain = this.metadata.domain;
    try { return track.call(this, name, details); }
    finally { trackingDomain = previous; }
  };
  prototype.track = observed;
  trackingObservers++;
  restoreTrack = () => {
    if (prototype.track === observed) prototype.track = track;
  };
}

const rumStates = new WeakMap<GuanceRumClient, RumState>();

// Child hooks see candidate results. The composite finally hook sees the strategy's
// selected result after application validation, including a fallback on error.
const compositeMembers = new WeakMap<MultiProvider, Set<GuanceRumBridge>>();
const resolutionOwners = new WeakMap<object, GuanceRumBridge>();

function assignmentKey(contextId: string, domain: string | undefined): string {
  return `${contextId}:${domain ?? ''}`;
}

function subjectKey(targetingKey: unknown): string {
  return typeof targetingKey === 'string' ? hex(sha256(targetingKey)) : 'anonymous';
}

export function bindComposite(provider: MultiProvider, bridge: GuanceRumBridge | undefined): void {
  const existing = compositeMembers.get(provider);
  const members = existing ?? new Set<GuanceRumBridge>();
  if (bridge) members.add(bridge);
  if (existing) return;
  compositeMembers.set(provider, members);

  // An application after hook can reject a selected result. OpenFeature then
  // replaces its flagMetadata but preserves this invocation's hook context.
  const selected = new WeakMap<HookContext, object>();
  const finalHook: Hook = {
    after(context, details) {
      if (context.providerMetadata === provider.metadata) selected.set(context, details.flagMetadata);
    },
    finally(context, details) {
      // A separately bound inner composite also runs this hook for its candidate.
      if (context.providerMetadata !== provider.metadata) return;
      const selectedMetadata = selected.get(context);
      const metadata = selectedMetadata ?? details.flagMetadata;
      const source = resolutionSource.get(metadata);
      const winner = resolutionOwners.get(metadata) ??
        (source ? [...members].find(member => member.exposureAlias(context.flagKey)) ?? members.values().next().value : undefined);
      for (const member of members) {
        if (member !== winner) member.clearFlag(context);
      }
      if (winner && members.has(winner)) winner.recordEvaluation(context, details, source);
      else if (details.errorCode && !selectedMetadata) members.values().next().value?.recordEvaluation(context, details);
    },
  };
  // The native provider returns a new hook array on every read. Install the
  // final-result hook on this instance so application clearHooks() is safe.
  Object.defineProperty(provider, 'hooks', { configurable: true, value: [...provider.hooks, finalHook] });
  const track = provider.track.bind(provider);
  provider.track = (name, context, details) => {
    const parent = dispatch;
    if (parent?.context === context) return track(name, context, details);
    let complete!: (result: Promise<void>) => void;
    const done = new Promise<void>(resolve => { complete = resolve; });
    const call: Dispatch = { root: provider.metadata, context, candidates: [], done };
    dispatch = call;
    try { track(name, context, details); }
    finally {
      dispatch = parent;
      complete(call.candidates.length ? finishTrack(call.candidates) : Promise.resolve());
    }
  };
}

export class GuanceRumBridge {
  readonly hook: Hook;
  private readonly owner = Symbol();
  private readonly variantsByContext = new Map<string, WeakMap<object, Assignment>>();
  private readonly shared: RumState;
  private closed = false;
  private revision = -1;

  constructor(
    private readonly config: ResolvedGuanceRumConfig,
    private readonly metadata: object,
    observeDomain: (domain?: string) => void,
    private readonly diagnostics: Source,
    private readonly logger: GFeatureLogger,
  ) {
    observeTrackingDomain();
    this.shared = rumStates.get(config.client) ?? new RumState();
    rumStates.set(config.client, this.shared);
    this.hook = {
      finally: (context, details) => {
        observeDomain(context.clientMetadata.domain);
        if (context.providerMetadata === metadata) {
          this.recordEvaluation(context, details);
          return;
        }
        resolutionOwners.set(details.flagMetadata, this);
      },
    };
  }

  syncContext(): void {
    if (this.closed) return;
    const diagnostics = this.diagnostics();
    this.rollRevision(diagnostics.revision);
    const context = commonContext(diagnostics);
    this.shared.contexts.delete(this.owner);
    this.shared.contexts.set(this.owner, context);
    this.writeContext(context);
  }

  exposureAlias(flagKey: string): string | undefined {
    return this.config.exposureFlags[flagKey];
  }

  private writeContext(context: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(context)) {
      this.call('set global context', () => this.config.client.setGlobalContextProperty(key, value));
    }
  }

  clearContext(contextKey: string, stillActive: boolean, inactiveDomains?: readonly (string | undefined)[]): void {
    const contextId = hex(sha256(contextKey));
    if (inactiveDomains) {
      for (const domain of inactiveDomains) this.variantsByContext.delete(assignmentKey(contextId, domain));
    } else if (!stillActive) {
      for (const key of this.variantsByContext.keys()) {
        if (key.startsWith(contextId + ':')) this.variantsByContext.delete(key);
      }
    }
    for (const [key, global] of this.shared.globals) {
      if (global.contextId === contextId) this.clearGlobal(key);
    }
  }

  track(callContext: object, event: TrackingEvent, commit: TrackCandidate['commit'], handler: TrackingHandler, ready: boolean): Promise<void> {
    const diagnostics = this.diagnostics(event.context);
    const call = dispatch?.context === callContext ? dispatch : undefined;
    const contextId = hex(sha256(canonicalize(event.context)));
    const assignment = this.variantsByContext.get(assignmentKey(contextId, trackingDomain))?.get(assignmentOwner(trackingDomain, call?.root ?? this.metadata));
    const { origin, fields } = currentAssignment(assignment, event.context);
    const selected: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const key of this.config.trackingAttributeKeys) {
      if (Object.hasOwn(event.attributes, key)) selected[key] = event.attributes[key]!;
    }
    const send = (source: Diagnostics, assigned: Variants) => {
      this.call('add tracking action', () => this.config.client.addAction(this.config.trackingActionName, {
        ...commonContext(source), gfeature_snapshot_revision: source.revision, ...this.maskGlobals(), ...assigned,
        gfeature_event_name: event.name,
        gfeature_event_value: event.value,
        ...(Object.keys(selected).length ? { gfeature_attributes: selected } : {}),
      }));
    };
    return trackCandidate(callContext, { ready, source: this.diagnostics, client: this.config.client, diagnostics, ...(origin ? { origin } : {}), fields,
      send: this.config.trackEvents ? send : undefined, handler, commit });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (--trackingObservers === 0) {
      restoreTrack?.();
      restoreTrack = undefined;
    }
    this.variantsByContext.clear();
    for (const key of this.shared.globals.keys()) this.clearGlobal(key);
    const contexts = this.shared.contexts;
    const lastOwner = [...contexts.keys()].at(-1);
    if (!contexts.delete(this.owner) || lastOwner !== this.owner) return;
    const previous = [...contexts.values()].at(-1);
    if (previous) { this.writeContext(previous); return; }
    const remove = this.config.client.removeGlobalContextProperty;
    if (remove) {
      for (const key of CONTEXT_KEYS) {
        this.call('remove global context', () => remove.call(this.config.client, key));
      }
    }
  }

  recordEvaluation(context: HookContext, details: EvaluationDetails<FlagValue>, source = this.diagnostics): void {
    let evaluationContext: JsonObject | undefined;
    try { evaluationContext = contextObject(context.context); }
    catch { /* Invalid contexts still count as evaluation attempts. */ }
    const diagnostics = source(evaluationContext);
    const metadata = metadataAttributes(details.flagMetadata);
    if (details.errorCode) {
      metadata.gfeature_error_code = details.errorCode;
      if (typeof details.value === 'boolean') metadata.gfeature_fallback_boolean = details.value;
      const fallback = localFallbackVariants.get(details.flagMetadata);
      if (typeof fallback === 'string') metadata.gfeature_fallback_variant = fallback;
    }
    const resultRevision = details.flagMetadata?.['gfeature.snapshot_revision'];
    const revision = typeof resultRevision === 'number' ? resultRevision : diagnostics.revision;
    this.call('add evaluation action', () => this.config.client.addAction('gfeature_flag_evaluation', {
      ...commonContext(diagnostics), ...this.maskGlobals(),
      ...metadata,
      gfeature_flag_key: context.flagKey,
      gfeature_outcome: details.errorCode ? 'error' : 'success',
      gfeature_variant: details.errorCode ? '' : details.variant ?? '',
    }));
    if (details.errorCode) {
      this.recordEvaluationError(context, details.errorMessage ?? details.errorCode, diagnostics, metadata);
      return;
    }
    const alias = this.exposureAlias(context.flagKey);
    if (!alias || !evaluationContext) return;
    this.rollRevision(this.diagnostics().revision);
    const variant = details.variant;
    if (variant === undefined) { this.clearFlag(context); return; }
    const serialized = cachedContextKey(context.context);
    if (serialized === undefined) return;
    const contextId = hex(sha256(serialized));
    const subject = subjectKey(context.context.targetingKey);
    const evaluationReason = details.flagMetadata?.['gfeature.evaluation_reason'];
    const reason = details.reason === 'STALE' && typeof evaluationReason === 'string' ? evaluationReason : (details.reason ?? '');
    const rule = details.flagMetadata?.['gfeature.rule_id'];
    const mayHaveRule = reason === 'TARGETING_MATCH' || reason === 'SPLIT' || (diagnostics.mode === 'remote_ofrep' && reason !== 'STATIC');
    const ruleId = mayHaveRule && typeof rule === 'string' ? rule : undefined;
    const exposures = this.shared.exposures;
    // The center exposes local DEFAULT as OFREP STATIC and failed prerequisites as TARGETING_MATCH.
    let outcome = reason;
    if (diagnostics.mode === 'remote_ofrep') {
      if (reason === 'STATIC') outcome = 'DEFAULT';
      if (reason === 'TARGETING_MATCH' && details.flagMetadata?.['gfeature.prerequisite_flag']) outcome = 'PREREQUISITE_FAILED';
    }
    const id = JSON.stringify([source.scope, diagnostics.environment, subject, revision, context.flagKey, variant, outcome, ruleId]);
    const contextKey = `gfeature_flag_${alias}_variant`;
    const scopeKey = assignmentKey(contextId, context.clientMetadata.domain);
    let scopes = this.variantsByContext.get(scopeKey);
    if (!scopes) {
      if (this.variantsByContext.size >= MAX_EXPOSURES) this.variantsByContext.delete(this.variantsByContext.keys().next().value!);
      scopes = new WeakMap();
      this.variantsByContext.set(scopeKey, scopes);
    }
    const owner = assignmentOwner(context.clientMetadata.domain, context.providerMetadata);
    let assignment = scopes.get(owner);
    if (assignment?.revision !== revision || assignment.scope !== source.scope || assignment.environment !== diagnostics.environment) {
      assignment = { scope: source.scope, environment: diagnostics.environment, revision, fields: new Map() };
      scopes.set(owner, assignment);
    }
    // The last evaluated, still-current assignment owns the payment callback and metrics.
    assignment.fields.set(contextKey, { source, variant, order: ++evaluationOrder });
    const global = this.shared.globals.get(contextKey);
    if (global?.owner !== this.owner || global.contextId !== contextId || global.variant !== variant) {
      const stored = this.call('set flag context', () => this.config.client.setGlobalContextProperty(contextKey, variant));
      if (stored) this.shared.globals.set(contextKey, { owner: this.owner, contextId, variant });
    }
    if (exposures.has(id)) return;

    // Exposure rule_id represents a matched rule. A flag author can also supply
    // that raw metadata key on a default result; keep it without claiming a match.
    const exposureMetadata = { ...metadata };
    if (ruleId === undefined && Object.hasOwn(exposureMetadata, 'gfeature_rule_id')) {
      exposureMetadata.gfeature_meta_gfeature_2erule_5fid = exposureMetadata.gfeature_rule_id!;
      delete exposureMetadata.gfeature_rule_id;
    }
    const { fields } = currentAssignment(assignment, evaluationContext);
    const sent = this.call('add exposure action', () => this.config.client.addAction(this.config.exposureActionName, {
      ...commonContext(diagnostics),
      ...this.maskGlobals(), ...variantValues(fields),
      ...exposureMetadata,
      gfeature_flag_key: context.flagKey,
      gfeature_flag_alias: alias,
      gfeature_variant: variant,
      gfeature_reason: reason,
    }));
    if (sent) {
      if (exposures.size >= MAX_EXPOSURES) {
        const oldest = exposures.values().next().value as string | undefined;
        if (oldest) exposures.delete(oldest);
      }
      exposures.add(id);
    }
  }

  private recordEvaluationError(context: HookContext, error: unknown, diagnostics: Diagnostics, metadata: Record<string, unknown>): void {
    this.clearFlag(context);
    const addError = this.config.client.addError;
    if (!this.config.reportEvaluationErrors || !addError) return;
    this.call('add evaluation error', () => addError.call(this.config.client, asError(error), {
      ...commonContext(diagnostics), ...metadata,
      gfeature_flag_key: context.flagKey,
    }));
  }

  private rollRevision(revision: number): void {
    if (this.revision === revision) return;
    this.revision = revision;
    for (const key of this.shared.globals.keys()) this.clearGlobal(key);
  }

  clearFlag(context: HookContext): void {
    const alias = this.exposureAlias(context.flagKey);
    if (!alias) return;
    const serialized = cachedContextKey(context.context);
    if (serialized === undefined) return;
    const contextId = hex(sha256(serialized));
    const key = `gfeature_flag_${alias}_variant`;
    this.variantsByContext.get(assignmentKey(contextId, context.clientMetadata.domain))?.get(assignmentOwner(context.clientMetadata.domain, context.providerMetadata))?.fields.delete(key);
    if (this.shared.globals.get(key)?.contextId === contextId) this.clearGlobal(key);
  }

  private maskGlobals(): Record<string, null> {
    return Object.fromEntries(Array.from(this.shared.globals.keys(), key => [key, null]));
  }

  private clearGlobal(key: string): void {
    if (this.shared.globals.get(key)?.owner !== this.owner) return;
    const remove = this.config.client.removeGlobalContextProperty;
    const cleared = remove
      ? this.call('remove stale flag context', () => remove.call(this.config.client, key))
      : this.call('reset stale flag context', () => this.config.client.setGlobalContextProperty(key, null));
    if (cleared) this.shared.globals.delete(key);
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
