import { context, propagation } from '@opentelemetry/api';
import type { ResolvedConfig } from './config.js';
import { utf8Length } from './encoding.js';
import { parseJsonObject } from './strict-json.js';

export interface HttpTransport {
  fetch(input: string, init: RequestInit): Promise<Response>;
}

export interface HttpResponseData {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

export interface HttpStreamData {
  response: Response;
  release(): void;
}

export class FetchHttpTransport implements HttpTransport {
  fetch(input: string, init: RequestInit): Promise<Response> { return globalThis.fetch(input, init); }
}

export class Transport {
  private readonly http: HttpTransport;

  constructor(private readonly config: ResolvedConfig) {
    this.http = config.transport ?? new FetchHttpTransport();
  }

  async request(method: string, url: string, body?: unknown, extraHeaders: Record<string, string> = {},
    snapshotResponse = false): Promise<HttpResponseData> {
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      if (utf8Length(payload) > this.config.maxPayloadBytes) throw new Error(`request exceeds ${this.config.maxPayloadBytes} bytes`);
    }
    const deadline = deadlineSignal(undefined, this.config.timeoutMs);
    try {
      const headers = await this.headers(extraHeaders, deadline.signal);
      if (payload !== undefined) headers['content-type'] = 'application/json';
      const response = await abortable(() => this.http.fetch(this.requestUrl(url), {
        method, headers, ...(payload !== undefined ? { body: payload } : {}), signal: deadline.signal, redirect: 'error',
      }), deadline.signal);
      let responseBody: Uint8Array = new Uint8Array();
      if (response.status === 401 || response.status === 403 || (snapshotResponse && response.status !== 200 && response.status !== 404)) {
        void response.body?.cancel().catch(() => undefined);
      } else {
        const limit = snapshotResponse && response.status === 404 ? 4096 : this.config.maxPayloadBytes;
        try {
          responseBody = await abortable(() => boundedRead(response.body, limit, deadline.signal), deadline.signal);
        } catch (error) {
          // A malformed or unreadable 404 is still an authoritative negative response.
          if (!snapshotResponse || response.status !== 404) throw error;
        }
      }
      return { status: response.status, headers: response.headers, body: responseBody };
    } finally {
      deadline.cleanup();
    }
  }

  async stream(url: string, extraHeaders: Record<string, string>, signal: AbortSignal): Promise<HttpStreamData> {
    const deadline = deadlineSignal(signal, this.config.timeoutMs);
    try {
      const headers = await this.headers(extraHeaders, deadline.signal);
      const response = await abortable(
        () => this.http.fetch(this.requestUrl(url), { method: 'GET', headers, signal: deadline.signal, redirect: 'error' }),
        deadline.signal,
      );
      deadline.clearTimer();
      return { response, release: deadline.cleanup };
    } catch (error) {
      deadline.cleanup();
      throw error;
    }
  }

  private requestUrl(url: string): string {
    if (!this.config.clientToken) return url;
    const target = new URL(url);
    if (this.config.project) target.searchParams.set('project', this.config.project);
    target.searchParams.set('environment', this.config.environment);
    target.searchParams.set('to_headless', 'true');
    return target.toString();
  }

  private async headers(extra: Record<string, string>, signal: AbortSignal): Promise<Record<string, string>> {
    const headers: Record<string, string> = { accept: 'application/json', ...extra };
    if (this.config.clientToken && this.config.applicationId) headers['x-application-id'] = this.config.applicationId;
    const token = this.config.tokenSource ? await abortable(this.config.tokenSource, signal) : this.config.clientToken;
    if (token) {
      if (/[\r\n]/.test(token)) throw new Error('authorization token contains a newline');
      headers['x-token'] = token;
    }
    if (!this.config.telemetry.disabled) {
      propagation.inject(context.active(), headers);
    }
    return headers;
  }
}

function deadlineSignal(parent: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  clearTimer(): void;
  cleanup(): void;
} {
  const controller = new AbortController();
  const abort = (): void => controller.abort(parent?.reason ?? new Error('request aborted'));
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('request timed out')), timeoutMs);
  return {
    signal: controller.signal,
    clearTimer(): void { clearTimeout(timer); },
    cleanup(): void { clearTimeout(timer); parent?.removeEventListener('abort', abort); },
  };
}

function abortable<T>(operation: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = (): void => reject(signal.reason ?? new Error('request aborted'));
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve().then(operation).then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

export function parseObject(response: HttpResponseData): Record<string, unknown> {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(response.body);
    return parseJsonObject(text);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : '';
    throw new Error(`response is not valid JSON${detail}`, { cause: error });
  }
}

async function boundedRead(stream: ReadableStream<Uint8Array> | null, limit: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (!stream) return new Uint8Array();
  const reader = stream.getReader();
  const onAbort = (): void => { void reader.cancel(signal?.reason).catch(() => undefined); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new Error('request aborted');
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { await reader.cancel(); throw new Error(`response exceeds ${limit} bytes`); }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
  return result;
}
