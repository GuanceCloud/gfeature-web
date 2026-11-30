import type { JsonObject, JsonValue, SnapshotData } from './types.js';

type ObjectMap = Record<string, unknown>;

export const MAX_JSON_GRAPH_NODES = 100_000;

interface JsonWorkBudget {
  label: string;
  remaining: number;
}

export function normalizeSnapshot(source: SnapshotData): JsonObject {
  const result: ObjectMap = {
    schemaVersion: source.schemaVersion ?? 0,
    evaluatorVersion: source.evaluatorVersion ?? 0,
    project: source.project ?? '',
    environment: source.environment ?? '',
    revision: source.revision ?? 0,
  };
  optional(result, source, 'etag');
  optional(result, source, 'generatedAt');
  const segments = source.segments;
  if (isObject(segments) && Object.keys(segments).length) {
    result.segments = Object.fromEntries(Object.entries(segments).map(([key, value]) => [key, normalizeSegment(value)]));
  } else if (segments !== undefined && !isObject(segments)) result.segments = clone(segments);
  const flags = source.flags;
  result.flags = isObject(flags)
    ? Object.fromEntries(Object.entries(flags).map(([key, value]) => [key, normalizeFlag(value)]))
    : clone(flags);
  if (source.integrity !== undefined) result.integrity = normalizeIntegrity(source.integrity);
  return result as JsonObject;
}

function normalizeSegment(value: unknown): unknown {
  if (!isObject(value)) return clone(value);
  const result: ObjectMap = { key: value.key ?? '' };
  optionalList(result, value, 'included');
  optionalList(result, value, 'excluded');
  normalizeArray(result, value, 'conditions', normalizeCondition);
  return result;
}

function normalizeFlag(value: unknown): unknown {
  if (!isObject(value)) return clone(value);
  const result: ObjectMap = {
    key: value.key ?? '', type: value.type ?? '', enabled: value.enabled ?? false,
    offVariant: value.offVariant ?? '', variants: clone(value.variants),
  };
  if (value.forcedVariantKey !== undefined) result.forcedVariantKey = clone(value.forcedVariantKey);
  normalizeArray(result, value, 'prerequisites', normalizePrerequisite);
  normalizeArray(result, value, 'rules', normalizeRule);
  if (isObject(value.metadata) && Object.keys(value.metadata).length) result.metadata = clone(value.metadata);
  else if (value.metadata !== undefined && !isObject(value.metadata)) result.metadata = clone(value.metadata);
  return result;
}

function normalizeRule(value: unknown): unknown {
  if (!isObject(value)) return clone(value);
  const result: ObjectMap = { id: value.id ?? '' };
  optional(result, value, 'segment');
  if (isObject(value.timeWindow)) {
    const window: ObjectMap = {};
    optional(window, value.timeWindow, 'start');
    optional(window, value.timeWindow, 'end');
    result.timeWindow = window;
  } else if (value.timeWindow !== undefined) result.timeWindow = clone(value.timeWindow);
  normalizeArray(result, value, 'conditions', normalizeCondition);
  if (value.conditionGroups !== undefined) {
    result.conditionGroups = Array.isArray(value.conditionGroups)
      ? value.conditionGroups.map((group) => Array.isArray(group) ? group.map(normalizeCondition) : clone(group))
      : clone(value.conditionGroups);
  }
  if (value.matchTrafficBps !== undefined) result.matchTrafficBps = clone(value.matchTrafficBps);
  if (value.serve !== undefined && value.serve !== null) {
    result.serve = isObject(value.serve) ? { variant: value.serve.variant ?? '' } : clone(value.serve);
  }
  normalizeArray(result, value, 'percentage', normalizeAllocation);
  return result;
}

function normalizeCondition(value: unknown): unknown {
  if (!isObject(value)) return clone(value);
  const result: ObjectMap = { attribute: value.attribute ?? '', operator: value.operator ?? '' };
  if (value.value !== undefined && value.value !== null) result.value = clone(value.value);
  optionalList(result, value, 'values');
  return result;
}

function normalizePrerequisite(value: unknown): unknown {
  return isObject(value) ? { flagKey: value.flagKey ?? '', variant: value.variant ?? '' } : clone(value);
}

function normalizeAllocation(value: unknown): unknown {
  return isObject(value) ? { variant: value.variant ?? '', weight: value.weight ?? 0 } : clone(value);
}

function normalizeIntegrity(value: unknown): unknown {
  if (!isObject(value)) return clone(value);
  const result: ObjectMap = {
    algorithm: value.algorithm ?? '', canonicalization: value.canonicalization ?? '', checksum: value.checksum ?? '',
  };
  optional(result, value, 'keyId');
  optional(result, value, 'signatureAlgorithm');
  optional(result, value, 'signature');
  return result;
}

function normalizeArray(target: ObjectMap, source: ObjectMap, key: string, mapper: (value: unknown) => unknown): void {
  const value = source[key];
  if (Array.isArray(value) && value.length) target[key] = value.map(mapper);
  else if (value !== undefined && !Array.isArray(value)) target[key] = clone(value);
}

function optional(target: ObjectMap, source: ObjectMap, key: string): void {
  const value = source[key];
  if (value !== undefined && value !== null && value !== '') target[key] = clone(value);
}

function optionalList(target: ObjectMap, source: ObjectMap, key: string): void {
  const value = source[key];
  if (Array.isArray(value) && value.length) target[key] = clone(value);
  else if (value !== undefined && !Array.isArray(value)) target[key] = clone(value);
}

export function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

export function isObject(value: unknown): value is ObjectMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asJsonObject(value: unknown): JsonObject {
  if (!isObject(value)) throw new Error('value must be a JSON object');
  validateJsonValue(value, 'value');
  return value as JsonObject;
}

export function validateJsonValue(value: unknown, label: string): asserts value is JsonValue {
  validateJsonValueAt(value, label, 0, new WeakSet<object>(), budget(label), false);
}

export function validateContextValue(value: unknown, label: string): void {
  validateJsonValueAt(value, label, 0, new WeakSet<object>(), budget(label), true);
}

function validateJsonValueAt(value: unknown, path: string, depth: number, active: WeakSet<object>, work: JsonWorkBudget, allowDate: boolean): void {
  if (depth > 128) throw new Error(`${path} nesting exceeds depth 128`);
  if (work.remaining-- <= 0) throw new Error(`${work.label} exceeds JSON graph work budget ${MAX_JSON_GRAPH_NODES}`);
  if (allowDate && value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error(`${path} contains an invalid date`);
    return;
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    if (!isUnicodeScalarString(value)) throw new Error(`${path} contains an invalid Unicode string`);
    return;
  }
  if (isJsonNumber(value)) return;
  if (typeof value === 'number') throw new Error(`${path} contains a non-interoperable number`);
  if (Array.isArray(value) || isObject(value)) {
    if (!Array.isArray(value)) {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new Error(`${path} contains an unsupported value`);
    }
    if (active.has(value)) throw new Error(`${path} contains a circular value`);
    active.add(value);
    try {
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
          if (!(index in value)) throw new Error(`${path}[${index}] is a sparse array hole`);
          validateJsonValueAt(value[index], `${path}[${index}]`, depth + 1, active, work, allowDate);
        }
      } else {
        for (const [key, entry] of Object.entries(value)) {
          if (!isUnicodeScalarString(key)) throw new Error(`${path} contains an invalid Unicode object key`);
          validateJsonValueAt(entry, `${path}.${key}`, depth + 1, active, work, allowDate);
        }
      }
    } finally {
      active.delete(value);
    }
    return;
  }
  throw new Error(`${path} contains an unsupported value`);
}

function budget(label: string): JsonWorkBudget {
  return { label, remaining: MAX_JSON_GRAPH_NODES };
}

function isUnicodeScalarString(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (index + 1 >= value.length) return false;
      const low = value.charCodeAt(++index);
      if (low < 0xDC00 || low > 0xDFFF) return false;
    } else if (code >= 0xDC00 && code <= 0xDFFF) return false;
  }
  return true;
}

export function isJsonNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
    && (!Number.isInteger(value) || Number.isSafeInteger(value));
}
