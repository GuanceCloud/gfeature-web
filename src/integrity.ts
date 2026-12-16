import { decodeHex, equalBytes, utf8 } from './encoding.js';
import { canonicalize } from './jcs.js';
import { clone, validateJsonValue } from './schema.js';
import { sha256 } from './sha256.js';
import type { JsonObject, TrustedKey } from './types.js';
import { validateIntegrityShape } from './validation.js';

export function canonicalPayload(snapshot: JsonObject): Uint8Array {
  validateJsonValue(snapshot, 'snapshot');
  const payload = clone(snapshot);
  delete payload.integrity;
  return utf8(canonicalize(payload));
}

export function verifyIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean): Promise<void> {
  return verifySnapshotIntegrity(snapshot, trustedKeys, requireSignature, false);
}

export function verifyDeliveredIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean): Promise<void> {
  return verifySnapshotIntegrity(snapshot, trustedKeys, requireSignature, true);
}

async function verifySnapshotIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean, requireIntegrity: boolean): Promise<void> {
  const integrity = snapshot.integrity;
  if (requireSignature || Object.keys(trustedKeys).length || (integrity && typeof integrity === 'object' &&
      ['signature', 'keyId', 'signatureAlgorithm'].some(key => Object.hasOwn(integrity, key)))) {
    throw new Error('snapshot signing is disabled');
  }
  if (integrity === undefined) {
    if (requireIntegrity) throw new Error('snapshot integrity is required');
    return;
  }
  validateIntegrityShape(integrity);
  const metadata = integrity as JsonObject;
  const digest = sha256(canonicalPayload(snapshot));
  if (!equalBytes(digest, decodeHex(String(metadata.checksum)))) throw new Error('snapshot checksum mismatch');
}
