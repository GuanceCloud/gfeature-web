import { parseJsonObject } from './strict-json.js';
import { canonicalize } from './jcs.js';
import { hex } from './encoding.js';
import { sha256 } from './sha256.js';

export interface SnapshotCacheEntry {
  payload: string;
  storedAt: number;
}

export interface SnapshotCacheInvalidation {
  epoch: string;
  emptyRevision: number;
}

export interface SnapshotCache {
  load(): Promise<SnapshotCacheEntry | undefined>;
  save(payload: string, rejectedPayload?: string, validate?: (payload: string) => Promise<boolean>, expectedEpoch?: string): Promise<void>;
  invalidation?(): SnapshotCacheInvalidation | undefined;
  invalidate?(emptyRevision?: number): Promise<SnapshotCacheInvalidation>;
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

  constructor(private readonly storage: Storage, project: string | undefined, environment: string, prefix = 'gfeature') {
    if (!environment || !prefix) throw new Error('cache prefix and environment are required');
    this.key = `${prefix}:${encodeURIComponent(project ?? '')}:${encodeURIComponent(environment)}`;
  }

  forCredentials(endpoint: string, token: string, project: string, environment: string, applicationId?: string): BrowserStorageCache {
    const site = endpoint.replace(/\/+$/, '');
    const credentialScope = hex(sha256(token ? JSON.stringify([site, token, applicationId ?? '']) : site + '\0' + token));
    return new BrowserStorageCache(this.storage, project, environment, this.key + (token ? ':dataway:' : ':direct:') + credentialScope);
  }

  invalidation(): SnapshotCacheInvalidation | undefined {
    const raw = this.storage.getItem(`${this.key}:invalidation`);
    if (raw !== null && (raw.length !== 32 || /[^0-9a-f]/.test(raw))) {
      throw new Error('snapshot cache invalidation is invalid');
    }
    // The floor is authoritative even if a tab exited before it stored an epoch.
    const floor = this.storage.getItem(`${this.key}:empty:hint`) === null ? 0 : this.emptyFloor();
    return raw === null && floor === 0 ? undefined : this.invalidationState(raw, floor);
  }

  async invalidate(emptyRevision?: number): Promise<SnapshotCacheInvalidation> {
    const previous = this.invalidation();
    if (emptyRevision !== undefined && emptyRevision > 0) {
      this.storage.setItem(`${this.key}:empty:hint`, '1');
      this.storage.setItem(`${this.key}:empty:${emptyRevision}`, '1');
      this.emptyFloor(emptyRevision);
    }
    const epoch = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    this.storage.setItem(`${this.key}:invalidation`, epoch);
    this.clearNamespace(this.cacheKey(previous));
    // Another tab may advance the epoch before this tab finishes.
    return this.invalidationState(epoch, this.emptyFloor());
  }

  private invalidationState(epoch: string | null, floor: number): SnapshotCacheInvalidation {
    return { epoch: `${epoch ?? 'empty'}:${floor}`, emptyRevision: floor };
  }

  private emptyFloor(pruneBefore = 0): number {
    const prefix = `${this.key}:empty:`;
    let revision = 0;
    for (const key of this.storageKeys()) {
      if (!key.startsWith(prefix)) continue;
      const suffix = key.slice(prefix.length);
      if (!suffix || /[^0-9]/.test(suffix)) continue;
      const candidate = Number(suffix);
      if (!Number.isSafeInteger(candidate) || candidate <= 0) continue;
      revision = Math.max(revision, candidate);
      if (candidate < pruneBefore) this.storage.removeItem(key);
    }
    return revision;
  }

  async load(): Promise<SnapshotCacheEntry | undefined> {
    const invalidation = this.invalidation();
    const cacheKey = this.cacheKey(invalidation);
    for (let attempt = 0; attempt < 32; attempt++) {
      const loaded = this.loadOnce(cacheKey);
      if (loaded === CACHE_CHANGED) continue;
      if (this.invalidation()?.epoch !== invalidation?.epoch) return undefined;
      if (loaded && invalidation && fingerprint(loaded.payload).revision <= invalidation.emptyRevision) return undefined;
      if (loaded) {
        try { this.publishVersion(cacheKey, loaded.payload, fingerprint(loaded.payload), loaded.storedAt, false); }
        catch { /* Best-effort legacy anchor; allow reads on full or read-only storage. */ }
      }
      return loaded;
    }
    throw new Error('cached snapshot kept changing while it was read');
  }

  private loadOnce(cacheKey: string): SnapshotCacheEntry | undefined | typeof CACHE_CHANGED {
    const versions = this.versionKeys(cacheKey);
    let versioned: SnapshotCacheEntry | undefined;
    let conflict: BrowserCacheConflictError | undefined;
    if (versions.length) {
      const revision = maxRevision(versions);
      const newest = versions.filter((entry) => entry.revision === revision);
      if (newest.length !== 1) conflict = new BrowserCacheConflictError(revision);
      else {
        versioned = this.loadKey(newest[0]!.key, newest[0]!.fingerprint, revision);
        if (!versioned) return CACHE_CHANGED;
        if (!this.selectionCurrent(cacheKey, newest[0]!)) return CACHE_CHANGED;
      }
    }
    let legacy: SnapshotCacheEntry | undefined;
    try { legacy = this.loadKey(cacheKey); }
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

  async save(payload: string, rejectedPayload?: string, validate?: (payload: string) => Promise<boolean>, expectedEpoch?: string): Promise<void> {
    const candidate = fingerprint(payload);
    const invalidation = this.invalidation();
    if (invalidation?.epoch !== expectedEpoch || candidate.revision <= (invalidation?.emptyRevision ?? 0)) {
      throw new Error('snapshot cache write was superseded by invalidation');
    }
    const cacheKey = this.cacheKey(invalidation);
    await this.pruneRejectedEntries(cacheKey, rejectedPayload, validate);
    let existing: SnapshotCacheEntry | undefined;
    try {
      existing = await this.load();
    } catch (error) {
      if (!(error instanceof BrowserCacheConflictError) || candidate.revision <= error.revision) throw error;
    }
    if (this.invalidation()?.epoch !== invalidation?.epoch) throw new Error('snapshot cache was invalidated while saving');
    if (existing) {
      const current = fingerprint(existing.payload);
      if (current.revision > candidate.revision) return;
      if (current.revision === candidate.revision) {
        if (current.value !== candidate.value) throw new BrowserCacheConflictError(candidate.revision);
        this.publishVersion(cacheKey, payload, candidate, existing.storedAt);
        return;
      }
    }
    this.publishVersion(cacheKey, payload, candidate, Date.now());
  }

  private publishVersion(
    cacheKey: string,
    payload: string,
    candidate: { revision: number; value: string },
    storedAt: number,
    prune = true,
  ): void {
    const envelope: StoredEnvelope = { version: 1, storedAt, payload };
    const versionKey = `${this.versionPrefix(cacheKey)}${candidate.revision}:${candidate.value}`;
    const ageKey = `${versionKey}:age:${Math.floor(storedAt)}`;
    let createdAge = false;
    if (this.storage.getItem(ageKey) === null) {
      this.storage.setItem(ageKey, '1');
      createdAge = true;
    }
    try {
      if (this.storage.getItem(versionKey) === null) this.storage.setItem(versionKey, JSON.stringify(envelope));
    } catch (error) {
      if (createdAge) this.storage.removeItem(ageKey);
      throw error;
    }
    // load() can anchor a legacy payload before the provider verifies its signature.
    if (!prune) return;
    const versions = this.versionKeys(cacheKey);
    const obsolete = new Set(versions.filter((entry) => entry.revision < candidate.revision).map((entry) => entry.key));
    for (const key of obsolete) this.storage.removeItem(key);
    for (const key of this.storageKeys()) {
      const marker = key.lastIndexOf(':age:');
      if (marker >= 0 && /^\d+$/.test(key.slice(marker + 5)) && obsolete.has(key.slice(0, marker))) this.storage.removeItem(key);
    }
  }

  async clear(): Promise<void> {
    this.clearNamespace(this.cacheKey(this.invalidation()));
    this.storage.removeItem(this.key);
    const directPrefix = `${this.key}:direct:`;
    const datawayPrefix = `${this.key}:dataway:`;
    for (const key of this.storageKeys()) {
      if (key.startsWith(this.versionPrefix(this.key))) this.storage.removeItem(key);
      const prefix = [directPrefix, datawayPrefix].find((value) => key.startsWith(value));
      if (!prefix) continue;
      // A scoped key starts with the digest, encoded project and encoded environment.
      // Keep the authorization marker and empty floor when clearing its payloads.
      const kind = key.slice(prefix.length).split(':', 4)[3];
      if (kind !== 'invalidation' && kind !== 'empty') this.storage.removeItem(key);
    }
  }

  private clearNamespace(cacheKey: string): void {
    this.storage.removeItem(cacheKey);
    for (const key of this.storageKeys()) if (key.startsWith(this.versionPrefix(cacheKey))) this.storage.removeItem(key);
  }

  private async pruneRejectedEntries(cacheKey: string, rejectedPayload?: string, validate?: (payload: string) => Promise<boolean>): Promise<void> {
    for (const version of this.versionKeys(cacheKey)) {
      try {
        const entry = this.loadKey(version.key, version.fingerprint, version.revision);
        if (entry && (entry.payload === rejectedPayload || (validate && !(await validate(entry.payload))))) {
          this.removeRejectedEntry(version.key, true);
        }
      }
      catch (error) {
        if (!(error instanceof SnapshotCacheRejectedError)) throw error;
        this.removeRejectedEntry(version.key, true);
      }
    }
    try {
      const entry = this.loadKey(cacheKey);
      if (entry && (entry.payload === rejectedPayload || (validate && !(await validate(entry.payload))))) {
        this.removeRejectedEntry(cacheKey, false);
      }
    }
    catch (error) {
      if (!(error instanceof SnapshotCacheRejectedError)) throw error;
      this.removeRejectedEntry(cacheKey, false);
    }
  }

  private removeRejectedEntry(key: string, versioned: boolean): void {
    this.storage.removeItem(key);
    if (!versioned) return;
    const prefix = `${key}:age:`;
    for (const storedKey of this.storageKeys()) if (storedKey.startsWith(prefix)) this.storage.removeItem(storedKey);
  }

  private cacheKey(invalidation: SnapshotCacheInvalidation | undefined): string {
    return invalidation ? `${this.key}:epoch:${invalidation.epoch}` : this.key;
  }

  private versionPrefix(cacheKey: string): string { return `${cacheKey}:revision:`; }

  private versionKeys(cacheKey: string): Array<{ key: string; revision: number; fingerprint: string }> {
    const prefix = this.versionPrefix(cacheKey);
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

  private selectionCurrent(cacheKey: string, selected: { key: string; revision: number; fingerprint: string }): boolean {
    const versions = this.versionKeys(cacheKey);
    if (!versions.length) return false;
    const revision = maxRevision(versions);
    const newest = versions.filter((entry) => entry.revision === revision);
    return newest.length === 1 && newest[0]!.key === selected.key && newest[0]!.fingerprint === selected.fingerprint;
  }

  private storageKeys(): string[] {
    return Array.from({ length: this.storage.length }, (_, index) => this.storage.key(index)).filter((key): key is string => key !== null);
  }
}

function maxRevision(versions: Array<{ revision: number }>): number {
  let highest = 0;
  for (const entry of versions) {
    if (entry.revision > highest) highest = entry.revision;
  }
  return highest;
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
