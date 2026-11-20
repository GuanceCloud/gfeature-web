import { parseJsonObject } from './strict-json.js';
import { canonicalize } from './jcs.js';
import { hex } from './encoding.js';
import { sha256 } from './sha256.js';

export interface SnapshotCacheEntry {
  payload: string;
  storedAt: number;
}

export interface SnapshotCache {
  load(): Promise<SnapshotCacheEntry | undefined>;
  save(payload: string, rejectedPayload?: string): Promise<void>;
  clear?(): Promise<void>;
}

interface StoredEnvelope {
  version: 1;
  storedAt: number;
  payload: string;
}

export class SnapshotCacheRejectedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'cached snapshot was rejected', { cause });
  }
}

class BrowserCacheConflictError extends Error {
  constructor(readonly revision: number) {
    super(`cached snapshot revision ${revision} has conflicting immutable content`);
  }
}

const CACHE_CHANGED = Symbol('cache changed');

export class BrowserStorageCache implements SnapshotCache {
  readonly key: string;

  constructor(private readonly storage: Storage, project: string, environment: string, prefix = 'gfeature') {
    if (!project || !environment || !prefix) throw new Error('cache prefix, project, and environment are required');
    this.key = `${prefix}:${encodeURIComponent(project)}:${encodeURIComponent(environment)}`;
  }

  forCredentials(endpoint: string, token: string, project: string, environment: string): BrowserStorageCache {
    const credentialScope = hex(sha256(endpoint.replace(/\/+$/, '') + '\0' + token));
    return new BrowserStorageCache(this.storage, project, environment, this.key + (token ? ':dataway:' : ':direct:') + credentialScope);
  }

  async load(): Promise<SnapshotCacheEntry | undefined> {
    for (let attempt = 0; attempt < 32; attempt++) {
      const loaded = this.loadOnce();
      if (loaded === CACHE_CHANGED) continue;
      if (loaded) this.publishVersion(loaded.payload, fingerprint(loaded.payload), loaded.storedAt, false);
      return loaded;
    }
    throw new Error('cached snapshot kept changing while it was read');
  }

  private loadOnce(): SnapshotCacheEntry | undefined | typeof CACHE_CHANGED {
    const versions = this.versionKeys();
    let versioned: SnapshotCacheEntry | undefined;
    let conflict: BrowserCacheConflictError | undefined;
    if (versions.length) {
      const revision = Math.max(...versions.map((entry) => entry.revision));
      const newest = versions.filter((entry) => entry.revision === revision);
      if (newest.length !== 1) conflict = new BrowserCacheConflictError(revision);
      else {
        versioned = this.loadKey(newest[0]!.key, newest[0]!.fingerprint, revision);
        if (!versioned) return CACHE_CHANGED;
        if (!this.selectionCurrent(newest[0]!)) return CACHE_CHANGED;
      }
    }
    let legacy: SnapshotCacheEntry | undefined;
    try { legacy = this.loadKey(this.key); }
    catch (error) { if (!versioned && !conflict) throw error; }
    if (conflict) {
      if (legacy && fingerprint(legacy.payload).revision > conflict.revision) return legacy;
      throw conflict;
    }
    return newestEntry(versioned, legacy);
  }

  private loadKey(key: string, expectedFingerprint?: string, expectedRevision?: number): SnapshotCacheEntry | undefined {
    const value = this.storage.getItem(key);
    if (value === null) return undefined;
    let envelope: unknown;
    try {
      envelope = parseJsonObject(value);
      if (!isEnvelope(envelope)) throw new Error('cached snapshot envelope is invalid');
      const actual = fingerprint(envelope.payload);
      if (expectedFingerprint && actual.value !== expectedFingerprint) throw new Error('cached snapshot fingerprint mismatch');
      if (expectedRevision !== undefined && actual.revision !== expectedRevision) throw new Error('cached snapshot revision key mismatch');
    } catch (error) {
      throw new SnapshotCacheRejectedError(error);
    }
    const storedAt = expectedRevision === undefined ? envelope.storedAt : this.oldestStoredAt(key, envelope.storedAt);
    return { payload: envelope.payload, storedAt };
  }

  async save(payload: string, rejectedPayload?: string): Promise<void> {
    const candidate = fingerprint(payload);
    this.pruneRejectedEntries(rejectedPayload);
    let existing: SnapshotCacheEntry | undefined;
    try {
      existing = await this.load();
    } catch (error) {
      if (!(error instanceof BrowserCacheConflictError) || candidate.revision <= error.revision) throw error;
    }
    if (existing) {
      const current = fingerprint(existing.payload);
      if (current.revision > candidate.revision) return;
      if (current.revision === candidate.revision) {
        if (current.value !== candidate.value) throw new BrowserCacheConflictError(candidate.revision);
        this.publishVersion(payload, candidate, existing.storedAt);
        return;
      }
    }
    this.publishVersion(payload, candidate, Date.now());
  }

  private publishVersion(
    payload: string,
    candidate: { revision: number; value: string },
    storedAt: number,
    prune = true,
  ): void {
    const envelope: StoredEnvelope = { version: 1, storedAt, payload };
    const versionKey = `${this.versionPrefix()}${candidate.revision}:${candidate.value}`;
    const ageKey = `${versionKey}:age:${Math.floor(storedAt)}`;
    if (this.storage.getItem(ageKey) === null) this.storage.setItem(ageKey, '1');
    if (this.storage.getItem(versionKey) === null) this.storage.setItem(versionKey, JSON.stringify(envelope));
    // load() can anchor a legacy payload before the provider verifies its signature.
    if (!prune) return;
    const versions = this.versionKeys();
    const obsolete = new Set(versions.filter((entry) => entry.revision < candidate.revision).map((entry) => entry.key));
    for (const key of obsolete) this.storage.removeItem(key);
    for (const key of this.storageKeys()) {
      const marker = key.lastIndexOf(':age:');
      if (marker >= 0 && /^\d+$/.test(key.slice(marker + 5)) && obsolete.has(key.slice(0, marker))) this.storage.removeItem(key);
    }
  }

  async clear(): Promise<void> {
    this.storage.removeItem(this.key);
    for (const key of this.storageKeys()) if (key.startsWith(this.versionPrefix())) this.storage.removeItem(key);
  }

  private pruneRejectedEntries(rejectedPayload?: string): void {
    for (const version of this.versionKeys()) {
      try {
        const entry = this.loadKey(version.key, version.fingerprint, version.revision);
        if (entry && entry.payload === rejectedPayload) this.removeRejectedEntry(version.key, true);
      }
      catch (error) {
        if (!(error instanceof SnapshotCacheRejectedError)) throw error;
        this.removeRejectedEntry(version.key, true);
      }
    }
    try {
      const entry = this.loadKey(this.key);
      if (entry && entry.payload === rejectedPayload) this.removeRejectedEntry(this.key, false);
    }
    catch (error) {
      if (!(error instanceof SnapshotCacheRejectedError)) throw error;
      this.removeRejectedEntry(this.key, false);
    }
  }

  private removeRejectedEntry(key: string, versioned: boolean): void {
    this.storage.removeItem(key);
    if (!versioned) return;
    const prefix = `${key}:age:`;
    for (const storedKey of this.storageKeys()) if (storedKey.startsWith(prefix)) this.storage.removeItem(storedKey);
  }

  private versionPrefix(): string { return `${this.key}:revision:`; }

  private versionKeys(): Array<{ key: string; revision: number; fingerprint: string }> {
    const prefix = this.versionPrefix();
    const result: Array<{ key: string; revision: number; fingerprint: string }> = [];
    for (let index = 0; index < this.storage.length; index++) {
      const key = this.storage.key(index);
      if (!key?.startsWith(prefix)) continue;
      const match = /^(\d+):([0-9a-f]{64})$/.exec(key.slice(prefix.length));
      const revision = Number(match?.[1]);
      if (match && Number.isSafeInteger(revision) && revision > 0) result.push({ key, revision, fingerprint: match[2]! });
    }
    return result;
  }

  private oldestStoredAt(versionKey: string, fallback: number): number {
    const prefix = `${versionKey}:age:`;
    let oldest = fallback;
    for (const key of this.storageKeys()) {
      if (!key.startsWith(prefix)) continue;
      const value = key.slice(prefix.length);
      if (!/^\d+$/.test(value)) continue;
      const storedAt = Number(value);
      if (Number.isSafeInteger(storedAt) && storedAt > 0 && storedAt < oldest) oldest = storedAt;
    }
    return oldest;
  }

  private selectionCurrent(selected: { key: string; revision: number; fingerprint: string }): boolean {
    const versions = this.versionKeys();
    if (!versions.length) return false;
    const revision = Math.max(...versions.map((entry) => entry.revision));
    const newest = versions.filter((entry) => entry.revision === revision);
    return newest.length === 1 && newest[0]!.key === selected.key && newest[0]!.fingerprint === selected.fingerprint;
  }

  private storageKeys(): string[] {
    return Array.from({ length: this.storage.length }, (_, index) => this.storage.key(index)).filter((key): key is string => key !== null);
  }
}

function newestEntry(versioned: SnapshotCacheEntry | undefined, legacy: SnapshotCacheEntry | undefined): SnapshotCacheEntry | undefined {
  if (!versioned) return legacy;
  if (!legacy) return versioned;
  const versionedFingerprint = fingerprint(versioned.payload);
  const legacyFingerprint = fingerprint(legacy.payload);
  if (legacyFingerprint.revision > versionedFingerprint.revision) return legacy;
  if (legacyFingerprint.revision < versionedFingerprint.revision) return versioned;
  if (legacyFingerprint.value !== versionedFingerprint.value) throw new BrowserCacheConflictError(legacyFingerprint.revision);
  return { payload: versioned.payload, storedAt: Math.min(versioned.storedAt, legacy.storedAt) };
}

function fingerprint(payload: string): { revision: number; value: string } {
  const document = parseJsonObject(payload);
  const revision = Number(document.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('cached snapshot revision must be a positive safe integer');
  delete document.integrity;
  return { revision, value: hex(sha256(canonicalize(document))) };
}

function isEnvelope(value: unknown): value is StoredEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const envelope = value as Partial<StoredEnvelope>;
  return envelope.version === 1 && typeof envelope.payload === 'string' &&
    typeof envelope.storedAt === 'number' && Number.isFinite(envelope.storedAt) && envelope.storedAt > 0;
}
