import { BrowserStorageCache, type SnapshotCache } from './cache.js';
import {
  resolveGuanceRumConfig,
  type GuanceRumConfig,
  type ResolvedGuanceRumConfig,
} from './guance-rum.js';
import type { SnapshotRevisionGuard } from './revision-guard.js';
import { validateJsonValue } from './schema.js';
import type { HttpTransport } from './transport.js';
import {
  Mode,
  type GFeatureLogger,
  type JsonObject,
  type TelemetryConfig,
  type TrackingEvent,
  type TrustedKey,
} from './types.js';
import { copyTrustedKeys } from './trusted-keys.js';

export interface GFeatureWebConfig {
  /** Optional business name with DataWay. Direct connections use the snapshot project. */
  project?: string;
  environment: string;
  endpoint?: string;
  /** Browser RUM application ID, sent as public request metadata in DataWay mode. */
  applicationId?: string;
  clientToken?: string;
  tokenSource?: () => string | Promise<string>;
  mode?: Mode;
  transport?: HttpTransport;
  refreshIntervalMs?: number;
  timeoutMs?: number;
  maxStaleMs?: number;
  maxPayloadBytes?: number;
  maxSseEventBytes?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
  jitterRatio?: number;
  cache?: SnapshotCache;
  initialSnapshot?: JsonObject;
  disableSse?: boolean;
  disableRemoteHealthCheck?: boolean;
  /** @deprecated Leave empty. SDK 1.x rejects signing keys. */
  trustedSigningKeys?: Record<string, TrustedKey>;
  /** @deprecated Leave false. SDK 1.x accepts checksum-only delivery. */
  requireSignedSnapshots?: boolean;
  snapshotRevisionGuard?: SnapshotRevisionGuard;
  guanceRum?: GuanceRumConfig;
  trackingHandler?: (event: TrackingEvent) => void | Promise<void>;
  telemetry?: TelemetryConfig;
  logger?: GFeatureLogger;
}

export interface ResolvedConfig extends Required<Pick<GFeatureWebConfig,
  'project' | 'environment' | 'endpoint' | 'mode' | 'refreshIntervalMs' |
  'timeoutMs' | 'maxStaleMs' | 'maxPayloadBytes' | 'maxSseEventBytes' |
  'retryInitialMs' | 'retryMaxMs' | 'jitterRatio' | 'disableSse' |
  'disableRemoteHealthCheck' | 'requireSignedSnapshots'>> {
  tokenSource?: () => string | Promise<string>;
  applicationId?: string;
  clientToken?: string;
  transport?: HttpTransport;
  cache?: SnapshotCache;
  initialSnapshot?: JsonObject;
  trustedSigningKeys: Record<string, TrustedKey>;
  snapshotRevisionGuard?: SnapshotRevisionGuard;
  guanceRum?: ResolvedGuanceRumConfig;
  trackingHandler?: (event: TrackingEvent) => void | Promise<void>;
  telemetry: TelemetryConfig;
  logger: GFeatureLogger;
}

const consoleLogger: GFeatureLogger = console;

export function resolveConfig(input: GFeatureWebConfig): ResolvedConfig {
  if (input.requireSignedSnapshots || Object.keys(input.trustedSigningKeys ?? {}).length) {
    throw new Error('snapshot signing is disabled');
  }
  if (input.initialSnapshot) validateJsonValue(input.initialSnapshot, 'initial snapshot');
  const config: ResolvedConfig = {
    ...(input.applicationId ? { applicationId: input.applicationId } : {}),
    ...(input.clientToken ? { clientToken: input.clientToken } : {}),
    project: input.project ?? '',
    environment: input.environment,
    endpoint: (input.endpoint ?? '').replace(/\/+$/, ''),
    mode: input.mode ?? Mode.LocalSnapshot,
    refreshIntervalMs: input.refreshIntervalMs ?? 30_000,
    timeoutMs: input.timeoutMs ?? 5_000,
    maxStaleMs: input.maxStaleMs ?? 6 * 60 * 60 * 1_000,
    maxPayloadBytes: input.maxPayloadBytes ?? 8 << 20,
    maxSseEventBytes: input.maxSseEventBytes ?? 1 << 20,
    retryInitialMs: input.retryInitialMs ?? 500,
    retryMaxMs: input.retryMaxMs ?? 30_000,
    jitterRatio: input.jitterRatio ?? 0.2,
    disableSse: input.disableSse ?? false,
    disableRemoteHealthCheck: input.disableRemoteHealthCheck ?? false,
    requireSignedSnapshots: input.requireSignedSnapshots ?? false,
    trustedSigningKeys: copyTrustedKeys(input.trustedSigningKeys ?? {}),
    telemetry: input.telemetry ?? {},
    logger: input.logger ?? consoleLogger,
    ...(input.tokenSource ? { tokenSource: input.tokenSource } : {}),
    ...(input.transport ? { transport: input.transport } : {}),
    ...(input.cache ? { cache: input.cache } : {}),
    ...(input.initialSnapshot ? { initialSnapshot: JSON.parse(JSON.stringify(input.initialSnapshot)) as JsonObject } : {}),
    ...(input.trackingHandler ? { trackingHandler: input.trackingHandler } : {}),
    ...(input.snapshotRevisionGuard ? { snapshotRevisionGuard: input.snapshotRevisionGuard } : {}),
    ...(input.guanceRum ? { guanceRum: resolveGuanceRumConfig(input.guanceRum) } : {}),
  };
  if (input.clientToken) {
    if (!input.applicationId || !config.endpoint) throw new Error('DataWay requires endpoint and applicationId for browser requests');
    if (input.tokenSource) throw new Error('clientToken cannot be combined with other credentials');
    if (/[\r\n]/.test(input.clientToken)) throw new Error('clientToken contains a newline');
  }
  if (input.applicationId && /[\r\n]/.test(input.applicationId)) throw new Error('applicationId contains a newline');
  validateConfig(config);
  return config;
}

export function resolveProviderConfig(input: GFeatureWebConfig): ResolvedConfig {
  const config = resolveConfig(input);
  if (config.endpoint && config.cache instanceof BrowserStorageCache) {
    config.cache = config.cache.forCredentials(config.endpoint, config.clientToken ?? '', config.project, config.environment, config.applicationId);
  }
  if (config.clientToken) config.endpoint += '/v1/gfeature';
  return config;
}

function validateConfig(config: ResolvedConfig): void {
  if (!config.environment) throw new Error('environment is required');
  if (!config.clientToken && !config.project) throw new Error('project is required for direct access');
  if (config.project === '.' || config.project === '..' || /[\r\n\0]/.test(config.project) ||
      config.environment === '.' || config.environment === '..' || /[\r\n\0]/.test(config.environment)) {
    throw new Error('project and environment must not be dot segments or contain control characters');
  }
  if (!Object.values(Mode).includes(config.mode)) throw new Error(`unsupported provider mode ${config.mode}`);
  for (const [name, value] of Object.entries({
    timeoutMs: config.timeoutMs,
    refreshIntervalMs: config.refreshIntervalMs,
    maxStaleMs: config.maxStaleMs,
    retryInitialMs: config.retryInitialMs,
    retryMaxMs: config.retryMaxMs,
  })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be positive`);
  }
  if (config.retryMaxMs < config.retryInitialMs) throw new Error('retry max must be at least retry initial');
  if (!Number.isFinite(config.jitterRatio) || config.jitterRatio < 0 || config.jitterRatio > 1) throw new Error('jitter ratio must be between 0 and 1');
  if (!Number.isSafeInteger(config.maxPayloadBytes) || config.maxPayloadBytes < 1024 || config.maxPayloadBytes > 1 << 30) throw new Error('max payload bytes must be between 1 KiB and 1 GiB');
  if (!Number.isSafeInteger(config.maxSseEventBytes) || config.maxSseEventBytes < 1024 || config.maxSseEventBytes > 16 << 20) throw new Error('max SSE event bytes must be between 1 KiB and 16 MiB');
  if (config.mode === Mode.RemoteOfrep && !config.endpoint) throw new Error('remote OFREP mode requires endpoint');
  if (config.mode === Mode.RemoteOfrep && config.snapshotRevisionGuard) throw new Error('snapshot revision guard is only supported in local snapshot mode');
  if (config.mode === Mode.RemoteOfrep && (config.initialSnapshot || config.cache)) throw new Error('remote OFREP mode does not use snapshots or persistent cache');
  if (config.mode === Mode.LocalSnapshot && !config.endpoint && !config.initialSnapshot && !config.cache) {
    throw new Error('local snapshot mode requires endpoint, initial snapshot, or cache');
  }
  if (config.endpoint) {
    const url = new URL(config.endpoint);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('endpoint must be an absolute HTTP URL without credentials, query, or fragment');
    }
  }
}
