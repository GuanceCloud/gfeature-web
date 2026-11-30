import type { TrustedKey } from './types.js';

export function copyTrustedKeys(keys: Record<string, TrustedKey>): Record<string, TrustedKey> {
  const copy: Record<string, TrustedKey> = Object.create(null) as Record<string, TrustedKey>;
  for (const [keyId, value] of Object.entries(keys)) {
    copy[keyId] = value instanceof Uint8Array ? value.slice() : value;
  }
  return copy;
}
