import { decodeBase64, decodeHex, equalBytes, utf8 } from './encoding.js';
import { canonicalize } from './jcs.js';
import { clone, validateJsonValue } from './schema.js';
import { sha256 } from './sha256.js';
import type { JsonObject, TrustedKey } from './types.js';

export function canonicalPayload(snapshot: JsonObject): Uint8Array {
  validateJsonValue(snapshot, 'snapshot');
  const payload = clone(snapshot);
  delete payload.integrity;
  return utf8(canonicalize(payload));
}

export async function verifyIntegrity(snapshot: JsonObject, trustedKeys: Record<string, TrustedKey>, requireSignature: boolean): Promise<void> {
  const integrity = snapshot.integrity;
  if (integrity === undefined) {
    if (requireSignature) throw new Error('snapshot signature is required');
    return;
  }
  const metadata = integrity as JsonObject;
  const digest = sha256(canonicalPayload(snapshot));
  if (!equalBytes(digest, decodeHex(String(metadata.checksum)))) throw new Error('snapshot checksum mismatch');
  if (!metadata.signature) {
    if (requireSignature) throw new Error('snapshot signature is required');
    return;
  }
  const keyId = String(metadata.keyId);
  const trusted = trustedKeys[keyId];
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
