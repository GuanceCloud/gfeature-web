import { evaluate } from './evaluator.js';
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

  toJson(): string { return JSON.stringify(this.document); }
  cloneData(): JsonObject { return clone(this.normalized); }
}
