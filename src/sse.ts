import { utf8Length } from './encoding.js';
import type { ProviderRuntime } from './runtime-contract.js';
import { parseJsonObject } from './strict-json.js';

export async function consumeSse(runtime: ProviderRuntime, signal: AbortSignal): Promise<void> {
  const headers: Record<string, string> = { accept: 'text/event-stream' };
  if (runtime.currentRevision()) headers['last-event-id'] = String(runtime.currentRevision());
  const stream = await runtime.transport.stream(
    runtime.config.clientToken ? `${runtime.config.endpoint}/events` : `${runtime.config.endpoint}/api/v1/runtime/projects/${encodeURIComponent(runtime.config.project)}/environments/${encodeURIComponent(runtime.config.environment)}/events`,
    headers,
    signal,
  );
  const response = stream.response;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let cancelReader: (() => Promise<void>) | undefined;
  let abortReader: (() => void) | undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const encoder = new TextEncoder();
  const lineBuffer = new Uint8Array(runtime.config.maxSseEventBytes);
  let lineLength = 0;
  let eventType = '';
  let dataBuffer: Uint8Array | undefined;
  let dataLength = 0;
  let hasData = false;
  let dataBytes = 0;
  try {
    if (!response.ok || !response.body) throw new Error(`SSE endpoint returned HTTP ${response.status}`);
    if (!(response.headers.get('content-type') ?? '').toLowerCase().startsWith('text/event-stream')) throw new Error('SSE endpoint returned an invalid content type');
    runtime.setSseConnected(true);
    reader = response.body.getReader();
    let canceling: Promise<void> | undefined;
    cancelReader = () => canceling ??= reader!.cancel(signal.reason).catch(() => undefined);
    abortReader = () => { void cancelReader!(); };
    if (signal.aborted) abortReader();
    else signal.addEventListener('abort', abortReader, { once: true });
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) throw new Error('SSE stream closed');
      let start = 0;
      while (start < value.length) {
        const newline = value.indexOf(0x0a, start);
        const end = newline < 0 ? value.length : newline;
        const fragment = value.subarray(start, end);
        if (lineLength + fragment.length > lineBuffer.length) throw new Error('SSE line exceeds configured limit');
        lineBuffer.set(fragment, lineLength);
        lineLength += fragment.length;
        if (newline < 0) break;
        const decodedLength = lineLength > 0 && lineBuffer[lineLength - 1] === 0x0d ? lineLength - 1 : lineLength;
        const line = decoder.decode(lineBuffer.subarray(0, decodedLength));
        lineLength = 0;
        start = newline + 1;
        if (!line) {
          const data = hasData ? decoder.decode(dataBuffer!.subarray(0, dataLength)) : '';
          await dispatch(runtime, eventType, data);
          eventType = '';
          dataBuffer = undefined;
          dataLength = 0;
          hasData = false;
          dataBytes = 0;
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let content = colon < 0 ? '' : line.slice(colon + 1);
        if (content.startsWith(' ')) content = content.slice(1);
        if (field === 'event') eventType = content;
        if (field === 'data') {
          dataBytes += utf8Length(content) + 1;
          if (dataBytes > runtime.config.maxSseEventBytes) throw new Error('SSE event exceeds configured limit');
          dataBuffer ??= new Uint8Array(runtime.config.maxSseEventBytes);
          if (hasData) dataBuffer[dataLength++] = 0x0a;
          const encoded = encoder.encodeInto(content, dataBuffer.subarray(dataLength));
          if (encoded.read !== content.length) throw new Error('SSE event exceeds configured limit');
          dataLength += encoded.written;
          hasData = true;
        }
      }
    }
  } finally {
    runtime.setSseConnected(false);
    if (abortReader) signal.removeEventListener('abort', abortReader);
    if (reader) {
      const canceled = cancelReader?.() ?? reader.cancel().catch(() => undefined);
      await waitForCleanup(canceled, signal, runtime.config.timeoutMs);
      reader.releaseLock();
    } else {
      const canceled = response.body?.cancel().catch(() => undefined);
      await waitForCleanup(canceled, signal, runtime.config.timeoutMs);
    }
    stream.release();
  }
}

async function waitForCleanup(cleanup: Promise<void> | undefined, signal: AbortSignal, timeoutMs: number): Promise<void> {
  if (!cleanup || signal.aborted) return;
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1_000;
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, limit);
    signal.addEventListener('abort', finish, { once: true });
    cleanup.then(finish, finish);
  });
}

async function dispatch(runtime: ProviderRuntime, eventType: string, data: string): Promise<void> {
  if (!data) return;
  runtime.recordSseEvent(eventType);
  if (eventType !== 'snapshot') return;
  let revision: number;
  let etag: string;
  try {
    const fields = parseJsonObject(data);
    if (!Number.isSafeInteger(fields.revision) || Number(fields.revision) < 1) throw new Error('revision must be a positive integer');
    if (fields.etag !== undefined && typeof fields.etag !== 'string') throw new Error('etag must be a string');
    revision = Number(fields.revision);
    etag = typeof fields.etag === 'string' ? fields.etag : '';
  } catch { runtime.logger.warn('gfeature ignored malformed SSE event'); return; }
  const currentRevision = runtime.currentRevision();
  if (revision < currentRevision || (revision === currentRevision && (!etag || etag === runtime.currentEtag()))) return;
  await runtime.refresh();
}
