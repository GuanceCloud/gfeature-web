import { OpenFeature } from '@openfeature/web-sdk';
import { GFeatureWebProvider } from '@cloudcare/gfeature-web';

const result = document.querySelector<HTMLOutputElement>('#result')!;
const rumContext = new Map<string, unknown>();
const rumActions: Array<{ name: string; context?: Record<string, unknown> }> = [];

try {
  const provider = new GFeatureWebProvider({
    project: 'browser-smoke',
    environment: 'local',
    telemetry: { disabled: true },
    guanceRum: {
      client: {
        setGlobalContextProperty: (key, value) => { rumContext.set(key, value); },
        removeGlobalContextProperty: (key) => { rumContext.delete(key); },
        addAction: (name, context) => { rumActions.push({ name, context }); },
      },
      exposureFlags: { greeting: 'greeting' },
    },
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
          offVariant: 'off',
          variants: { on: true, off: false },
          rules: [{ id: 'browser-user', conditions: [{ attribute: 'surface', operator: 'equals', value: 'web' }], serve: { variant: 'on' } }],
        },
      },
    },
  });
  await OpenFeature.setProviderAndWait(provider);
  await OpenFeature.setContext({ targetingKey: 'chrome-smoke', surface: 'web' });
  const details = OpenFeature.getClient().getBooleanDetails('greeting', false);
  if (!details.value || details.reason !== 'TARGETING_MATCH') throw new Error(`unexpected resolution: ${JSON.stringify(details)}`);
  if (rumContext.get('gfeature_revision') !== 1 || rumContext.get('gfeature_flag_greeting_variant') !== 'on') {
    throw new Error(`unexpected RUM context: ${JSON.stringify(Object.fromEntries(rumContext))}`);
  }
  if (rumActions.length !== 1 || rumActions[0]?.name !== 'gfeature_flag_exposure') {
    throw new Error(`unexpected RUM actions: ${JSON.stringify(rumActions)}`);
  }
  document.documentElement.dataset.status = 'pass';
  result.value = `PASS revision=${provider.diagnostics().revision} variant=${details.variant} rum=${rumActions.length}`;
} catch (error) {
  document.documentElement.dataset.status = 'fail';
  result.value = `FAIL ${error instanceof Error ? error.message : String(error)}`;
  console.error(error);
}
