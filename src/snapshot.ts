import { localFallbackVariants } from './evaluation-metadata.js';
import { evaluate, valuesEqual } from './evaluator.js';
import { verifyDeliveredIntegrity, verifyIntegrity } from './integrity.js';
import { clone, normalizeSnapshot, validateJsonValue } from './schema.js';
import { validateSnapshotShape } from './snapshot-shape.js';
import { parseJsonObject } from './strict-json.js';
import type { JsonObject, JsonValue, Resolution, SnapshotData, TrustedKey } from './types.js';
import { validateSnapshot } from './validation.js';

export class Snapshot {
  private readonly normalized: JsonObject;
  private readonly document: JsonObject;

  constructor(source: SnapshotData) {
    validateJsonValue(source, 'snapshot');
    this.document = clone(source) as JsonObject;
    validateSnapshotShape(this.document);
    this.normalized = normalizeSnapshot(clone(this.document));
    validateSnapshot(this.normalized);
  }

  static fromJson(payload: Uint8Array | string): Snapshot {
    const text = typeof payload === 'string' ? payload : new TextDecoder('utf-8', { fatal: true }).decode(payload);
    return new Snapshot(parseJsonObject(text));
  }

  get data(): JsonObject { return clone(this.normalized); }
  get project(): string { return String(this.normalized.project); }
  get environment(): string { return String(this.normalized.environment); }
  get revision(): number { return Number(this.normalized.revision); }
  get etag(): string { return typeof this.normalized.etag === 'string' ? this.normalized.etag : ''; }
  get generatedAt(): Date | undefined {
    return typeof this.normalized.generatedAt === 'string' ? new Date(this.normalized.generatedAt) : undefined;
  }

  verify(keys: Record<string, TrustedKey>, requireSignature: boolean): Promise<void> {
    return verifyIntegrity(this.document, keys, requireSignature);
  }

  /** @internal */
  verifyDeliveredIntegrity(keys: Record<string, TrustedKey>, requireSignature: boolean): Promise<void> {
    return verifyDeliveredIntegrity(this.document, keys, requireSignature);
  }

  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject = {}, now?: Date): Resolution<T> {
    return evaluate(this.normalized, flagKey, defaultValue, context, now);
  }

  /** @internal */
  annotateFallback<T extends JsonValue>(flagKey: string, result: Resolution<T>): void {
    const flags = this.normalized.flags as Record<string, JsonObject>;
    const flag = Object.hasOwn(flags, flagKey) ? flags[flagKey] : undefined;
    if (!flag || !result.errorCode) return;
    const version = (flag.metadata as JsonObject | undefined)?.['gfeature.flag_version'];
    if (typeof version === 'string') result.metadata['gfeature.flag_version'] = version;
    const matches = Object.entries(flag.variants as JsonObject).filter(([, value]) => valuesEqual(value, result.value));
    if (matches.length === 1) localFallbackVariants.set(result.metadata, matches[0]![0]);
  }

  toJson(): string { return JSON.stringify(this.document); }
  cloneData(): JsonObject { return clone(this.normalized); }
}
