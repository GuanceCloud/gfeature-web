import type { JsonValue, Resolution } from './types.js';

export function errorResolution<T extends JsonValue>(value: T, errorCode: string, errorMessage: string): Resolution<T> {
  return { value, reason: 'ERROR', errorCode, errorMessage, metadata: {} };
}
