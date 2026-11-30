import { decodeBase64, decodeHex, equalBytes, utf8 } from './encoding.js';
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
  return verifyChecksumAndSignature(snapshot, {}, false, requireIntegrity);
}

async function verifyChecksumAndSignature(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean, requireIntegrity: boolean): Promise<void> {
  const integrity = snapshot.integrity;
  if (integrity === undefined) {
    if (requireSignature) throw new Error('snapshot signature is required');
    if (requireIntegrity) throw new Error('snapshot integrity is required');
    return;
  }
  validateIntegrityShape(integrity);
  const metadata = integrity as JsonObject;
  const digest = sha256(canonicalPayload(snapshot));
  if (!equalBytes(digest, decodeHex(String(metadata.checksum)))) throw new Error('snapshot checksum mismatch');
  if (!metadata.signature) {
    if (requireIntegrity && (Object.hasOwn(metadata, 'signature') || Object.hasOwn(metadata, 'keyId') || Object.hasOwn(metadata, 'signatureAlgorithm'))) {
      throw new Error('snapshot signature metadata requires a signature');
    }
    if (requireSignature) throw new Error('snapshot signature is required');
    return;
  }
  const keyId = String(metadata.keyId);
  const trusted = Object.hasOwn(trustedKeys, keyId) ? trustedKeys[keyId] : undefined;
  if (!trusted) throw new Error(`snapshot signing key ${JSON.stringify(keyId)} is not trusted`);
  const signature = decodeBase64(String(metadata.signature));
  const key = await publicKey(trusted);
  if (!(await crypto.subtle.verify({ name: 'Ed25519' }, key, arrayBuffer(signature), arrayBuffer(digest)))) throw new Error('snapshot signature verification failed');
}

async function publicKey(value: TrustedKey): Promise<CryptoKey> {
  if (isCryptoKey(value)) return value;
  const bytes = typeof value === 'string' ? decodeBase64(value) : value;
  if (bytes.byteLength !== 32) throw new Error('trusted Ed25519 public key must contain 32 bytes');
  if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is required for Ed25519 verification');
  return crypto.subtle.importKey('raw', arrayBuffer(bytes), { name: 'Ed25519' }, false, ['verify']);
}

function isCryptoKey(value: TrustedKey): value is CryptoKey {
  return typeof CryptoKey !== 'undefined' && value instanceof CryptoKey;
}

function arrayBuffer(value: Uint8Array): ArrayBuffer {
  return value.slice().buffer as ArrayBuffer;
}
