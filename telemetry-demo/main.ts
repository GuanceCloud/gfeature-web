import { datafluxRum } from '@cloudcare/browser-rum';
import { OpenFeature } from '@openfeature/web-sdk';
import {
  ConsoleMetricExporter, MeterProvider, PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  ConsoleSpanExporter, SimpleSpanProcessor, WebTracerProvider,
} from '@opentelemetry/sdk-trace-web';
import { GFeatureWebProvider } from '@cloudcare/gfeature-web';

const variant = document.querySelector<HTMLParagraphElement>('#variant')!;
const checkout = document.querySelector<HTMLButtonElement>('#checkout')!;
const events = document.querySelector<HTMLPreElement>('#events')!;

// Fill in all three fields to also send the displayed Actions to Guance.
const rumConfig = { applicationId: '', site: '', clientToken: '' };

function show(label: string, payload: unknown) {
  events.textContent += `${label} ${JSON.stringify(payload)}\n`;
}

async function start() {
  const sendToGuance = Boolean(rumConfig.applicationId && rumConfig.site && rumConfig.clientToken);
  if (sendToGuance) {
    datafluxRum.init({ ...rumConfig, env: 'local', service: 'gfeature-demo', version: '1.0.0' });
  }

  const tracerProvider = new WebTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(new ConsoleSpanExporter())],
  });
  const meterProvider = new MeterProvider({
    readers: [new PeriodicExportingMetricReader({
      exporter: new ConsoleMetricExporter(),
      exportIntervalMillis: 2000,
    })],
  });

  const provider = new GFeatureWebProvider({
    project: 'checkout-demo',
    environment: 'local',
    telemetry: { tracerProvider, meterProvider },
    guanceRum: {
      client: {
        addAction(name, context) {
          show(name, context);
          if (sendToGuance) datafluxRum.addAction(name, context);
        },
        setGlobalContextProperty(key, value) {
          if (sendToGuance) datafluxRum.setGlobalContextProperty(key, value);
        },
        removeGlobalContextProperty(key) {
          if (sendToGuance) datafluxRum.removeGlobalContextProperty(key);
        },
      },
      exposureFlags: { 'checkout.v2': 'checkout_v2' },
      trackingAttributeKeys: ['currency', 'featureVariant'],
    },
    trackingHandler(event) {
      console.info('OpenFeature trackingHandler', event.name, event.attributes);
    },
    initialSnapshot: {
      schemaVersion: 1,
      evaluatorVersion: 1,
      project: 'checkout-demo',
      environment: 'local',
      revision: 1,
      etag: 'checkout-demo-1',
      flags: {
        'checkout.v2': {
          key: 'checkout.v2',
          type: 'boolean',
          enabled: true,
          offVariant: 'off',
          variants: { on: true, off: false },
          rules: [{
            id: 'beta-testers',
            conditions: [{ attribute: 'cohort', operator: 'equals', value: 'beta' }],
            serve: { variant: 'on' },
          }],
        },
      },
    },
  });

  await OpenFeature.setContext({ targetingKey: 'demo-user', cohort: 'beta' });
  await OpenFeature.setProviderAndWait(provider);
  const client = OpenFeature.getClient();

  const first = client.getBooleanDetails('checkout.v2', false);
  const second = client.getBooleanDetails('checkout.v2', false);
  show('第一次求值', first);
  show('第二次求值', second);
  variant.textContent = first.value ? '当前体验：新版结账' : '当前体验：经典结账';

  checkout.addEventListener('click', () => {
    client.track('checkout_completed', {
      value: 1,
      currency: 'CNY',
      featureVariant: first.variant ?? 'unknown',
    });
  });
  checkout.disabled = false;
}

void start().catch((error: unknown) => {
  variant.textContent = 'Demo 初始化失败，请检查浏览器控制台。';
  console.error(error);
});
