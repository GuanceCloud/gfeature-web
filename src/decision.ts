import type { Client, EvaluationDetails, FlagEvaluationOptions, JsonValue } from '@openfeature/web-sdk';
import { decisionOptions } from './decision-observation.js';
import { localFallbackVariants } from './evaluation-metadata.js';

export interface DecisionDefault<T> {
  readonly value: T;
  readonly branch?: string;
}

export interface Decision<T extends JsonValue> extends EvaluationDetails<T> {
  branchKey?: string;
  branchSource: 'evaluation' | 'caller' | 'snapshot' | 'none';
}

function decision<T extends JsonValue>(details: EvaluationDetails<T>, value: T, branch: string | undefined): Decision<T> {
  if (!details.errorCode) {
    return details.variant === undefined
      ? { ...details, branchSource: 'none' }
      : { ...details, branchKey: details.variant, branchSource: 'evaluation' };
  }
  const { variant: _variant, ...rest } = details;
  const error = { ...rest, reason: 'ERROR', value };
  if (branch) return { ...error, branchKey: branch, branchSource: 'caller' };
  const key = localFallbackVariants.get(details.flagMetadata);
  return key === undefined ? { ...error, branchSource: 'none' } : { ...error, branchKey: key, branchSource: 'snapshot' };
}

export function getBooleanDecision(
  client: Client, flagKey: Parameters<Client['getBooleanDetails']>[0], { value, branch }: DecisionDefault<boolean>,
  options?: FlagEvaluationOptions,
): Decision<boolean> {
  return decision(client.getBooleanDetails(flagKey, value, decisionOptions(client, options)), value, branch);
}

export function getStringDecision(
  client: Client, flagKey: Parameters<Client['getStringDetails']>[0], { value, branch }: DecisionDefault<string>,
  options?: FlagEvaluationOptions,
): Decision<string> {
  return decision(client.getStringDetails(flagKey, value, decisionOptions(client, options)), value, branch);
}

export function getNumberDecision(
  client: Client, flagKey: Parameters<Client['getNumberDetails']>[0], { value, branch }: DecisionDefault<number>,
  options?: FlagEvaluationOptions,
): Decision<number> {
  return decision(client.getNumberDetails(flagKey, value, decisionOptions(client, options)), value, branch);
}

export function getObjectDecision(
  client: Client, flagKey: Parameters<Client['getObjectDetails']>[0], { value, branch }: DecisionDefault<JsonValue>,
  options?: FlagEvaluationOptions,
): Decision<JsonValue> {
  return decision(client.getObjectDetails(flagKey, value, decisionOptions(client, options)), value, branch);
}
