import { withChecksum } from './checksum.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { FirstSuccessfulStrategy, InMemoryProvider, MultiProvider, OpenFeature, ProviderEvents } from '@openfeature/web-sdk';
import { GFeatureWebProvider, Mode, type GuanceRumClient } from '../src/index.js';

type Reply = 'A' | 'B' | 503;
const user = (targetingKey: string) => ({ targetingKey });
function remote(answer: (key: string) => Reply | Promise<Reply>, rum?: GuanceRumClient) {
  return new GFeatureWebProvider({ project: 'shop', environment: 'test', mode: Mode.RemoteOfrep,
    endpoint: 'https://flags.test', disableRemoteHealthCheck: true, disableSse: true,
    ...(rum && { guanceRum: { client: rum, exposureFlags: { checkout: 'checkout' } } }),
    transport: { async fetch(_url, init) {
      const result = await answer(JSON.parse(String(init.body)).context.targetingKey);
      return result === 503 ? Response.json({ errorCode: 'GENERAL', errorDetails: 'offline' }, { status: 503 }) : Response.json({ metadata: { revision: 1 },
        flags: [{ key: 'checkout', value: result, variant: result, reason: 'SPLIT' }] });
    } } });
}
function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

for (const wait of [true, false]) {
  test(`global registration (wait=${wait}) reconciles only named providers inheriting context`, { timeout: 2000 }, async () => {
    const requests: string[] = [], payments: unknown[] = [], exposed: unknown[] = [], evaluations: unknown[] = [];
    const named = remote(key => { requests.push(key); return key === 'alice' && requests.length === 1 ? 'A' : 'B'; }, {
      setGlobalContextProperty() {}, removeGlobalContextProperty() {}, addAction(name, data) {
        if (name === 'gfeature_flag_evaluation') evaluations.push(data?.gfeature_variant);
        if (name === 'gfeature_tracking') payments.push(data?.gfeature_flag_checkout_variant);
        if (name === 'gfeature_flag_exposure') exposed.push(data?.gfeature_flag_checkout_variant);
      },
    });
    const original = new InMemoryProvider({}), phone = OpenFeature.getClient('phone');
    const scoped: string[] = [];
    try {
      await OpenFeature.setProviderAndWait(original, user('alice'));
      await OpenFeature.setProviderAndWait('phone', named);
      await OpenFeature.setProviderAndWait('desk', remote(key => { scoped.push(key); return 'A'; }), user('fixed'));
      const seen = () => { phone.getStringValue('checkout', '?'); phone.getStringValue('checkout', '?'); phone.track('paid'); };
      seen();
      const change = async (key: string) => {
        if (wait) await OpenFeature.setProviderAndWait(original, user(key));
        else {
          const changed = gate();
          phone.addHandler(ProviderEvents.ContextChanged, changed.open);
          try {
            OpenFeature.setProvider(original, user(key));
            await changed.wait;
          } finally { phone.removeHandler(ProviderEvents.ContextChanged, changed.open); }
        }
      };
      await change('bob');
      seen();
      await change('alice');
      phone.track('paid');
      seen();
      assert.deepEqual(requests, ['alice', 'bob', 'alice']);
      assert.deepEqual(scoped, ['fixed']);
      assert.deepEqual(evaluations, ['A', 'A', 'B', 'B', 'B', 'B']);
      assert.deepEqual(payments, ['A', 'B', undefined, 'B']);
      assert.deepEqual(exposed, ['A', 'B', 'B']);
    } finally { await OpenFeature.clearProviders(); }
  });
}

test('rebind retries the same user after reconciliation failed', async () => {
  const requests: string[] = [];
  let healthy = false;
  const provider = remote(key => { requests.push(key); return key === 'old' ? 'A' : healthy ? 'B' : 503; });
  const phone = OpenFeature.getClient('phone');
  try {
    await OpenFeature.setProviderAndWait('phone', provider, user('old'));
    await OpenFeature.setContext('phone', user('new'));
    assert.equal(phone.providerStatus, 'ERROR');
    await assert.rejects(OpenFeature.setProviderAndWait('phone', provider, user('new')));
    healthy = true;
    await OpenFeature.setProviderAndWait('phone', provider, user('new'));
    assert.equal(phone.providerStatus, 'READY');
    assert.equal(phone.getStringValue('checkout', '?'), 'B');
    assert.deepEqual(requests, ['old', 'new', 'new', 'new']);
  } finally { await OpenFeature.clearProviders(); }
});

for (const recovered of [0, 1]) {
  test(`FirstSuccessful becomes ready when child ${recovered} recovers after a failed login`, async () => {
    let healthy = false;
    const members = [0, 1].map(i => remote(key => key === 'old' ? 'A' : healthy && i === recovered ? 'B' : 503));
    const root = new MultiProvider(members.map(provider => ({ provider })), new FirstSuccessfulStrategy());
    const phone = OpenFeature.getClient('phone'), variants: string[] = [];
    const ready = () => { variants.push(phone.getStringValue('checkout', '?')); };
    try {
      await OpenFeature.setProviderAndWait('phone', root, user('old'));
      await OpenFeature.setContext('phone', user('new'));
      assert.equal(phone.providerStatus, 'ERROR');
      phone.addHandler(ProviderEvents.Ready, ready);
      healthy = true;
      await members[recovered]!.refresh();
      await members[recovered]!.refresh();
      assert.equal(phone.providerStatus, 'READY');
      assert.deepEqual(variants, ['B']);
    } finally { phone.removeHandler(ProviderEvents.Ready, ready); await OpenFeature.clearProviders(); }
  });
}

for (const oldReply of ['A', 503] as const) {
  test(`shared initial response ${oldReply} cannot overwrite a newer login`, async () => {
    const started = gate(), release = gate(), live = new AbortController();
    const provider = remote(async key => {
      if (key === 'old') { started.open(); await release.wait; return oldReply; }
      return oldReply === 503 ? 'B' : 503;
    });
    const phone = OpenFeature.getClient('phone'), events: string[] = [];
    try {
      const old = OpenFeature.setProviderAndWait('phone', provider, user('old'));
      await started.wait;
      const desk = OpenFeature.setProviderAndWait('desk', provider, user('old'));
      await OpenFeature.setContext('phone', user('new'));
      const status = oldReply === 503 ? 'READY' : 'ERROR';
      assert.equal(phone.providerStatus, status);
      for (const event of [ProviderEvents.Ready, ProviderEvents.Error]) {
        phone.addHandler(event, () => { events.push(event); }, { signal: live.signal });
      }
      events.length = 0;
      const current = oldReply === 503 ? OpenFeature.setProviderAndWait('phone', provider, user('new')) : undefined;
      release.open();
      const results = await Promise.allSettled([old, desk, current]);
      assert.equal(results[2]!.status, 'fulfilled');
      assert.equal(results[1]!.status, oldReply === 503 ? 'rejected' : 'fulfilled');
      assert.equal(phone.providerStatus, status);
      assert.deepEqual(events, []);
    } finally { release.open(); live.abort(); await OpenFeature.clearProviders(); }
  });
}

for (const oldReply of ['A', 503] as const) {
  test(`retired reconciliation (${oldReply}) cannot notify replacement clients or API listeners`, async () => {
    const started = gate(), release = gate(), live = new AbortController();
    let block = false;
    const provider = remote(async key => {
      if (key === 'pending' && block) { started.open(); await release.wait; return oldReply; }
      return 'A';
    });
    const phone = OpenFeature.getClient('phone'), events: string[] = [];
    try {
      await OpenFeature.setProviderAndWait('phone', provider, user('first'));
      await OpenFeature.setProviderAndWait('desk', provider, user('pending'));
      block = true;
      const pending = OpenFeature.setContext('phone', user('pending'));
      await started.wait;
      await OpenFeature.setProviderAndWait('phone', remote(() => 'B'), user('current'));
      for (const event of [ProviderEvents.ContextChanged, ProviderEvents.Error]) {
        phone.addHandler(event, () => { events.push(event); }, { signal: live.signal });
        OpenFeature.addHandler(event, detail => { if (detail?.domain === 'phone') events.push(event); }, { signal: live.signal });
      }
      release.open();
      await pending;
      assert.deepEqual(events, []);
      assert.equal(phone.providerStatus, 'READY');
      assert.equal(phone.getStringValue('checkout', '?'), 'B');
      assert.equal(OpenFeature.getClient('desk').providerStatus, oldReply === 503 ? 'STALE' : 'READY');
    } finally { release.open(); live.abort(); await OpenFeature.clearProviders(); }
  });
}

for (const first of ['old', 'new']) {
  test(`initial Ready uses the active login when ${first} finishes first`, async () => {
    const oldStarted = gate(), newStarted = gate(), oldRelease = gate(), newRelease = gate();
    const live = new AbortController(), phone = OpenFeature.getClient('phone'), events: string[] = [];
    const provider = remote(async key => {
      if (key === 'old') { oldStarted.open(); await oldRelease.wait; return first === 'old' ? 503 : 'A'; }
      newStarted.open(); await newRelease.wait; return 'B';
    });
    try {
      const cold = OpenFeature.setProviderAndWait('phone', provider, user('old'));
      await oldStarted.wait;
      phone.addHandler(ProviderEvents.Ready, () => { events.push(phone.getStringValue('checkout', '?')); },
        { signal: live.signal });
      phone.addHandler(ProviderEvents.Error, () => { events.push('error'); }, { signal: live.signal });
      const anchor = OpenFeature.setProviderAndWait('desk', provider, user('old'));
      const originals = Promise.allSettled([cold, anchor]);
      const login = OpenFeature.setContext('phone', user('new'));
      await newStarted.wait;
      assert.deepEqual(events, []);
      if (first === 'old') {
        oldRelease.open(); await originals;
        assert.deepEqual(events, []);
      }
      newRelease.open(); await login;
      oldRelease.open(); await originals;
      assert.deepEqual(events, ['B']);
    } finally { oldRelease.open(); newRelease.open(); live.abort(); await OpenFeature.clearProviders(); }
  });
}

for (const response of ['B', 503] as const) {
  test(`identical global registrations both wait for the inherited response ${response}`, async () => {
    const started = gate(), release = gate(), requests: string[] = [], finished: string[] = [];
    const primary = new InMemoryProvider({});
    const phone = OpenFeature.getClient('phone');
    const provider = remote(async key => {
      requests.push(key);
      if (key !== 'new') return 'A';
      started.open(); await release.wait; return response;
    });
    try {
      await OpenFeature.setProviderAndWait(primary, user('old'));
      await OpenFeature.setProviderAndWait('phone', provider);
      const bind = () => OpenFeature.setProviderAndWait(primary, user('new')).then(() => { finished.push(phone.providerStatus); });
      const first = bind();
      await started.wait;
      const second = bind();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(finished, []);
      release.open();
      await Promise.all([first, second]);
      const status = response === 503 ? 'ERROR' : 'READY';
      assert.deepEqual(finished, [status, status]);
      assert.deepEqual(requests, ['old', 'new']);
      assert.equal(phone.getStringValue('checkout', '?'), response === 503 ? '?' : 'B');
    } finally { release.open(); await OpenFeature.clearProviders(); }
  });
}

test('switching users during snapshot startup waits for flags before the first Ready', async () => {
  const started = gate(), release = gate(), phone = OpenFeature.getClient('phone'), groups: string[] = [];
  const ready = () => { groups.push(phone.getStringValue('checkout', '?')); };
  const provider = new GFeatureWebProvider({ project: 'shop', environment: 'test', endpoint: 'https://flags.test',
    disableSse: true, transport: { async fetch() {
      started.open(); await release.wait;
      return Response.json(withChecksum({ schemaVersion: 1, evaluatorVersion: 1, project: 'shop', environment: 'test', revision: 1,
        flags: { checkout: { key: 'checkout', type: 'string', enabled: true, variants: { B: 'B' }, offVariant: 'B' } } }));
    } } });
  try {
    const cold = OpenFeature.setProviderAndWait('phone', provider, user('old'));
    await started.wait;
    phone.addHandler(ProviderEvents.Ready, ready);
    const login = OpenFeature.setContext('phone', user('new'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(groups, []);
    release.open();
    await Promise.all([cold, login]);
    assert.deepEqual(groups, ['B']);
  } finally { release.open(); phone.removeHandler(ProviderEvents.Ready, ready); await OpenFeature.clearProviders(); }
});

test('nested failover reconciles the inner backup and isolates failures after replacement', async () => {
  const backupUsers: string[] = [], events: string[] = [], started = gate(), release = gate(), live = new AbortController();
  const primary = remote(key => key === 'u' ? 'A' : 503);
  const backup = remote(async key => {
    backupUsers.push(key);
    if (key === 'pending') { started.open(); await release.wait; return 503; }
    return key === 'down' ? 503 : 'B';
  });
  const fallback = remote(key => key === 'down' || key === 'pending' ? 503 : 'A');
  const inner = new MultiProvider([{ provider: primary }, { provider: backup }], new FirstSuccessfulStrategy());
  const outer = new MultiProvider([{ provider: inner }, { provider: fallback }], new FirstSuccessfulStrategy());
  const phone = OpenFeature.getClient('phone');
  try {
    await OpenFeature.setProviderAndWait('phone', outer, user('u'));
    await OpenFeature.setProviderAndWait('desk', outer, user('u'));
    assert.equal(phone.getStringValue('checkout', '?'), 'A');
    phone.addHandler(ProviderEvents.Error, () => { events.push('error'); }, { signal: live.signal });
    phone.addHandler(ProviderEvents.ContextChanged, () => { events.push(phone.getStringValue('checkout', '?')); },
      { signal: live.signal });
    await OpenFeature.setContext('phone', user('v'));
    assert.equal(phone.providerStatus, 'READY');
    assert.deepEqual(events, ['B']);
    await OpenFeature.setContext('phone', user('down'));
    assert.equal(phone.providerStatus, 'ERROR');
    assert.deepEqual(events, ['B', 'error']);
    const pending = OpenFeature.setContext('phone', user('pending'));
    await started.wait;
    await OpenFeature.setProviderAndWait('phone', remote(() => 'B'), user('fresh'));
    release.open(); await pending;
    assert.deepEqual(events, ['B', 'error']);
    assert.deepEqual(backupUsers, ['u', 'v', 'down', 'pending']);
    assert.equal(phone.providerStatus, 'READY');
    const desk = OpenFeature.getClient('desk');
    assert.equal(desk.providerStatus, 'READY');
    assert.equal(desk.getStringValue('checkout', '?'), 'A');
    const cold = new MultiProvider([{ provider: inner }, { provider: remote(() => 503) }], new FirstSuccessfulStrategy());
    await OpenFeature.setProviderAndWait('cold', cold, user('new-buyer'));
    assert.equal(OpenFeature.getClient('cold').providerStatus, 'READY');
    assert.equal(OpenFeature.getClient('cold').getStringValue('checkout', '?'), 'B');
  } finally { release.open(); live.abort(); await OpenFeature.clearProviders(); }
});
