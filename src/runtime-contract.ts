import type { ResolvedConfig } from './config.js';
import type { Telemetry } from './telemetry.js';
import type { Transport } from './transport.js';
import type { Diagnostics, GFeatureLogger, JsonObject, JsonValue, Resolution } from './types.js';

export interface RuntimeEvents {
  syncContext(): void;
  stale(message: string, contextKey?: string): void;
  ready(revision: number, contextKey?: string): void;
  changed(flags: string[], revision: number, contextKey?: string): void;
  error(message: string, contextKey?: string): void;
}

export interface ProviderRuntime {
  readonly config: ResolvedConfig;
  readonly transport: Transport;
  readonly telemetry: Telemetry;
  readonly logger: GFeatureLogger;
  initialize(context: JsonObject): Promise<boolean>;
  shutdown(): Promise<void>;
  refresh(emitEvents?: boolean): Promise<void>;
  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Resolution<T>;
  readyForEvaluation(): boolean;
  isClosed(): boolean;
  diagnostics(context?: JsonObject): Diagnostics;
  currentRevision(): number;
  currentEtag(): string;
  authorizationGeneration?(): number;
  invalidateSseAuthorization?(status: number, generation: number): Promise<void>;
  setSseConnected(connected: boolean): void;
  recordSseEvent(type: string): void;
  recordError(operation: string, error: unknown): void;
  clearError(operation: string): void;
}
