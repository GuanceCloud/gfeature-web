import { scalarMetadata } from './context.js';
import type { ResolvedConfig } from './config.js';
import { isObject, validateJsonValue } from './schema.js';
import type { JsonObject, JsonValue, Resolution } from './types.js';
import { Telemetry } from './telemetry.js';
import { parseObject, Transport } from './transport.js';

export interface RemoteFlag {
  key: string;
  value?: JsonValue;
  variant?: string;
  reason: string;
  errorCode?: string;
  errorMessage?: string;
  metadata: Record<string, boolean | number | string>;
}

export interface BulkEvaluation {
  etag: string;
  revision: number;
  flags: Map<string, RemoteFlag>;
}

export class AuthorizationError extends Error {
  constructor(readonly status: number) { super(`authorization denied (HTTP ${status})`); }
}

function checkAuthorization(status: number): void {
  if (status === 401 || status === 403) throw new AuthorizationError(status);
}

export class OfrepClient {
  constructor(private readonly config: ResolvedConfig, private readonly transport: Transport, private readonly telemetry: Telemetry) {}

  async checkHealth(): Promise<void> {
    await this.telemetry.operation('gfeature.center.health_check', async () => {
      const response = await this.transport.request('GET', `${this.config.endpoint}/healthz`);
      checkAuthorization(response.status);
      if (response.status < 200 || response.status >= 300) throw new Error(`health endpoint returned HTTP ${response.status}`);
    });
  }

  async evaluateAll(context: JsonObject): Promise<BulkEvaluation> {
    if (typeof context.targetingKey !== 'string' || !context.targetingKey) {
      throw new Error('remote OFREP mode requires a non-empty targetingKey in OpenFeature context');
    }
    const response = await this.transport.request('POST', `${this.config.endpoint}/ofrep/v1/evaluate/flags`, { context });
    checkAuthorization(response.status);
    if (response.status === 304) throw new Error('bulk evaluation returned unexpected HTTP 304');
    const result = parseObject(response);
    const errorCode = remoteErrorCode(result);
    if (response.status < 200 || response.status >= 300 || errorCode) {
      throw new Error(String(result.errorDetails ?? errorCode ?? `bulk evaluation returned HTTP ${response.status}`));
    }
    if (!Array.isArray(result.flags)) throw new Error('bulk evaluation response has no flags array');
    const flags = new Map<string, RemoteFlag>();
    for (const entry of result.flags) {
      const flag = parseFlag(entry);
      if (flags.has(flag.key)) throw new Error(`bulk evaluation returned duplicate flag ${JSON.stringify(flag.key)}`);
      flags.set(flag.key, flag);
    }
    const metadata = isObject(result.metadata) ? result.metadata : {};
    const revision = metadata.revision;
    if (!Number.isSafeInteger(revision) || Number(revision) < 1) throw new Error('bulk evaluation returned an invalid revision');
    const responseEtag = response.headers.get('etag') ?? (typeof metadata.etag === 'string' ? metadata.etag : '');
    return { etag: responseEtag, revision: Number(revision), flags };
  }
}

export function remoteResolution<T extends JsonValue>(flag: RemoteFlag | undefined, defaultValue: T): Resolution<T> {
  if (!flag) return { value: defaultValue, reason: 'ERROR', errorCode: 'FLAG_NOT_FOUND', errorMessage: 'flag was not found', metadata: {} };
  if (flag.errorCode) {
    return {
      value: defaultValue,
      reason: 'ERROR',
      errorCode: flag.errorCode,
      errorMessage: flag.errorMessage ?? 'remote evaluation failed',
      metadata: { ...flag.metadata },
    };
  }
  if (flag.value === undefined && (flag.variant !== undefined || !['', 'DEFAULT', 'UNKNOWN'].includes(flag.reason))) {
    const version = flag.metadata['gfeature.flag_version'];
    return { value: defaultValue, reason: 'ERROR', errorCode: 'PARSE_ERROR', errorMessage: 'remote evaluation selected a result without a value',
      metadata: typeof version === 'string' ? { 'gfeature.flag_version': version } : {} };
  }
  return {
    value: flag.value === undefined ? defaultValue : JSON.parse(JSON.stringify(flag.value)) as T,
    reason: flag.reason,
    metadata: { ...flag.metadata, 'gfeature.source': 'ofrep' },
    ...(flag.variant ? { variant: flag.variant } : {}),
  };
}

function parseFlag(value: unknown): RemoteFlag {
  if (!isObject(value) || typeof value.key !== 'string' || !value.key) throw new Error('bulk evaluation returned an invalid flag key');
  const errorCode = remoteErrorCode(value);
  if (!errorCode && value.value !== undefined) validateJsonValue(value.value, 'remote value');
  return {
    key: value.key,
    reason: typeof value.reason === 'string' ? value.reason : 'UNKNOWN',
    metadata: scalarMetadata(value.metadata),
    ...(value.value !== undefined ? { value: value.value as JsonValue } : {}),
    ...(typeof value.variant === 'string' ? { variant: value.variant } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(typeof value.errorDetails === 'string' ? { errorMessage: value.errorDetails } : {}),
  };
}

function remoteErrorCode(value: Record<string, unknown>): string | undefined {
  if (value.errorCode === undefined) return undefined;
  if (typeof value.errorCode !== 'string' || !value.errorCode) throw new Error('bulk evaluation returned an invalid errorCode');
  return value.errorCode;
}
