import { createHash } from 'node:crypto';
import { canonicalPayload } from '../src/integrity.js';
import type { JsonObject } from '../src/types.js';

export function withChecksum(snapshot: JsonObject): JsonObject {
  const checksum = createHash('sha256').update(canonicalPayload(snapshot)).digest('hex');
  return { ...snapshot, integrity: { algorithm: 'sha256', canonicalization: 'JCS', checksum } };
}
