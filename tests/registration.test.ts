import assert from 'node:assert/strict';
import test from 'node:test';
import { FirstSuccessfulStrategy, InMemoryProvider, MultiProvider, OpenFeature, type Provider } from '@openfeature/web-sdk';

test('import is inert and inline registration respects contexts and providers installed before GFeature', async () => {
  const original = {
    getProvider: OpenFeature.getProvider, setProvider: OpenFeature.setProvider, setProviderAndWait: OpenFeature.setProviderAndWait,
    setContext: OpenFeature.setContext, clearProviders: OpenFeature.clearProviders,
    setAwaitableProvider: OpenFeature['setAwaitableProvider'],
    buildAndCacheEventEmitterForClient: OpenFeature['buildAndCacheEventEmitterForClient'],
    runProviderContextChangeHandler: OpenFeature['runProviderContextChangeHandler'],
  };
  let closes = 0;
  class Backup extends InMemoryProvider {
    async onClose() { closes++; }
  }
  const backup = new Backup({});
  try {
    await OpenFeature.setProviderAndWait('external', backup);
    await OpenFeature.setContext('phone', { targetingKey: 'phone' });
    const { GFeatureWebProvider, Mode } = await import('../src/index.js');
    for (const [name, fn] of Object.entries(original)) assert.equal(Reflect.get(OpenFeature, name), fn, name);
    const options = {
      project: 'shop', environment: 'test', endpoint: 'https://flags.test', mode: Mode.RemoteOfrep,
      disableSse: true, disableRemoteHealthCheck: true,
      transport: { async fetch(_url: string, init: RequestInit) {
        const value = JSON.parse(String(init.body)).context.targetingKey;
        return Response.json({ metadata: { revision: 1 }, flags: [{ key: 'city', value, variant: value, reason: 'STATIC' }] });
      } },
    };
    await OpenFeature.setProviderAndWait(new GFeatureWebProvider(options), { targetingKey: 'desk' });
    assert.equal(OpenFeature.getClient().getStringValue('city', '?'), 'desk');
    assert.equal(OpenFeature.getClient('phone').getStringValue('city', '?'), 'phone');
    assert.equal(OpenFeature.getProvider('external'), backup);
    await OpenFeature.setProviderAndWait('shared', new MultiProvider([
      { provider: new GFeatureWebProvider(options) }, { provider: backup },
    ], new FirstSuccessfulStrategy()));
    await OpenFeature.setProviderAndWait('external', new InMemoryProvider({}));
    assert.equal(closes, 0);
    await OpenFeature.setProviderAndWait('reused', backup);
    await OpenFeature.setProviderAndWait('shared', new InMemoryProvider({}));
    assert.equal(closes, 0);
    assert.equal(backup.onClose, Backup.prototype.onClose);
  } finally { await OpenFeature.clearProviders(); }
  assert.equal(closes, 1);
});

for (const kind of ['readonly', 'native composite', 'nested composite', 'duplicate leaf'] as const) {
  for (const nativeFirst of [true, false]) {
    test(`shared backup survives replacement (${kind}, native first=${nativeFirst})`, async () => {
      const { GFeatureWebProvider, Mode } = await import('../src/index.js');
      let closes = 0;
      class Backup extends InMemoryProvider {
        async onClose() { closes++; }
        override resolveStringEvaluation() {
          if (closes) throw new Error('closed backup');
          return { value: 'backup', variant: 'on', reason: 'STATIC' };
        }
      }
      const backup = new Backup({});
      const close = backup.onClose;
      if (kind === 'readonly') Object.defineProperty(backup, 'onClose', { value: close, writable: false });
      const group = (...members: Provider[]) =>
        new MultiProvider(members.map(provider => ({ provider })), new FirstSuccessfulStrategy());
      const external = kind === 'native composite' ? group(backup) : kind === 'nested composite' ? group(group(backup)) : backup;
      const context = { targetingKey: 'shopper' };
      const primary = new GFeatureWebProvider({
        project: 'shop', environment: 'test', mode: Mode.RemoteOfrep, endpoint: 'https://flags.test',
        disableSse: true, disableRemoteHealthCheck: true,
        transport: { fetch: async () => Response.json({ metadata: { revision: 1 }, flags: [] }) },
      });
      const root = kind === 'duplicate leaf' ? group(group(primary, backup), backup) : group(primary, backup);
      const registerNative = () => OpenFeature.setProviderAndWait('external', external, context);
      try {
        if (nativeFirst) await registerNative();
        await OpenFeature.setProviderAndWait('shop', root, context);
        if (!nativeFirst) await registerNative();
        assert.equal(OpenFeature.getProvider('external'), external);
        const shop = OpenFeature.getClient('shop');
        assert.equal(shop.getStringValue('checkout', '?'), 'backup');
        await OpenFeature.setProviderAndWait('external', new InMemoryProvider({}));
        assert.equal(shop.getStringValue('checkout', '?'), 'backup');
        assert.equal(closes, 0);
        assert.equal(backup.onClose, close);
      } finally { await OpenFeature.clearProviders(); }
      assert.equal(closes, 1);
    });
  }
}

test('replacing GFeature first preserves transitively shared native providers', async () => {
  const { GFeatureWebProvider, Mode } = await import('../src/index.js');
  class Backup extends InMemoryProvider {
    closes = 0;
    async onClose() { this.closes++; }
  }
  const left = new Backup({}), right = new Backup({});
  const middle = new MultiProvider([{ provider: left }, { provider: right }]);
  const primary = new GFeatureWebProvider({
    project: 'shop', environment: 'test', mode: Mode.RemoteOfrep, endpoint: 'https://flags.test',
    disableSse: true, disableRemoteHealthCheck: true,
    transport: { fetch: async () => Response.json({ metadata: { revision: 1 }, flags: [] }) },
  });
  try {
    await OpenFeature.setProviderAndWait(left);
    await OpenFeature.setProviderAndWait('middle', middle);
    await OpenFeature.setProviderAndWait('shop', new MultiProvider([{ provider: primary }, { provider: right }]),
      { targetingKey: 'shopper' });
    await OpenFeature.setProviderAndWait('shop', new InMemoryProvider({}));
    assert.equal(right.closes, 0);
    await OpenFeature.setProviderAndWait('middle', new InMemoryProvider({}));
    assert.equal(right.closes, 1);
    assert.equal(left.closes, 0);
    assert.equal(OpenFeature.getProvider(), left);
  } finally { await OpenFeature.clearProviders(); }
  assert.equal(left.closes, 1);
  assert.equal(right.closes, 1);
});

test('RUM observes existing clients only until the last bridge closes', async () => {
  const { GFeatureWebProvider } = await import('../src/index.js');
  const client = OpenFeature.getClient();
  const track = client.track;
  const create = () => new GFeatureWebProvider({
    endpoint: 'https://flags.test', project: 'shop', environment: 'test',
    guanceRum: { client: { setGlobalContextProperty() {}, addAction() {} } },
  });
  const first = create(), second = create();
  try {
    await first.onClose();
    await first.onClose();
    assert.notEqual(client.track, track);
  } finally { await second.onClose(); }
  assert.equal(client.track, track);
});

test('an invalid initial snapshot leaves no RUM tracking observer behind', async () => {
  const { GFeatureWebProvider } = await import('../src/index.js');
  const client = OpenFeature.getClient();
  const track = client.track;
  assert.throws(() => new GFeatureWebProvider({
    project: 'shop', environment: 'test', initialSnapshot: { schemaVersion: 0 },
    guanceRum: { client: { setGlobalContextProperty() {}, addAction() {} } },
  }), /snapshot/i);
  assert.equal(client.track, track);
});
