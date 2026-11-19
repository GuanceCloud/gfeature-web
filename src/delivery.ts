import { ProviderState } from './types.js';
import type { ProviderRuntime } from './runtime-contract.js';
import { consumeSse } from './sse.js';

export class DeliveryWorkers {
  private readonly controller = new AbortController();
  private tasks: Promise<void>[] = [];
  private readonly resume = (): void => {
    if (this.controller.signal.aborted || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    void this.runtime.refresh().catch(() => undefined);
  };

  constructor(private readonly runtime: ProviderRuntime) {}

  start(): void {
    this.tasks = [this.pollLoop()];
    if (!this.runtime.config.disableSse) this.tasks.push(this.sseLoop());
    if (typeof window !== 'undefined') window.addEventListener('online', this.resume);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.resume);
    for (const task of this.tasks) task.catch((error) => {
      if (!this.controller.signal.aborted) this.runtime.logger.warn('gfeature background worker stopped', error);
    });
  }

  async stop(): Promise<void> {
    this.controller.abort();
    if (typeof window !== 'undefined') window.removeEventListener('online', this.resume);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.resume);
    await Promise.allSettled(this.tasks);
    this.tasks = [];
  }

  private async pollLoop(): Promise<void> {
    let retry = this.runtime.config.retryInitialMs;
    let delay = this.runtime.diagnostics().state === ProviderState.Stale ? retry : this.runtime.config.refreshIntervalMs;
    while (await sleep(this.jitter(delay), this.controller.signal)) {
      try {
        await this.runtime.refresh();
        delay = this.runtime.config.refreshIntervalMs;
        retry = this.runtime.config.retryInitialMs;
      } catch {
        delay = retry;
        retry = Math.min(retry * 2, this.runtime.config.retryMaxMs);
      }
    }
  }

  private async sseLoop(): Promise<void> {
    let retry = this.runtime.config.retryInitialMs;
    while (!this.controller.signal.aborted) {
      const connectedAt = Date.now();
      try {
        await this.runtime.telemetry.operation('gfeature.sse.connect', () => consumeSse(this.runtime, this.controller.signal));
        retry = this.runtime.config.retryInitialMs;
      } catch (error) {
        if (!this.controller.signal.aborted) this.runtime.recordError('sse', error);
      }
      if (Date.now() - connectedAt >= this.runtime.config.retryMaxMs) retry = this.runtime.config.retryInitialMs;
      if (!(await sleep(this.jitter(retry), this.controller.signal))) return;
      retry = Math.min(retry * 2, this.runtime.config.retryMaxMs);
    }
  }

  private jitter(duration: number): number {
    const ratio = this.runtime.config.jitterRatio;
    return ratio === 0 ? duration : Math.max(0, duration * (1 + (Math.random() * 2 - 1) * ratio));
  }
}

function sleep(duration: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(true); }, duration);
    const abort = (): void => { clearTimeout(timer); resolve(false); };
    signal.addEventListener('abort', abort, { once: true });
  });
}
