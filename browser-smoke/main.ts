import { OpenFeature } from '@openfeature/web-sdk';
import { GFeatureWebProvider, Mode, type GuanceRumConfig } from '@cloudcare/gfeature-web';

const result = document.querySelector<HTMLOutputElement>('#result')!;
const rumContext = new Map<string, unknown>();
const rumActions: Array<{ name: string; context?: Record<string, unknown> }> = [];

const guanceRum: GuanceRumConfig = {
  client: {
    setGlobalContextProperty: (key, value) => { rumContext.set(key, value); },
    removeGlobalContextProperty: (key) => { rumContext.delete(key); },
    addAction: (name, context) => { rumActions.push({ name, context }); },
  },
  exposureFlags: { greeting: 'greeting' },
};

try {
  const provider = new GFeatureWebProvider({
    project: 'browser-smoke',
    environment: 'local',
    telemetry: { disabled: true },
    guanceRum,
    initialSnapshot: {
      schemaVersion: 1,
      evaluatorVersion: 1,
      project: 'browser-smoke',
      environment: 'local',
      revision: 1,
      etag: 'browser-smoke-1',
      flags: {
        greeting: {
          key: 'greeting',
          type: 'boolean',
          enabled: true,
          metadata: { 'gfeature.flag_version': 'R4' },
          offVariant: 'off',
          variants: { on: true, preview: true, off: false },
          rules: [
            { id: 'preview-buyer', conditions: [{ attribute: 'targetingKey', operator: 'equals', value: 'chrome-preview' }], serve: { variant: 'preview' } },
            { id: 'browser-user', conditions: [{ attribute: 'surface', operator: 'equals', value: 'web' }], serve: { variant: 'on' } },
          ],
        },
      },
    },
  });
  await OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();
  for (const [targetingKey, variant, amount] of [['chrome-smoke', 'on', 19], ['chrome-preview', 'preview', 7]] as const) {
    const start = rumActions.length;
    await OpenFeature.setContext({ targetingKey, surface: 'web' });
    if (rumContext.has('gfeature_flag_greeting_variant')) throw new Error('previous buyer still in RUM context');
    const details = client.getBooleanDetails('greeting', false);
    if (!details.value || details.variant !== variant || details.reason !== 'TARGETING_MATCH') {
      throw new Error(`unexpected resolution: ${JSON.stringify(details)}`);
    }
    if (rumContext.has('gfeature_snapshot_revision') || rumContext.get('gfeature_flag_greeting_variant') !== variant) {
      throw new Error(`unexpected RUM context: ${JSON.stringify(Object.fromEntries(rumContext))}`);
    }
    client.getBooleanValue('greeting', false);
    client.track('paid', { value: amount });
    const actions = rumActions.slice(start);
    const evaluations = actions.filter(action => action.name === 'gfeature_flag_evaluation');
    const [exposure, payment] = actions.filter(action => action.name !== 'gfeature_flag_evaluation');
    if (actions.length !== 4 || evaluations.length !== 2 || evaluations.some(a =>
      a.context?.gfeature_variant !== variant || a.context.gfeature_snapshot_revision !== 1 || a.context.gfeature_flag_version !== 'R4')
      || exposure?.name !== 'gfeature_flag_exposure' || exposure.context?.gfeature_variant !== variant
      || payment?.name !== 'gfeature_tracking' || payment.context?.gfeature_event_name !== 'paid'
      || payment.context.gfeature_flag_greeting_variant !== variant || payment.context.gfeature_event_value !== amount) {
      throw new Error(`unexpected RUM actions for ${targetingKey}: ${JSON.stringify(actions)}`);
    }
  }
  const revision = provider.diagnostics().revision;
  // Replace the local provider in the running application, retaining both
  // the client and RUM instance. Exercise browser fetch against the loopback fixture.
  const remote = new GFeatureWebProvider({
    environment: 'local', endpoint: location.origin, mode: Mode.RemoteOfrep,
    clientToken: 'smoke-token', applicationId: 'smoke-app', disableSse: true,
    telemetry: { disabled: true }, guanceRum,
  });
  await OpenFeature.setProviderAndWait(remote, { targetingKey: 'remote-a' });
  for (const variant of ['remote-a', 'remote-b']) {
    if (variant === 'remote-b') await OpenFeature.setContext({ targetingKey: variant });
    const start = rumActions.length;
    const details = client.getBooleanDetails('greeting', false);
    client.track('paid');
    const [evaluation, exposure, payment] = rumActions.slice(start);
    if (details.variant !== variant || details.value !== (variant === 'remote-a')
        || evaluation?.name !== 'gfeature_flag_evaluation' || evaluation.context?.gfeature_snapshot_revision !== 2
        || exposure?.name !== 'gfeature_flag_exposure' || exposure.context?.gfeature_variant !== variant
        || payment?.name !== 'gfeature_tracking' || payment.context?.gfeature_flag_greeting_variant !== variant) {
      throw new Error(`remote evaluation or attribution failed for ${variant}`);
    }
  }
  const remoteRevision = remote.diagnostics().revision;
  await OpenFeature.clearProviders();
  document.documentElement.dataset.status = 'pass';
  result.value = `PASS revision=${revision} remote=${remoteRevision} rum=${rumActions.length}`;
} catch (error) {
  document.documentElement.dataset.status = 'fail';
  result.value = `FAIL ${error instanceof Error ? error.message : String(error)}`;
  console.error(error);
}
