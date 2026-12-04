import { decodeBase64 } from './encoding.js';
import { isJsonNumber, isObject, validateJsonValue } from './schema.js';
import { parseRfc3339Micros } from './rfc3339.js';
import type { JsonObject } from './types.js';
import { EVALUATOR_VERSION, SNAPSHOT_SCHEMA_VERSION } from './version.js';

import { parseVersion, versionOperators } from './semver.js';

export const MAX_PREREQUISITE_DEPTH = 64;
const operators = new Set([
  ...versionOperators,
  'equals', 'not_equals', 'starts_with', 'ends_with', 'greater_than',
  'greater_or_equal', 'less_than', 'less_or_equal', 'in', 'not_in', 'exists',
]);

export function validateSnapshot(snapshot: JsonObject): void {
  validateJsonValue(snapshot, 'snapshot');
  if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) throw new Error(`unsupported snapshot schema version ${String(snapshot.schemaVersion)}`);
  if (snapshot.evaluatorVersion !== EVALUATOR_VERSION) {
    throw new Error(`unsupported evaluator version ${String(snapshot.evaluatorVersion)} for schema ${String(snapshot.schemaVersion)}`);
  }
  if (typeof snapshot.project !== 'string' || !snapshot.project || typeof snapshot.environment !== 'string' || !snapshot.environment) {
    throw new Error('project and environment are required');
  }
  if (!Number.isSafeInteger(snapshot.revision) || Number(snapshot.revision) < 1) throw new Error('revision must be a positive safe integer');
  if (snapshot.etag !== undefined && (typeof snapshot.etag !== 'string' || /[\r\n]/.test(snapshot.etag))) throw new Error('etag contains a newline');
  if (snapshot.generatedAt !== undefined && parseRfc3339Micros(snapshot.generatedAt, 'generated at') > BigInt(Date.now() + 300_000) * 1_000n) throw new Error('generated at is too far in the future');
  if (isObject(snapshot.integrity) && snapshot.integrity.signature && snapshot.generatedAt === undefined) throw new Error('signed snapshot requires generated at');
  if (!isObject(snapshot.flags) || !Object.keys(snapshot.flags).length) throw new Error('snapshot must contain at least one flag');
  const segments = snapshot.segments ?? {};
  if (!isObject(segments)) throw new Error('segments must be an object');
  for (const [key, segment] of Object.entries(segments)) validateSegment(key, segment);
  for (const [key, flag] of Object.entries(snapshot.flags)) validateFlag(key, flag, snapshot.flags, segments);
  validatePrerequisites(snapshot.flags);
  validateIntegrityShape(snapshot.integrity);
}

function validateSegment(key: string, value: unknown): void {
  if (!key || !isObject(value) || value.key !== key) throw new Error(`segment key mismatch for ${JSON.stringify(key)}`);
  const included = value.included ?? [];
  const excluded = value.excluded ?? [];
  const conditions = value.conditions ?? [];
  if (!Array.isArray(included) || !included.every(nonEmptyString) || !Array.isArray(excluded) || !excluded.every(nonEmptyString)) {
    throw new Error(`segment ${JSON.stringify(key)} contains an invalid target key`);
  }
  if (!included.length && !excluded.length && (!Array.isArray(conditions) || !conditions.length)) throw new Error(`segment ${JSON.stringify(key)} has no matching criteria`);
  const denied = new Set(excluded);
  const overlap = included.find((entry) => denied.has(entry));
  if (overlap) throw new Error(`segment ${JSON.stringify(key)} both includes and excludes ${JSON.stringify(overlap)}`);
  if (!Array.isArray(conditions)) throw new Error(`segment ${JSON.stringify(key)} conditions must be an array`);
  conditions.forEach(validateCondition);
}

function validateFlag(key: string, value: unknown, flags: Record<string, unknown>, segments: Record<string, unknown>): void {
  if (!key || !isObject(value) || value.key !== key) throw new Error(`flag key mismatch for ${JSON.stringify(key)}`);
  const type = value.type;
  if (!['boolean', 'string', 'number', 'object'].includes(String(type))) throw new Error(`flag ${JSON.stringify(key)} has unsupported type ${JSON.stringify(type)}`);
  if (typeof value.enabled !== 'boolean') throw new Error(`flag ${JSON.stringify(key)} enabled must be boolean`);
  if (!isObject(value.variants) || !Object.keys(value.variants).length) throw new Error(`flag ${JSON.stringify(key)} has no variants`);
  if (typeof value.offVariant !== 'string' || !Object.hasOwn(value.variants, value.offVariant)) throw new Error(`flag ${JSON.stringify(key)} references a missing off variant`);
  if (value.forcedVariantKey !== undefined && (!nonEmptyString(value.forcedVariantKey) || !Object.hasOwn(value.variants, value.forcedVariantKey))) {
    throw new Error('forcedVariantKey must reference an existing variant');
  }
  for (const [variant, variantValue] of Object.entries(value.variants)) {
    if (!matchesType(variantValue, String(type))) throw new Error(`flag ${JSON.stringify(key)} variant ${JSON.stringify(variant)} does not match type ${JSON.stringify(type)}`);
  }
  const prerequisites = value.prerequisites ?? [];
  if (!Array.isArray(prerequisites)) throw new Error(`flag ${JSON.stringify(key)} prerequisites must be an array`);
  for (const prerequisite of prerequisites) {
    if (!isObject(prerequisite) || typeof prerequisite.flagKey !== 'string' || typeof prerequisite.variant !== 'string') throw new Error(`flag ${JSON.stringify(key)} has an invalid prerequisite`);
    const dependency = flags[prerequisite.flagKey];
    if (!isObject(dependency) || !isObject(dependency.variants) || !Object.hasOwn(dependency.variants, prerequisite.variant)) throw new Error(`flag ${JSON.stringify(key)} prerequisite references a missing flag or variant`);
  }
  const rules = value.rules ?? [];
  if (!Array.isArray(rules)) throw new Error(`flag ${JSON.stringify(key)} rules must be an array`);
  const ids = new Set<string>();
  rules.forEach((rule, index) => validateRule(key, index, value, rule, segments, ids));
  const metadata = value.metadata ?? {};
  if (!isObject(metadata) || !Object.values(metadata).every(metadataValue)) throw new Error(`flag ${JSON.stringify(key)} metadata has unsupported value type`);
}

function validateRule(flagKey: string, index: number, flag: Record<string, unknown>, value: unknown, segments: Record<string, unknown>, ids: Set<string>): void {
  if (!isObject(value) || typeof value.id !== 'string' || !value.id) throw new Error(`flag ${JSON.stringify(flagKey)} rule ${index} has no id`);
  if (ids.has(value.id)) throw new Error(`flag ${JSON.stringify(flagKey)} has duplicate rule id ${JSON.stringify(value.id)}`);
  ids.add(value.id);
  if (value.segment !== undefined && typeof value.segment !== 'string') throw new Error(`flag ${JSON.stringify(flagKey)} rule ${JSON.stringify(value.id)} has invalid segment`);
  if (value.segment && !Object.hasOwn(segments, value.segment)) throw new Error(`flag ${JSON.stringify(flagKey)} rule references missing segment ${JSON.stringify(value.segment)}`);
  validateTimeWindow(value.timeWindow);
  const percentage = value.percentage ?? [];
  if (value.serve !== undefined && Array.isArray(percentage) && percentage.length) throw new Error(`flag ${JSON.stringify(flagKey)} rule has both actions`);
  if (value.serve === undefined && (!Array.isArray(percentage) || !percentage.length)) throw new Error(`flag ${JSON.stringify(flagKey)} rule has no action`);
  if (value.serve !== undefined) {
    if (!isObject(value.serve) || typeof value.serve.variant !== 'string' || !isObject(flag.variants) || !Object.hasOwn(flag.variants, value.serve.variant)) throw new Error(`flag ${JSON.stringify(flagKey)} rule has invalid variant`);
  }
  if (!Array.isArray(percentage)) throw new Error('percentage must be an array');
  let total = 0;
  for (const allocation of percentage) {
    if (!isObject(allocation) || !Number.isSafeInteger(allocation.weight) || Number(allocation.weight) < 0 || Number(allocation.weight) > 10_000 || typeof allocation.variant !== 'string' || !isObject(flag.variants) || !Object.hasOwn(flag.variants, allocation.variant)) throw new Error('percentage allocation is invalid');
    total += Number(allocation.weight);
  }
  if (percentage.length && total !== 10_000) throw new Error(`percentage total is ${total}, want 10000`);
  const conditions = value.conditions ?? [];
  if (!Array.isArray(conditions)) throw new Error('rule conditions must be an array');
  conditions.forEach(validateCondition);
  if (value.matchTrafficBps !== undefined && (!Number.isSafeInteger(value.matchTrafficBps) || Number(value.matchTrafficBps) < 0 || Number(value.matchTrafficBps) > 10_000)) {
    throw new Error('matchTrafficBps must be an integer between 0 and 10000');
  }
  if (value.conditionGroups !== undefined) {
    if (value.conditions !== undefined || !Array.isArray(value.conditionGroups)) {
      throw new Error('conditionGroups must be an array and cannot be combined with conditions');
    }
    for (const group of value.conditionGroups) {
      if (!Array.isArray(group) || !group.length) throw new Error('condition group must be a non-empty array');
      group.forEach(validateCondition);
    }
  }
}

function validateCondition(value: unknown): void {
  if (!isObject(value) || typeof value.attribute !== 'string' || !value.attribute || typeof value.operator !== 'string' || !operators.has(value.operator)) throw new Error('condition has an invalid attribute or operator');
  const operator = value.operator;
  if (['equals', 'not_equals'].includes(operator) && value.value == null) throw new Error(`operator ${operator} requires value`);
  if (['starts_with', 'ends_with'].includes(operator) && typeof value.value !== 'string') throw new Error(`operator ${operator} requires a string value`);
  if (versionOperators.has(operator) && !parseVersion(value.value)) throw new Error(`operator ${operator} requires a valid version string`);
  if (['greater_than', 'greater_or_equal', 'less_than', 'less_or_equal'].includes(operator) && !finiteNumber(value.value)) throw new Error(`operator ${operator} requires a numeric value`);
  if (['in', 'not_in'].includes(operator) && (!Array.isArray(value.values) || !value.values.length)) throw new Error(`operator ${operator} requires values`);
  if (value.value !== undefined) validateJsonValue(value.value, 'condition value');
  if (value.values !== undefined) {
    if (!Array.isArray(value.values)) throw new Error('condition values must be an array');
    value.values.forEach((entry) => validateJsonValue(entry, 'condition value'));
  }
}

function validateTimeWindow(value: unknown): void {
  if (value === undefined) return;
  if (!isObject(value) || (!value.start && !value.end)) throw new Error('time window requires start or end');
  const start = value.start ? parseRfc3339Micros(value.start, 'time window start') : undefined;
  const end = value.end ? parseRfc3339Micros(value.end, 'time window end') : undefined;
  if (start !== undefined && end !== undefined && start >= end) throw new Error('time window start must be before end');
}

function validatePrerequisites(flags: Record<string, unknown>): void {
  const state = new Map<string, number>();
  const depths = new Map<string, number>();
  const visit = (key: string, pathDepth: number): number => {
    if (pathDepth > MAX_PREREQUISITE_DEPTH) throw new Error(`flag prerequisite chain exceeds depth ${MAX_PREREQUISITE_DEPTH}`);
    if (state.get(key) === 1) throw new Error(`flag prerequisite cycle includes ${JSON.stringify(key)}`);
    if (state.get(key) === 2) return depths.get(key)!;
    state.set(key, 1);
    const flag = flags[key] as Record<string, unknown>;
    let depth = 1;
    for (const prerequisite of (flag.prerequisites ?? []) as Record<string, string>[]) depth = Math.max(depth, visit(prerequisite.flagKey!, pathDepth + 1) + 1);
    if (depth > MAX_PREREQUISITE_DEPTH) throw new Error(`flag prerequisite chain exceeds depth ${MAX_PREREQUISITE_DEPTH}`);
    state.set(key, 2);
    depths.set(key, depth);
    return depth;
  };
  Object.keys(flags).forEach((key) => visit(key, 1));
}

export function validateIntegrityShape(value: unknown): void {
  if (value === undefined) return;
  if (!isObject(value) || value.algorithm !== 'sha256' || value.canonicalization !== 'JCS') throw new Error('unsupported snapshot integrity metadata');
  if (typeof value.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(value.checksum)) throw new Error('snapshot checksum must be a SHA-256 hex digest');
  const signature = value.signature ?? '';
  if (typeof signature !== 'string' || (value.keyId !== undefined && typeof value.keyId !== 'string') || (value.signatureAlgorithm !== undefined && typeof value.signatureAlgorithm !== 'string')) throw new Error('snapshot signature metadata must be strings');
  if (!signature) {
    if (value.keyId || value.signatureAlgorithm) throw new Error('snapshot signature metadata requires a signature');
    return;
  }
  let signatureLength = 0;
  try { if (/^[A-Za-z0-9+/]{86}==$/.test(signature)) signatureLength = decodeBase64(signature).byteLength; } catch { /* reported below */ }
  if (!value.keyId || value.signatureAlgorithm !== 'ed25519' || signatureLength !== 64) throw new Error('snapshot signature is not valid Ed25519 metadata');
}

export function matchesType(value: unknown, type: string): boolean {
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return finiteNumber(value);
  if (type === 'object') {
    if (!Array.isArray(value) && !isObject(value)) return false;
    try { validateJsonValue(value, 'object variant'); return true; } catch { return false; }
  }
  return false;
}

export function matchesRuntimeType(value: unknown, type: string): boolean {
  if (type === 'boolean') return typeof value === 'boolean';
  if (type === 'string') return typeof value === 'string';
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (type === 'object') return Array.isArray(value) || isObject(value);
  return false;
}

function finiteNumber(value: unknown): value is number { return isJsonNumber(value); }
function nonEmptyString(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }
function metadataValue(value: unknown): boolean { return typeof value === 'boolean' || typeof value === 'string' || finiteNumber(value); }
