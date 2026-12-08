import { errorResolution } from './resolution.js';
import { isObject } from './schema.js';
import { parseRfc3339Micros } from './rfc3339.js';
import { sha256 } from './sha256.js';
import type { JsonObject, JsonValue, Resolution } from './types.js';
import { matchesVersion, versionOperators } from './semver.js';
import { matchesRuntimeType, MAX_PREREQUISITE_DEPTH } from './validation.js';

export function evaluate<T extends JsonValue>(snapshot: JsonObject, flagKey: string, defaultValue: T, context: JsonObject = {}, now = new Date()): Resolution<T> {
  return evaluateFlag(snapshot, flagKey, defaultValue, context, now, {
    visiting: new Set(),
    completed: new Map(),
    segments: new Map(),
  });
}

interface EvaluationState {
  visiting: Set<string>;
  completed: Map<string, Resolution<JsonValue>>;
  segments: Map<string, boolean>;
}

function evaluateFlag<T extends JsonValue>(snapshot: JsonObject, flagKey: string, defaultValue: T, context: JsonObject, now: Date, state: EvaluationState): Resolution<T> {
  const flags = snapshot.flags as Record<string, JsonObject>;
  const flag = flags[flagKey];
  if (!Object.hasOwn(flags, flagKey) || !flag) return errorResolution(defaultValue, 'FLAG_NOT_FOUND', `flag ${JSON.stringify(flagKey)} was not found`);
  if (!matchesRuntimeType(defaultValue, String(flag.type))) return errorResolution(defaultValue, 'TYPE_MISMATCH', `default value for ${JSON.stringify(flagKey)} does not match ${String(flag.type)}`);
  if (state.visiting.has(flagKey)) return errorResolution(defaultValue, 'PARSE_ERROR', `flag prerequisite cycle reached ${JSON.stringify(flagKey)}`);
  if (state.visiting.size >= MAX_PREREQUISITE_DEPTH) return errorResolution(defaultValue, 'PARSE_ERROR', `flag prerequisite chain exceeds depth ${MAX_PREREQUISITE_DEPTH}`);
  const completed = state.completed.get(flagKey);
  if (completed) return completed as Resolution<T>;

  const result = evaluateKnownFlag(snapshot, flagKey, flag, defaultValue, context, now, state);
  state.completed.set(flagKey, result as Resolution<JsonValue>);
  return result;
}

function evaluateKnownFlag<T extends JsonValue>(snapshot: JsonObject, flagKey: string, flag: JsonObject, defaultValue: T, context: JsonObject, now: Date, state: EvaluationState): Resolution<T> {
  const flags = snapshot.flags as Record<string, JsonObject>;
  if (!flag.enabled) return variantResolution(snapshot, flag, String(flag.offVariant), 'DISABLED') as Resolution<T>;

  if (typeof flag.forcedVariantKey === 'string') {
    const resolution = variantResolution(snapshot, flag, flag.forcedVariantKey, 'STATIC') as Resolution<T>;
    if (!resolution.errorCode) resolution.metadata['gfeature.override'] = true;
    return resolution;
  }

  state.visiting.add(flagKey);
  try {
    for (const prerequisite of (flag.prerequisites ?? []) as JsonObject[]) {
      const dependencyKey = String(prerequisite.flagKey);
      const dependency = Object.hasOwn(flags, dependencyKey) ? flags[dependencyKey] : undefined;
      if (!dependency) return errorResolution(defaultValue, 'PARSE_ERROR', `prerequisite flag ${JSON.stringify(dependencyKey)} is missing`);
      const variants = dependency.variants as Record<string, JsonValue>;
      const result = evaluateFlag(snapshot, dependencyKey, variants[String(dependency.offVariant)]!, context, now, state);
      if (result.errorCode || result.variant !== prerequisite.variant) {
        const resolution = variantResolution(snapshot, flag, String(flag.offVariant), 'PREREQUISITE_FAILED') as Resolution<T>;
        resolution.metadata['gfeature.prerequisite_flag'] = dependencyKey;
        resolution.metadata['gfeature.prerequisite_variant'] = String(prerequisite.variant);
        return resolution;
      }
    }
  } finally {
    state.visiting.delete(flagKey);
  }

  const targetingKey = Object.hasOwn(context, 'targetingKey') && typeof context.targetingKey === 'string' ? context.targetingKey : '';
  for (const rule of (flag.rules ?? []) as JsonObject[]) {
    if (!timeWindowActive(rule.timeWindow, now)) continue;
    const segmentKey = typeof rule.segment === 'string' ? rule.segment : '';
    if (segmentKey && !segmentMatchesOnce(snapshot, segmentKey, context, state)) continue;
    if (!ruleMatches(rule, context)) continue;
    if (!inRollout(flagKey, targetingKey, Number(rule.matchTrafficBps ?? 10_000))) continue;
    if (isObject(rule.serve)) return variantResolution(snapshot, flag, String(rule.serve.variant), 'TARGETING_MATCH', String(rule.id)) as Resolution<T>;
    const percentage = (rule.percentage ?? []) as JsonObject[];
    if (percentage.length && targetingKey) {
      return variantResolution(snapshot, flag, splitVariant(flagKey, targetingKey, percentage), 'SPLIT', String(rule.id)) as Resolution<T>;
    }
  }
  return variantResolution(snapshot, flag, String(flag.offVariant), 'DEFAULT') as Resolution<T>;
}

function ruleMatches(rule: JsonObject, context: JsonObject): boolean {
  const groups = rule.conditionGroups as JsonObject[][] | undefined;
  if (groups?.length) return groups.some((group) => conditionsMatch(group, context));
  return conditionsMatch((rule.conditions ?? []) as JsonObject[], context);
}

function inRollout(flagKey: string, targetingKey: string, exposure: number): boolean {
  return exposure === 10_000 || (exposure > 0 && !!targetingKey && bucketFor(`${flagKey}:exposure:${targetingKey}`) < exposure);
}

function segmentMatchesOnce(snapshot: JsonObject, key: string, context: JsonObject, state: EvaluationState): boolean {
  const cached = state.segments.get(key);
  if (cached !== undefined) return cached;
  const segments = snapshot.segments;
  const segment = isObject(segments) && Object.hasOwn(segments, key) ? (segments as Record<string, JsonObject>)[key] : undefined;
  const matched = !!segment && segmentMatches(segment, context);
  state.segments.set(key, matched);
  return matched;
}

function variantResolution(snapshot: JsonObject, flag: JsonObject, variant: string, reason: string, ruleId = ''): Resolution<JsonValue> {
  const variants = flag.variants as Record<string, JsonValue>;
  if (!Object.hasOwn(variants, variant)) return errorResolution(null, 'PARSE_ERROR', `variant ${JSON.stringify(variant)} is missing from flag ${JSON.stringify(flag.key)}`);
  const metadata = { ...((flag.metadata ?? {}) as Record<string, boolean | number | string>) };
  metadata['gfeature.snapshot_revision'] = Number(snapshot.revision);
  metadata['gfeature.source'] = 'snapshot';
  if (ruleId) metadata['gfeature.rule_id'] = ruleId;
  return { value: JSON.parse(JSON.stringify(variants[variant])) as JsonValue, variant, reason, metadata };
}

function segmentMatches(segment: JsonObject, context: JsonObject): boolean {
  const targetingKey = Object.hasOwn(context, 'targetingKey') && typeof context.targetingKey === 'string' ? context.targetingKey : '';
  const excluded = (segment.excluded ?? []) as JsonValue[];
  const included = (segment.included ?? []) as JsonValue[];
  if (targetingKey && excluded.includes(targetingKey)) return false;
  if (targetingKey && included.includes(targetingKey)) return true;
  const conditions = (segment.conditions ?? []) as JsonObject[];
  if (conditions.length) return conditionsMatch(conditions, context);
  return included.length === 0;
}

function timeWindowActive(value: JsonValue | undefined, now: Date): boolean {
  if (!isObject(value)) return true;
  const millis = now.getTime();
  if (!Number.isFinite(millis)) return false;
  const nowMicros = BigInt(millis) * 1_000n;
  if (typeof value.start === 'string' && nowMicros < parseRfc3339Micros(value.start, 'time window start')) return false;
  if (typeof value.end === 'string' && nowMicros >= parseRfc3339Micros(value.end, 'time window end')) return false;
  return true;
}

function conditionsMatch(conditions: JsonObject[], context: JsonObject): boolean {
  return conditions.every((condition) => conditionMatches(condition, context));
}

function conditionMatches(condition: JsonObject, context: JsonObject): boolean {
  const attribute = String(condition.attribute);
  const operator = String(condition.operator);
  const exists = Object.hasOwn(context, attribute) && context[attribute] !== null && context[attribute] !== undefined;
  if (operator === 'exists') return exists;
  if (!exists) return false;
  const left = context[attribute];
  const right = condition.value;
  if (versionOperators.has(operator)) return matchesVersion(operator, left, right);
  if (operator === 'equals') return valuesEqual(left, right);
  if (operator === 'not_equals') return !valuesEqual(left, right);
  if (operator === 'in') return ((condition.values ?? []) as JsonValue[]).some((value) => valuesEqual(left, value));
  if (operator === 'not_in') return ((condition.values ?? []) as JsonValue[]).every((value) => !valuesEqual(left, value));
  if (operator === 'starts_with') return typeof left === 'string' && typeof right === 'string' && left.startsWith(right);
  if (operator === 'ends_with') return typeof left === 'string' && typeof right === 'string' && left.endsWith(right);
  if (typeof left !== 'number' || typeof right !== 'number') return false;
  if (operator === 'greater_than') return left > right;
  if (operator === 'greater_or_equal') return left >= right;
  if (operator === 'less_than') return left < right;
  if (operator === 'less_or_equal') return left <= right;
  return false;
}

export function valuesEqual(left: JsonValue | undefined, right: JsonValue | undefined, depth = 0): boolean {
  if (depth > 128) return false;
  if (typeof left === 'number' && typeof right === 'number') return left === right;
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => valuesEqual(value, right[index], depth + 1));
  }
  if (!isObject(left) || !isObject(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key) => Object.hasOwn(right, key) && valuesEqual(left[key], right[key], depth + 1));
}

function bucketFor(input: string): number {
  const digest = sha256(input);
  let bucket = 0;
  for (let index = 0; index < 8; index++) bucket = (bucket * 256 + digest[index]!) % 10_000;
  return bucket;
}

function splitVariant(flagKey: string, targetingKey: string, allocations: JsonObject[]): string {
  const bucket = bucketFor(`${flagKey}:${targetingKey}`);
  let total = 0;
  for (const allocation of allocations) {
    total += Number(allocation.weight);
    if (bucket < total) return String(allocation.variant);
  }
  return String(allocations.at(-1)!.variant);
}
