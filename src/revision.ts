import { canonicalize } from './jcs.js';
import type { JsonObject, JsonValue } from './types.js';
import { Snapshot } from './snapshot.js';

export function sameRevision(current: Snapshot, candidate: Snapshot): boolean {
  if (current.etag && current.etag !== candidate.etag) return false;
  const left = current.cloneData();
  const right = candidate.cloneData();
  delete left.integrity;
  delete right.integrity;
  if (!current.etag) { delete left.etag; delete right.etag; }
  return canonicalize(left) === canonicalize(right);
}

export function changedFlagKeys(current: Snapshot, candidate: Snapshot): string[] {
  const leftSegments = (current.data.segments ?? {}) as Record<string, JsonValue>;
  const rightSegments = (candidate.data.segments ?? {}) as Record<string, JsonValue>;
  const changedSegments = new Set([...Object.keys(leftSegments), ...Object.keys(rightSegments)]
    .filter((key) => serialized(leftSegments[key]) !== serialized(rightSegments[key])));
  const leftFlags = current.data.flags as Record<string, JsonObject>;
  const rightFlags = candidate.data.flags as Record<string, JsonObject>;
  const changed = new Set<string>();
  for (const key of new Set([...Object.keys(leftFlags), ...Object.keys(rightFlags)])) {
    if (serialized(leftFlags[key]) !== serialized(rightFlags[key])) { changed.add(key); continue; }
    for (const rule of (rightFlags[key]?.rules ?? []) as JsonObject[]) {
      if (typeof rule.segment === 'string' && changedSegments.has(rule.segment)) { changed.add(key); break; }
    }
  }
  addPrerequisiteDependents(changed, leftFlags, rightFlags);
  return [...changed].sort();
}

function addPrerequisiteDependents(changed: Set<string>, ...flagSets: Record<string, JsonObject>[]): void {
  const reverse = new Map<string, Set<string>>();
  for (const flags of flagSets) {
    for (const [dependent, flag] of Object.entries(flags)) {
      for (const prerequisite of (flag.prerequisites ?? []) as JsonObject[]) {
        if (typeof prerequisite.flagKey !== 'string') continue;
        const dependents = reverse.get(prerequisite.flagKey) ?? new Set<string>();
        dependents.add(dependent);
        reverse.set(prerequisite.flagKey, dependents);
      }
    }
  }
  const queue = [...changed];
  for (let index = 0; index < queue.length; index++) {
    for (const dependent of reverse.get(queue[index]!) ?? []) {
      if (!changed.has(dependent)) { changed.add(dependent); queue.push(dependent); }
    }
  }
}

function serialized(value: JsonValue | undefined): string { return value === undefined ? '' : canonicalize(value); }
