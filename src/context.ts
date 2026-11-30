import { canonicalize } from './jcs.js';
import { isJsonNumber, isObject, MAX_JSON_GRAPH_NODES, validateContextValue, validateJsonValue } from './schema.js';
import type { JsonObject } from './types.js';

export function contextObject(context: unknown): JsonObject {
  if (!isObject(context)) return {};
  validateContextValue(context, 'evaluation context');
  const normalized = normalizeContextValue(context, 0, new WeakSet<object>(), { remaining: MAX_JSON_GRAPH_NODES });
  validateJsonValue(normalized, 'evaluation context');
  return normalized as JsonObject;
}

// Invalid contexts never have a cached assignment. A subsequent valid context
// must still be able to replace them.
export function cachedContextKey(context: unknown): string | undefined {
  try { return canonicalize(contextObject(context)); }
  catch { return undefined; }
}

function normalizeContextValue(value: unknown, depth: number, active: WeakSet<object>, work: { remaining: number }): unknown {
  if (depth > 128) throw new Error('evaluation context nesting exceeds depth 128');
  if (work.remaining-- <= 0) throw new Error(`evaluation context exceeds JSON graph work budget ${MAX_JSON_GRAPH_NODES}`);
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('evaluation context contains an invalid date');
    return value.toISOString().replace(/\.000Z$/, 'Z').replace(/(\.\d*?[1-9])0+Z$/, '$1Z');
  }
  if (!Array.isArray(value) && !isObject(value)) return value;
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error('evaluation context contains an unsupported value');
    }
  }
  if (active.has(value)) throw new Error('evaluation context contains a circular value');
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const normalized = new Array<unknown>(value.length);
      for (let index = 0; index < value.length; index++) {
        if (!(index in value)) throw new Error('evaluation context contains a sparse array');
        normalized[index] = normalizeContextValue(value[index], depth + 1, active, work);
      }
      return normalized;
    }
    return Object.fromEntries(Object.entries(value)
      .map(([key, entry]) => [key, normalizeContextValue(entry, depth + 1, active, work)]));
  } finally {
    active.delete(value);
  }
}

export function scalarMetadata(value: unknown): Record<string, boolean | number | string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([, entry]) => typeof entry === 'boolean' || typeof entry === 'string' || isJsonNumber(entry))) as Record<string, boolean | number | string>;
}
