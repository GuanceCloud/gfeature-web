import { isObject } from './schema.js';
import type { JsonObject } from './types.js';

const SNAPSHOT = ['schemaVersion', 'evaluatorVersion', 'project', 'environment', 'revision', 'etag', 'generatedAt', 'segments', 'flags', 'integrity'];
const SEGMENT = ['key', 'included', 'excluded', 'conditions'];
const FLAG = ['key', 'type', 'enabled', 'offVariant', 'forcedVariantKey', 'variants', 'prerequisites', 'rules', 'metadata'];
const PREREQUISITE = ['flagKey', 'variant'];
const RULE = ['id', 'segment', 'timeWindow', 'conditions', 'conditionGroups', 'matchTrafficBps', 'serve', 'percentage'];
const WINDOW = ['start', 'end'];
const CONDITION = ['attribute', 'operator', 'value', 'values'];
const SERVE = ['variant'];
const ALLOCATION = ['variant', 'weight'];
const INTEGRITY = ['algorithm', 'canonicalization', 'checksum', 'keyId', 'signatureAlgorithm', 'signature'];

export function validateSnapshotShape(snapshot: JsonObject): void {
  allowed(snapshot, SNAPSHOT, 'snapshot');
  entries(snapshot.segments, (value) => shape(value, SEGMENT, 'segment', (segment) => conditions(segment.conditions)));
  entries(snapshot.flags, (value) => shape(value, FLAG, 'flag', (flag) => {
    list(flag.prerequisites, (entry) => shape(entry, PREREQUISITE, 'prerequisite'));
    list(flag.rules, rule);
  }));
  shape(snapshot.integrity, INTEGRITY, 'integrity');
}

function rule(value: unknown): void {
  shape(value, RULE, 'rule', (entry) => {
    shape(entry.timeWindow, WINDOW, 'time window');
    conditions(entry.conditions);
    if (Object.hasOwn(entry, 'conditions') && Object.hasOwn(entry, 'conditionGroups')) {
      throw new Error('conditions and conditionGroups cannot be combined');
    }
    list(entry.conditionGroups, (group) => list(group, (condition) => shape(condition, CONDITION, 'condition', (item) => {
      if (Object.hasOwn(item, 'values') && (!Array.isArray(item.values) || !item.values.length)) {
        throw new Error('group condition values must be a non-empty array');
      }
    })));
    shape(entry.serve, SERVE, 'serve');
    list(entry.percentage, (allocation) => shape(allocation, ALLOCATION, 'allocation'));
  });
}

function conditions(value: unknown): void { list(value, (entry) => shape(entry, CONDITION, 'condition')); }
function entries(value: unknown, visit: (entry: unknown) => void): void { if (isObject(value)) Object.values(value).forEach(visit); }
function list(value: unknown, visit: (entry: unknown) => void): void { if (Array.isArray(value)) value.forEach(visit); }

function shape(value: unknown, keys: string[], label: string, visit?: (entry: JsonObject) => void): void {
  if (!isObject(value)) return;
  allowed(value, keys, label);
  visit?.(value as JsonObject);
}

function allowed(value: Record<string, unknown>, keys: string[], label: string): void {
  const expected = new Set(keys);
  const unknown = Object.keys(value).find((key) => !expected.has(key));
  if (unknown) throw new Error(`${label} contains unknown field ${JSON.stringify(unknown)}`);
}
