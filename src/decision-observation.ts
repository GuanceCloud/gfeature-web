import type { EvaluationDetails, FlagEvaluationOptions, FlagValue } from '@openfeature/web-sdk';
import type { Telemetry } from './telemetry.js';

// The official client passes the same invocation hints to composite children.
// Identify the winning resolver by its result metadata, even for concurrent reads.
interface DecisionRead {
  started: number;
  candidates: WeakMap<object, Telemetry>;
  first?: Telemetry;
  selected?: Telemetry;
}

export const decisionHints = new WeakMap<object, DecisionRead>();
export const decisionContexts = new WeakSet<object>();

export function decisionOptions(options?: FlagEvaluationOptions): FlagEvaluationOptions {
  const hints = { ...options?.hookHints };
  const read: DecisionRead = { started: Date.now(), candidates: new WeakMap() };
  decisionHints.set(hints, read);
  return { ...options, hookHints: hints, hooks: [...options?.hooks ?? [], {
    after(_context, details) {
      const owner = read.candidates.get(details.flagMetadata);
      if (owner) read.selected = owner;
    },
    finally(context, details: EvaluationDetails<FlagValue>) {
      const owner = read.candidates.get(details.flagMetadata) ?? read.selected ?? (details.errorCode ? read.first : undefined);
      return owner?.recordDecision(context, details, read.started);
    },
  }] };
}
