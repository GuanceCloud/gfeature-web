import assert from 'node:assert/strict';
import test from 'node:test';
import { Mode, resolveConfig } from '../src/index.js';
import { parseObject, Transport } from '../src/transport.js';

test('web config rejects embedded endpoint credentials and missing sources', () => {
  assert.throws(() => resolveConfig({ project: 'demo', environment: 'web' }), /requires endpoint, initial snapshot, or cache/);
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', mode: Mode.RemoteOfrep, endpoint: 'https://user:secret@example.test',
  }), /without credentials/);
});

test('remote mode rejects context-sensitive persistent cache', () => {
  const cache = { async load() { return undefined; }, async save() {} };
  assert.throws(() => resolveConfig({
    project: 'demo', environment: 'web', mode: Mode.RemoteOfrep, endpoint: 'https://example.test', cache,
  }), /does not use snapshots or persistent cache/);
});

test('signing keys and required signatures are rejected at configuration', () => {
  const config = { project: 'demo', environment: 'test', endpoint: 'https://example.invalid' };
  assert.throws(() => resolveConfig({ ...config, trustedSigningKeys: { primary: new Uint8Array(32) } }), /signing is disabled/);
  assert.throws(() => resolveConfig({ ...config, requireSignedSnapshots: true }), /signing is disabled/);
});

test('transport disables redirects for requests and streams', async () => {
  const redirects: unknown[] = [];
  const config = resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://example.test',
    transport: { fetch: async (_input, init) => { redirects.push(init.redirect); return new Response('{}'); } },
  });
  const transport = new Transport(config);
  await transport.request('GET', config.endpoint);
  const stream = await transport.stream(config.endpoint, {}, new AbortController().signal);
  stream.release();
  assert.deepEqual(redirects, ['error', 'error']);
});

test('token source cannot outlive request timeout or stream cancellation', async () => {
  const config = resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://example.test', timeoutMs: 20,
    tokenSource: () => new Promise<string>(() => undefined),
  });
  const transport = new Transport(config);
  await assert.rejects(transport.request('GET', config.endpoint), /timed out/);
  const controller = new AbortController();
  const stream = transport.stream(config.endpoint, {}, controller.signal);
  controller.abort(new Error('stream stopped'));
  await assert.rejects(stream, /stream stopped/);
});

test('SSE handshake cannot outlive request timeout', async () => {
  const config = resolveConfig({
    project: 'demo', environment: 'web', endpoint: 'https://example.test', timeoutMs: 20,
    transport: { fetch: () => new Promise<Response>(() => undefined) },
  });
  const transport = new Transport(config);
  await assert.rejects(transport.request('GET', config.endpoint), /timed out/);
  await assert.rejects(transport.stream(config.endpoint, {}, new AbortController().signal), /timed out/);
});

test('config rejects non-finite delivery limits', () => {
  for (const override of [
    { retryMaxMs: Number.NaN },
    { jitterRatio: Number.NaN },
    { maxPayloadBytes: Number.NaN },
    { maxSseEventBytes: Number.POSITIVE_INFINITY },
  ]) {
    assert.throws(() => resolveConfig({
      project: 'demo', environment: 'web', endpoint: 'https://example.test', ...override,
    }));
  }
});

test('transport response parsing rejects ambiguous JSON', () => {
  const response = (body: string) => ({ status: 200, headers: new Headers(), body: new TextEncoder().encode(body) });
  assert.throws(() => parseObject(response('{"key":"first","key":"last"}')), /duplicate JSON object key/);
  assert.throws(() => parseObject(response('[]')), /must be an object/);
  assert.throws(() => parseObject(response(`{"value":${'['.repeat(129)}0${']'.repeat(129)}}`)), /nesting exceeds depth 128/);
});
