import type { ResolvedConfig } from './config.js';
import type { Telemetry } from './telemetry.js';
import type { Transport } from './transport.js';
import type { Diagnostics, GFeatureLogger, JsonObject, JsonValue, Resolution } from './types.js';

export interface RuntimeEvents {
  stale(message: string): void;
  ready(revision: number): void;
  changed(flags: string[], revision: number): void;
  error(message: string): void;
}

export interface ProviderRuntime {
  readonly config: ResolvedConfig;
  readonly transport: Transport;
  readonly telemetry: Telemetry;
  readonly logger: GFeatureLogger;
  initialize(context: JsonObject): Promise<boolean>;
  onContextChange(context: JsonObject): Promise<void>;
  shutdown(): Promise<void>;
  refresh(emitEvents?: boolean): Promise<void>;
  evaluate<T extends JsonValue>(flagKey: string, defaultValue: T, context: JsonObject): Resolution<T>;
  readyForEvaluation(): boolean;
  isClosed(): boolean;
  diagnostics(): Diagnostics;
  currentRevision(): number;
  currentEtag(): string;
  setSseConnected(connected: boolean): void;
  recordSseEvent(type: string): void;
  recordError(operation: string, error: unknown): void;
  clearError(operation: string): void;
}
