# GFeature OpenFeature Web Provider

Use this guide to evaluate a published Boolean flag for the current user in your frontend. The Web SDK reads the environment's client view through DataWay and can report evaluations to your Guance RUM application.

## Observability Cloud RUM

### 1. Install the browser packages

In your frontend project, run:

```sh
npm install @cloudcare/gfeature-web@0.8.0 @openfeature/web-sdk@1.9.0 @cloudcare/browser-rum@3.3.5
```

### 2. Configure your application

Replace each placeholder, including the angle brackets, with your own value.

| Value | Where to get it |
| --- | --- |
| `<DATAWAY_URL>` | Your site's DataWay base URL. |
| `<ENVIRONMENT_KEY>` | The key of the environment where you published the flag. |
| `<FLAG_KEY>` | Copy the key from Feature Flags. Choose a published Boolean flag available to the client SDK. |
| `<YOUR_TARGETING_KEY>` | The stable ID of the user or subject being evaluated. Supply it from your application at runtime. |
| `<RUM_APP_ID>`, `<RUM_SITE>`, `<CLIENT_TOKEN>` | Open **RUM → Application List**, select or create your Web application, and copy its application ID, public intake site and browser Client Token. Use the token and application ID from the same workspace as the flag. |

<a id="read-your-first-flag"></a>

### 3. Read your first flag

Put this code in your client-side entry point. Initialize RUM once. If your app already initializes RUM, pass its existing client to `guanceRum.client`. For an injected client, see [Beacon Rumable](#use-a-rum-sdk-loaded-by-beacon-rumable).

```ts
import { datafluxRum } from '@cloudcare/browser-rum';
import { OpenFeature } from '@openfeature/web-sdk';
import { GFeatureWebProvider, Mode } from '@cloudcare/gfeature-web';

const applicationId = '<RUM_APP_ID>';
const clientToken = '<CLIENT_TOKEN>';
const flagKey = '<FLAG_KEY>';

datafluxRum.init({ site: '<RUM_SITE>', applicationId, clientToken });

const provider = new GFeatureWebProvider({
  endpoint: '<DATAWAY_URL>',
  environment: '<ENVIRONMENT_KEY>',
  mode: Mode.RemoteOfrep,
  applicationId,
  clientToken,
  guanceRum: { client: datafluxRum },
});

await OpenFeature.setContext({ targetingKey: '<YOUR_TARGETING_KEY>' });
await OpenFeature.setProviderAndWait(provider);
const client = OpenFeature.getClient();
const result = client.getBooleanDetails(flagKey, false);
if (result.errorCode) {
  console.error(result.errorCode, result.errorMessage);
} else {
  console.log(result.value, result.variant, result.reason);
}
```

Set the context before registration so the bulk request evaluates flags for the current user. If a targeting rule uses additional attributes, include their values in `setContext`. When the user changes, await `OpenFeature.setContext` with the new user's context before the next read.

For rules targeting an application version, pass the version as a string under the attribute key configured in Studio. [Application version targeting](docs/sdk-setup.md#target-users-by-application-version)

### 4. Verify the read and its RUM Action

1. In the browser's Network panel, find the successful `POST /v1/gfeature/ofrep/v1/evaluate/flags`. Check that the request context contains the current user's targeting key.
2. In the console, compare the value, variant and reason with your published configuration for that user. A successful read can return `false`. If the SDK reports an error, inspect the error code and message.
3. In the Web application's RUM **Action** explorer, find `gfeature_flag_evaluation` with `gfeature_flag_key` equal to your Flag Key and `gfeature_outcome=success`. If it is missing, check that the session was sampled and that the same RUM application has recent View data. [Guance Web RUM troubleshooting](https://docs.guance.com/real-user-monitoring/web/faq/)

### Record exposures and business events

To record exposure to a specific flag, add `exposureFlags` to the same provider's RUM options before registration. Replace `<FLAG_ALIAS>` with the field alias you choose for reporting. Start with a lowercase letter and use up to 64 lowercase letters, digits or underscores.

```ts
guanceRum: {
  client: datafluxRum,
  exposureFlags: { [flagKey]: '<FLAG_ALIAS>' },
},
```

Read the flag when the user sees the affected feature. In RUM, look for a `gfeature_flag_exposure` Action with the returned variant. Repeated reads of the same assignment are deduplicated. If you also track a business event, call `client.track('<EVENT_NAME>')` in its handler using the same client and context. The resulting `gfeature_tracking` Action includes `gfeature_event_name` and, when an assignment exists, `gfeature_flag_<alias>_variant`.

### Export browser metrics and traces

If the frontend already has OTel, pass its configured providers to the same GFeature provider in [Read your first flag](#read-your-first-flag). For a new frontend, install this matching set of browser packages:

```sh
npm install @opentelemetry/api@1.9.0 @opentelemetry/sdk-metrics@2.8.0 @opentelemetry/sdk-trace-web@2.8.0 @opentelemetry/exporter-metrics-otlp-http@0.219.0 @opentelemetry/exporter-trace-otlp-http@0.219.0
```

Create `telemetry.ts` in your frontend. The example uses two same-origin routes on your application that forward OTLP/HTTP JSON to your Collector. Configure that receiver and its upstream credentials on the server. If using a Collector on another origin, set its full HTTPS signal URLs below and allow the frontend origin in the receiver's CORS settings.

```ts
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BatchSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web';

export const telemetry = {
  meterProvider: new MeterProvider({
    readers: [new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter({ url: new URL('/v1/metrics', location.origin).href }),
    })],
  }),
  tracerProvider: new WebTracerProvider({
    spanProcessors: [new BatchSpanProcessor(
      new OTLPTraceExporter({ url: new URL('/v1/traces', location.origin).href }),
    )],
  }),
};
```

Import `{ telemetry }` from `./telemetry` in the entry point from [Read your first flag](#read-your-first-flag) and add `telemetry,` to the options passed to `new GFeatureWebProvider({ ... })`. Reload the page and read the flag. To verify immediately, run the following in that entry point after the read:

```ts
await Promise.all([telemetry.meterProvider.forceFlush(), telemetry.tracerProvider.forceFlush()]);
```

In Network, confirm successful writes to both collector routes. In your telemetry backend, look for the `gfeature.evaluate` span and the `gfeature.evaluations` counter for the flag. In Guance, browser Actions continue to appear in the RUM application.

#### Forward browser OTLP to Guance

If you are setting up a Collector for this example, configure the web server to proxy `/v1/metrics` and `/v1/traces` on the frontend origin to the Collector's OTLP/HTTP receiver on port 4318, preserving the request path. Start the Collector with the following `collector.yaml`. Set `GFEATURE_ENDPOINT` to the DataWay base URL without a trailing slash and `GFEATURE_CLIENT_TOKEN` to the workspace Client Token in the Collector's environment.

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

exporters:
  otlphttp/guance:
    endpoint: ${env:GFEATURE_ENDPOINT}/otel
    headers:
      X-Token: ${env:GFEATURE_CLIENT_TOKEN}
      To-Headless: "true"

service:
  pipelines:
    metrics:
      receivers: [otlp]
      exporters: [otlphttp/guance]
    traces:
      receivers: [otlp]
      exporters: [otlphttp/guance]
```

Run `otelcol --config=collector.yaml` on the Collector host. After a browser flag read and flush, look for `gfeature.evaluations` in Guance Metrics under `otel_service`, and `gfeature.evaluate` in APM. Filter by the flag key and environment from step 2.

### Use a RUM SDK loaded by Beacon Rumable

[Beacon Rumable](https://docs.guance.com/beacon/rumable/) can initialize the Web
RUM SDK through Nginx or IIS. Set up Rumable with the same Web app parameters,
load its injected SDK before your GFeature entry point, and pass that initialized
client to the [first flag read](#read-your-first-flag) instead of importing and initializing a second
SDK. With the CDN API, use the page's `DATAFLUX_RUM` client and wait for it to
be ready:

```ts
import type { GuanceRumClient } from '@cloudcare/gfeature-web';

type RumLoader = { onReady(callback: () => void): void };
type InitializedRum = RumLoader & GuanceRumClient & {
  getInitConfiguration(): unknown;
};
const rumWindow = window as Window & { DATAFLUX_RUM?: RumLoader | InitializedRum };
const loader = rumWindow.DATAFLUX_RUM;

if (!loader) throw new Error('Load the injected Guance RUM SDK before GFeature.');
await new Promise<void>((resolve) => loader.onReady(resolve));

// The async CDN loader replaces the global with the initialized API.
const rum = rumWindow.DATAFLUX_RUM;
if (!rum || !('getInitConfiguration' in rum) || !rum.getInitConfiguration()) {
  throw new Error('Initialize Guance RUM before GFeature.');
}
// In the GFeatureWebProvider options above, set guanceRum.client to rum.
```

Use the same Action verification steps. In your browser entry point, pass the
client initialized by Rumable to `guanceRum.client` before registering the
GFeature provider.

### What the adapter sends

The adapter writes the following fields to the Guance Web RUM SDK. The five
provider fields are set on the global RUM context and included in GFeature
Actions and reported evaluation errors.

| Global RUM field | Meaning |
| --- | --- |
| `gfeature_project` | Project configured in the SDK. Empty when omitted. |
| `gfeature_environment` | The configured `<ENVIRONMENT_KEY>` |
| `gfeature_mode` | `local_snapshot` or `remote_ofrep` |
| `gfeature_provider_state` | `NOT_READY`, `READY`, `STALE`, or `STOPPING` |
| `gfeature_snapshot_source` | `initial`, `cache`, `endpoint`, `remote`, or an empty string before a source is known |
| `gfeature_flag_<alias>_variant` | Last evaluated variant for a flag in `exposureFlags`. |

With `guanceRum.client` configured, the SDK sends one **evaluation Action**
(`gfeature_flag_evaluation`) for each final OpenFeature read, including repeated
reads of the same flag, flags outside `exposureFlags`, and errors. Each action
includes the provider fields above, `gfeature_flag_key`, `gfeature_outcome`
(`success` or `error`) and `gfeature_variant` (an empty string for an error
or a result without a variant). A MultiProvider reports the selected GFeature
result once. Reading the remote batch into the SDK cache emits no evaluation
action. An application calling an SDK getter to warm up its own cache counts
as a read. The SDK omits the targeting key, evaluation context and flag value.

SDK 0.6.0 adds event-scoped metadata, including
`gfeature_flag_version` and `gfeature_snapshot_revision`, to the evaluation and
exposure Actions and to reported evaluation errors when the result carries them.
Tracking Actions carry the revision of the corresponding provider context.
The earlier RUM SDK adapter emitted `gfeature_revision`.
[Metadata fields, metric dimensions and query migration](docs/sdk-setup.md#evaluation-metadata)

**Exposure Action** defaults to `gfeature_flag_exposure`. Set
`exposureActionName` to customize the Action name.

| Action field | Meaning |
| --- | --- |
| `gfeature_flag_key` | The evaluated `<FLAG_KEY>` |
| `gfeature_flag_alias` | Your configured exposure alias |
| `gfeature_variant` | The returned variant key. A result without a variant clears the flag's assignment and skips the exposure Action. |
| `gfeature_reason` | OpenFeature evaluation reason, such as `TARGETING_MATCH` or `SPLIT` |
| `gfeature_rule_id` | Rule ID when the evaluation provides one |

Each allowlisted flag emits one `gfeature_flag_exposure` per targeting key,
revision, flag, variant, evaluation reason, and rule ID. For example, a default
control value followed by a `SPLIT` into the control group produces two actions.
Providers sharing a RUM client share its in-memory history of the last 4,096
distinct exposures. DataWay deduplication includes the endpoint, Client Token,
RUM application, configured business name and environment. A page reload starts a new history. Evaluations without
a targeting key use a shared anonymous subject in that history.
Filter on `gfeature_reason` and `gfeature_rule_id` to count experiment exposures.
An exposure is recorded after application validation succeeds. With OpenFeature
MultiProvider, only the selected result counts as an exposure. When children share a RUM client and tracking is enabled, one tracking call emits one business event. Its assignments come from the calling client's domain, provider and evaluation context. If multiple children use the same alias in the same connection scope, environment and revision, the most recently evaluated variant applies. The Action carries the assigning child's project, environment and revision. The tracking handler runs once and the SDK counter increments once.
Local `DEFAULT` and OFREP `STATIC` identify the
same default assignment for exposure deduplication.
An exposure served from stale data keeps its original evaluation reason, with
`gfeature_provider_state=STALE` marking the refresh failure.

**Business Action** defaults to `gfeature_tracking` when the application
calls `client.track()`. Set `trackingActionName` to customize the name or
`trackEvents: false` to turn off this RUM Action.

| Action field | Meaning |
| --- | --- |
| `gfeature_event_name` | Event name passed to `client.track()` |
| `gfeature_event_value` | Numeric value from the event details. Defaults to `0`. |
| `gfeature_attributes` | Object containing event attributes listed in `trackingAttributeKeys`. Included when at least one matching attribute is present. If the Action stores this object as JSON text, decode it to read the attributes. |
| `gfeature_flag_<alias>_variant` | Variant already evaluated for the subject being tracked. The adapter uses `null` to mask any page-level variant with no assignment for that subject. |

The adapter omits the targeting key, full evaluation context, and raw flag
values. RUM API failures are logged and flag evaluation continues.
`reportEvaluationErrors` is disabled by default and uses the RUM client's
`addError` API when enabled, attaching `gfeature_flag_key` with the provider fields and the evaluation metadata. A failed evaluation clears the affected flag's
variant for that subject from RUM context. A targeting-key change clears the
old subject's assignments. A revision change clears all assignments for the
Provider. On close, the Provider removes GFeature global context when the
RUM client supports removal.

For browser-resource correlation with backend traces, configure
[RUM to propagate trace headers to the API](https://docs.guance.com/real-user-monitoring/web/app-access/).
For backend telemetry, follow the [server SDK setup links](docs/sdk-setup.md#send-telemetry-to-guance).

### OpenTelemetry fields

For an application that also needs browser SDK spans or metrics, the instrumentation scope is `gfeature-web`. Configure an
OpenTelemetry meter provider and tracer provider with exporters to collect
these signals. GFeature uses the registered global providers or the ones
supplied in `telemetry.meterProvider` and `telemetry.tracerProvider`.

All instruments and spans carry `gfeature.project`, `gfeature.environment`,
`gfeature.mode`, and `feature_flag.provider.name` (`gfeature`). Setting
`applicationId` also adds `app_id`. The application sets the OpenTelemetry
resource attribute `service.name`.

| Operation | Metric | Span or active-span event | Additional metric attributes |
| --- | --- | --- | --- |
| Flag evaluation | `gfeature.evaluations` counter, `gfeature.evaluation.duration` histogram (ms) | `gfeature.evaluate` span | Evaluation attributes below |
| Snapshot refresh | `gfeature.snapshot.refreshes` counter, `gfeature.snapshot.refresh.duration` histogram (ms) | `gfeature.snapshot.refresh` span | `gfeature.outcome` |
| Center health check | `gfeature.center.health_checks` counter, `gfeature.center.health_check.duration` histogram (ms) | `gfeature.center.health_check` span | `gfeature.outcome` |
| SSE connection | `gfeature.sse.connections` counter | `gfeature.sse.connect` span | `gfeature.outcome` |
| SSE event | `gfeature.sse.events` counter | `gfeature.sse.event` event | `gfeature.sse.event_type` |
| OpenFeature hook | `gfeature.hook.invocations` counter | `gfeature.hook.<stage>` event | `gfeature.hook.stage` (`before`, `after`, `error`, `finally`), `gfeature.flag_key` |
| Business tracking | `gfeature.tracking.events` counter | `gfeature.track` event | `gfeature.tracking.name`, `gfeature.outcome` |

The evaluation counter, histogram, and span include the flag key
(`feature_flag.key`, `gfeature.flag_key`), reason (`feature_flag.result.reason`,
`gfeature.reason`), variant (`feature_flag.result.variant`), outcome
(`gfeature.outcome`, either `success` or `error`), and error code
(`gfeature.error_code`, `error.type`). The SDK sends an empty string for an
absent variant or error code. Snapshot refresh, health check, and SSE
connection failures set the span error status and record an exception.

Browser metrics use the application's OTLP pipeline. In the RUM Action explorer,
count `gfeature_flag_evaluation` by `gfeature_variant` for reads, including
repeats. Count `gfeature_flag_exposure` for deduplicated exposures. Filter `action_name=gfeature_tracking` by `gfeature_event_name`
and group by `gfeature_flag_<alias>_variant` to see which variant was assigned for each event. The native
tracking counter records one call with its outcome. The RUM Action carries
the event value and the user's assigned variants.

## Local snapshot mode

Local snapshot mode is the SDK default. Use it with the bundled mock or a center that serves browser-visible snapshots. Kodo deployments with client snapshot support return the registered application’s `client_eval` view. The Provider verifies RFC 8785 JCS/SHA-256
on every full snapshot download and cache restore. SSE notifications trigger a
snapshot request, and polling with ETag remains the recovery path. Refresh and reconnect failures use
exponential backoff with jitter. Returning online or making the page visible
triggers a best-effort refresh.

### Browser storage and snapshot integrity

A compatible center can provide snapshots containing browser-visible rules. To persist them, supply a `BrowserStorageCache` in the provider's `cache` option, using your center's project and environment keys.

The SDK accepts checksum-only delivery. Signed snapshots, nonempty trust bundles and attempts to enable Ed25519 verification are rejected.

`BrowserStorageCache` is opt-in. DataWay cache entries are scoped to the RUM
application as well as the endpoint, credential, project and environment. Connect
once to populate the cache for that application before relying on offline startup.

The Provider verifies cached snapshots before
using them as a stale offline fallback. After verifying a replacement, it can
repair a rejected entry while preserving a newer snapshot saved by another tab
during the refresh. Do not enable it if targeting rules or
flag definitions must not be retained in browser storage.

If replacing all browser storage must not permit a valid old snapshot replay,
set `snapshotRevisionGuard` to an application-owned durable service adapter.
Its asynchronous `checkAndAdvance(checkpoint)` must atomically maintain the
per-scope revision/fingerprint high-water mark outside that storage. Any error
prevents installation. The option is local-snapshot only.

## Remote OFREP mode

The OpenFeature Web SDK evaluates synchronously and uses one static context per
domain. GFeature therefore calls the OFREP bulk endpoint during initialization,
polling, SSE refreshes, and `OpenFeature.setContext()`, then resolves from the
in-memory results for that context. Domains bound to the same provider can
use different contexts concurrently. When binding an additional domain with a
new context, `setProviderAndWait` waits for its bulk results. A named client
inheriting the default provider can also use `setContext(domain, context)`
to load its own results. It continues to follow replacements of the default provider.

For remote evaluation through Guance DataWay, use `Mode.RemoteOfrep` and a registered RUM application ID as shown in [Read your first flag](#read-your-first-flag). The optional `project` sets a business name for telemetry. Kodo identifies the workspace from the Client Token.

A non-empty `targetingKey` is required before remote initialization. Remote
results are deliberately not persisted because they are user-context-specific.
Remote bulk requests are unconditional: a time-window result can change without
a new snapshot revision, and a new user's result must never be reused merely
because the configuration ETag is unchanged. ETag/304 remains enabled for
local-snapshot delivery. To prevent stale replicas from rolling back the
in-memory map, bulk responses must include a positive safe-integer
`metadata.revision`; the bundled Center provides this extension.

## Browser authentication and CORS

Use a public workspace Client Token in browser code. Direct-center
integrations can supply a per-request `tokenSource`. Keep admin credentials on the server.

Use the [first flag read](#read-your-first-flag) with the same application ID as Guance RUM.
The SDK sends `X-Token` for authentication and `X-Application-Id` to identify
the browser application. Kodo evaluates the client view for the authenticated
workspace and environment after checking that the application belongs to the workspace. Guance RUM supplies the same application ID on
events through its own `applicationId` setting.
See the [DataWay setup](docs/sdk-setup.md#connect-through-guance-dataway).

For a center you host yourself, allow the exact origin where your frontend runs.

Multiple exact origins are comma-separated. `*` exists for local development
only. CORS applies to health, runtime snapshot/SSE, and OFREP endpoints; admin
endpoints are never allowed cross-origin. The center exposes `ETag` and accepts
the headers requested by browser tracing propagators. Production pages should
also restrict the center with CSP `connect-src` and use HTTPS.

## Events and diagnostics

The Provider emits `PROVIDER_STALE`, recovery `PROVIDER_READY`,
`PROVIDER_ERROR`, and `PROVIDER_CONFIGURATION_CHANGED` with sorted changed flag
keys. `diagnostics()` returns revision, ETag, source, timestamps, SSE state, and
the latest background error without credentials or context.

## Verify

```bash
npm ci
npm run verify
npm run smoke:chrome
```

The suite executes the unchanged evaluator and integrity vectors, tests local
cache/SSE and remote static-context behavior, builds declarations, creates a
browser bundle, inspects the npm tarball contents, and executes the bundle in
Google Chrome.

When a snapshot request is refused or a published view is explicitly empty, the
provider stops evaluating the previous snapshot. The built-in cache records the
invalidation for the same endpoint and credential scope, so a restart cannot
restore the invalidated data. Temporary network or service failures can still
use an eligible cached snapshot within the configured max-stale period.

Scope custom caches to the endpoint, credential, RUM application and environment.
A custom browser cache must implement the invalidation hooks to provide the
same protection across provider instances and browser reloads. The third argument
to `save(payload, rejectedPayload, validate, expectedEpoch)` remains the optional
validator. Caches that implement invalidation must check the fourth argument
against their current epoch before publishing a response.
