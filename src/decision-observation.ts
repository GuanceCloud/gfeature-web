import { MultiProvider, OpenFeature, type Client, type EvaluationDetails, type FlagEvaluationOptions, type FlagValue, type Provider } from '@openfeature/web-sdk';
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

export const decisionReporters = new WeakMap<Provider, Telemetry>();

function firstReporter(provider: Provider): Telemetry | undefined {
  if (!(provider instanceof MultiProvider)) return decisionReporters.get(provider);
  for (const entry of provider.providerEntries) {
    const reporter = firstReporter(entry.provider);
    if (reporter) return reporter;
  }
  return undefined;
}

export function decisionOptions(client: Client, options?: FlagEvaluationOptions): FlagEvaluationOptions {
  // Capture this binding before hooks run. An asynchronous read can outlive a rebind.
  const root = OpenFeature.getProvider(client.metadata.domain);
  const hints = { ...options?.hookHints };
  const read: DecisionRead = { started: Date.now(), candidates: new WeakMap() };
  decisionHints.set(hints, read);
  return { ...options, hookHints: hints, hooks: [...options?.hooks ?? [], {
    after(_context, details) {
      const owner = read.candidates.get(details.flagMetadata);
      if (owner) read.selected = owner;
    },
    finally(context, details: EvaluationDetails<FlagValue>) {
      let owner = read.candidates.get(details.flagMetadata) ?? read.selected;
      if (!owner && details.errorCode) {
        owner = read.first;
        // A before hook can stop the composite before any child sees the call.
        if (!owner && root instanceof MultiProvider && root.metadata === context.providerMetadata) {
          owner = firstReporter(root);
        }
      }
      return owner?.recordDecision(context, details, read.started);
    },
  }] };
}
