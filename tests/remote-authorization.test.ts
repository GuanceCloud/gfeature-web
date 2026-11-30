import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '../src/config.js';
import { RemoteRuntime } from '../src/remote-runtime.js';
import { consumeSse } from '../src/sse.js';
import { Telemetry } from '../src/telemetry.js';
import { Mode } from '../src/types.js';

function latch() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

for (const source of ['bulk', 'health', 'sse'] as const) {
  test(`remote ${source} denial revokes all contexts until a fresh bulk response`, { timeout: 5000 }, async () => {
    const entered = latch(), release = latch(), revoked = latch();
    let delay = false, deny = false;
    const errors: string[] = [];
    const config = resolveConfig({
      project: 'shop', environment: 'test', endpoint: 'https://flags.invalid',
      mode: Mode.RemoteOfrep, disableSse: true, disableRemoteHealthCheck: true,
      refreshIntervalMs: 3_600_000, telemetry: { disabled: true },
      transport: { async fetch(url, init) {
        const path = new URL(url).pathname;
        const bulk = path.endsWith('/flags');
        const key = bulk ? JSON.parse(String(init.body)).context.targetingKey : '';
        if (delay && key === 'slow') { entered.open(); await release.wait; }
        if (deny && ((source === 'bulk' && key === 'fast') ||
            (source === 'sse' && path.endsWith('/events')) || (source === 'health' && path.endsWith('/healthz')))) {
          return new Response('invalid JSON', { status: source === 'health' ? 401 : 403 });
        }
        return Response.json({ metadata: { revision: 3, etag: 'three' },
          flags: [{ key: 'offer', value: key, variant: key, reason: 'STATIC' }] });
      } },
    });
    const runtime = new RemoteRuntime(config, new Telemetry(config), {
      error(message, key) { errors.push(key ?? message); revoked.open(); }, changed() {}, ready() {}, stale() {}, syncContext() {},
    });
    const slow = { targetingKey: 'slow' }, fast = { targetingKey: 'fast' };
    const read = (context: typeof fast) => runtime.evaluate('offer', 'fallback', context);
    try {
      await runtime.initialize(slow);
      await runtime.initialize(fast);
      assert.equal(read(slow).value, 'slow');
      assert.equal(read(fast).value, 'fast');
      delay = true;
      deny = true;
      const pending = runtime.refresh();
      await entered.wait;
      if (source === 'health') await assert.rejects(runtime.checkHealth(), /401/);
      if (source === 'sse') await assert.rejects(consumeSse(runtime, new AbortController().signal), /403/);
      await revoked.wait;
      assert.equal(runtime.currentRevision(), 0);
      assert.equal(runtime.currentEtag(), '');
      assert.equal(read(slow).value, 'fallback');
      assert.equal(read(fast).value, 'fallback');
      assert.equal(new Set(errors).size, 2);
      release.open();
      await assert.rejects(pending);
      assert.equal(read(slow).value, 'fallback');
      delay = false;
      deny = false;
      const oldConnection = runtime.authorizationGeneration();
      await runtime.refresh();
      await runtime.invalidateSseAuthorization(403, oldConnection);
      assert.equal(read(slow).value, 'slow');
      assert.equal(read(fast).value, 'fast');
    } finally {
      release.open();
      await runtime.shutdown();
    }
  });
}
