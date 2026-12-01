# GFeature OpenFeature Web Provider

Browser provider for the official `@openfeature/web-sdk`.

To send flag exposures and business actions to a Guance RUM application,
initialize RUM before registering the GFeature Provider. You can initialize
RUM in the browser entry point or use Beacon Rumable to load it. For flag
evaluation alone, choose [local snapshot](#read-your-first-flag) or [remote OFREP](#remote-ofrep-mode).

- [Connect GFeature to Guance RUM](#observability-cloud-rum)
- [Load the RUM SDK with Beacon Rumable](#use-a-rum-sdk-loaded-by-beacon-rumable)
- [Evaluate a flag locally against the mock](#read-your-first-flag)
- [Evaluate a flag remotely through DataWay](#remote-ofrep-mode)

## Observability Cloud RUM

Use RUM alone to count flag reads, track exposures, and attribute a checkout to its variant. These Actions use the configured RUM client directly. Browser OpenTelemetry is optional for applications that also export evaluation spans or SDK metrics.

### Install GFeature, OpenFeature, and the Guance RUM SDK

Install the published package and its browser dependencies in your frontend project.

```bash
npm install @cloudcare/gfeature-web @openfeature/web-sdk @cloudcare/browser-rum
```

To run the examples with the source that accompanies this guide, build the SDK
from the repository root with Node.js 20.6 or later.

```bash
npm ci
npm run build
pack_dir="$(mktemp -d)"
npm pack --pack-destination "$pack_dir"
```

In the same shell, change to your frontend project and install the generated tarball:

```bash
npm install "$pack_dir"/cloudcare-gfeature-web-*.tgz @openfeature/web-sdk @cloudcare/browser-rum
```

### Initialize RUM and register GFeature

1. In Guance, open **RUM → Application List → New Application → Web**. Copy
   the RUM application ID, public RUM intake `site`, and browser Client Token
   from the Web app's access configuration.
   [Guance Web application setup](https://docs.guance.com/real-user-monitoring/web/app-access/)
2. Confirm the client view in your environment contains the published Boolean flag `checkout.v2`. Get the flag configuration endpoint from
   [GFeature DataWay setup](docs/sdk-setup.md#connect-through-guance-dataway).

Reuse the workspace's browser Client Token and RUM application ID for both
clients. The RUM `service` option identifies the frontend application, such as
`checkout-web` in this example. Use the RUM SDK's `site` from the Web app and GFeature's `endpoint`
from the flag environment. They can be the same URL when both routes are
served by that site. Initialize RUM once per page. If the app already does
this, pass its initialized client to `guanceRum.client`. Put this in your
browser entry point so RUM starts before GFeature. For server-rendered
applications, run this entry point on the client. Use the current user's
stable ID for `currentUser.id`.

```ts
import { datafluxRum } from '@cloudcare/browser-rum';
import { OpenFeature } from '@openfeature/web-sdk';
import { GFeatureWebProvider, Mode } from '@cloudcare/gfeature-web';

const applicationId = '<RUM_APP_ID>';
const clientToken = '<BROWSER_CLIENT_TOKEN>';

datafluxRum.init({
  site: '<PUBLIC_RUM_SITE>',
  applicationId,
  clientToken,
  env: 'production',
  service: 'checkout-web',
  sessionSampleRate: 100,
  sessionReplaySampleRate: 0,
});

const provider = new GFeatureWebProvider({
  endpoint: '<YOUR_DATAWAY_BASE_URL>',
  project: 'checkout', // Optional business name for telemetry.
  mode: Mode.RemoteOfrep,
  applicationId,
  clientToken,
  environment: '<YOUR_ENVIRONMENT_KEY>',
  guanceRum: {
    client: datafluxRum,
    exposureFlags: { 'checkout.v2': 'checkout_v2' },
    trackingAttributeKeys: ['currency'],
  },
});

const domain = 'checkout';
await OpenFeature.setContext(domain, { targetingKey: currentUser.id });
await OpenFeature.setProviderAndWait(domain, provider);
const client = OpenFeature.getClient(domain);

// Call when rendering checkout for the current user.
export function isNewCheckoutEnabled() {
  return client.getBooleanValue('checkout.v2', false);
}

// Call once when the application confirms payment.
export function trackCheckoutCompleted(amount: number, currency: string) {
  client.track('checkout_completed', { value: amount, currency });
}
```

On account switch, await `OpenFeature.setContext(domain, { targetingKey: nextUser.id })`
before rendering checkout again. Evaluate and track through the same domain
client. The adapter adds its recorded assignment to the payment Action as
`gfeature_flag_checkout_v2_variant`. A new user who pays before evaluating
the flag has no attributed variant.

### Verify exposures and business actions in Guance

In the RUM application's **Action** explorer, check `gfeature_flag_evaluation`
for each read. Find `gfeature_flag_exposure`
after a successful flag evaluation. Open its details and check
`gfeature_flag_key=checkout.v2` and `gfeature_variant`. Then complete a
checkout and find `gfeature_tracking` with
`gfeature_event_name=checkout_completed`. Check that
`gfeature_flag_checkout_v2_variant` matches the exposure's `gfeature_variant`
and that `gfeature_event_value` matches the amount. To test intake before deploying a
published flag, [send the standalone demo's Actions to your RUM app](https://github.com/GuanceCloud/gfeature-web/tree/HEAD/telemetry-demo).

If no Actions appear, confirm that the app has recent View data and check
the browser network and RUM initialization. If View data exists, check the flag
key in `exposureFlags`, confirm the evaluation succeeded, and confirm that
your checkout handler called `trackCheckoutCompleted()`.
[Guance Web RUM troubleshooting](https://docs.guance.com/real-user-monitoring/web/faq/)

### Use a RUM SDK loaded by Beacon Rumable

[Beacon Rumable](https://docs.guance.com/beacon/rumable/) can initialize the Web
RUM SDK through Nginx or IIS. Set up Rumable with the same Web app parameters,
load its injected SDK before your GFeature entry point, and pass that initialized
client to the previous example instead of importing and initializing a second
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

The adapter writes the following fields to the Guance Web RUM SDK. The six
provider fields are set on the global RUM context and included in GFeature
Actions and reported evaluation errors.

| Global RUM field | Meaning |
| --- | --- |
| `gfeature_project` | Project configured in the SDK. Empty when omitted. |
| `gfeature_environment` | Flag environment, such as `production` |
| `gfeature_mode` | `local_snapshot` or `remote_ofrep` |
| `gfeature_provider_state` | `NOT_READY`, `READY`, `STALE`, or `STOPPING` |
| `gfeature_revision` | Numeric revision of the loaded configuration |
| `gfeature_snapshot_source` | `initial`, `cache`, `endpoint`, `remote`, or an empty string before a source is known |
| `gfeature_flag_<alias>_variant` | Last evaluated variant for a flag in `exposureFlags`. For example, the alias `checkout_v2` produces `gfeature_flag_checkout_v2_variant`. |

With `guanceRum.client` configured, the SDK sends one **evaluation Action**
(`gfeature_flag_evaluation`) for each final OpenFeature read, including repeated
reads of the same flag, flags outside `exposureFlags`, and errors. Each action
includes the provider fields above, `gfeature_flag_key`, `gfeature_outcome`
(`success` or `error`) and `gfeature_variant` (an empty string for an error
or a result without a variant). A MultiProvider reports the selected GFeature
result once. Reading the remote batch into the SDK cache emits no evaluation
action. An application calling an SDK getter to warm up its own cache counts
as a read. The SDK omits the targeting key, evaluation context and flag value.

**Exposure Action** defaults to `gfeature_flag_exposure`. Set
`exposureActionName` to customize the Action name.

| Action field | Meaning |
| --- | --- |
| `gfeature_flag_key` | Flag key, such as `checkout.v2` |
| `gfeature_flag_alias` | Alias from `exposureFlags`, such as `checkout_v2` |
| `gfeature_variant` | Returned variant, such as `on`. A result without a variant clears the flag's assignment and skips the exposure Action. |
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
MultiProvider, only the selected result counts as an exposure. When its children
share a RUM client, one tracking call produces one conversion for the paying
user when any child enables tracking. A payment uses assignments from the
paying client's domain, bound provider, and full evaluation context. If two
children use the same alias within the same connection scope, environment, and revision,
the payment uses the most recently evaluated variant for that alias. When
another child sends the RUM action, the action carries the assigning child's
project, environment, and revision. The SDK payment counter also uses the
assigning child's project. A single payment invokes the business tracking handler once
and increments the SDK counter once, including when both children use only OpenTelemetry.
Local `DEFAULT` and OFREP `STATIC` identify the
same default assignment for exposure deduplication.
An exposure served from stale data keeps its original evaluation reason, with
`gfeature_provider_state=STALE` marking the refresh failure.

**Business Action** defaults to `gfeature_tracking` when the application
calls `client.track()`. Set `trackingActionName` to customize the name or
`trackEvents: false` to turn off this RUM Action.

| Action field | Meaning |
| --- | --- |
| `gfeature_event_name` | Name passed to `client.track()`, such as `checkout_completed` |
| `gfeature_event_value` | Numeric value from the event details. Defaults to `0`. |
| `gfeature_attributes` | Object containing event attributes listed in `trackingAttributeKeys`. Included when at least one matching attribute is present. If the Action record contains JSON text such as `{"currency":"USD"}`, decode it to read the attributes. |
| `gfeature_flag_<alias>_variant` | Variant already evaluated for the subject being tracked. The adapter uses `null` to mask any page-level variant with no assignment for that subject. |

The adapter omits the targeting key, full evaluation context, and raw flag
values. RUM API failures are logged and flag evaluation continues.
`reportEvaluationErrors` is disabled by default and uses the RUM client's
`addError` API when enabled, attaching `gfeature_flag_key` with the six
provider fields. A failed evaluation clears the affected flag's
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
and group by `gfeature_flag_<alias>_variant` to attribute payments. The native
tracking counter records one call with its outcome. The RUM Action carries
the payment value and the user's assigned variants.

## Read your first flag

This example downloads the bundled mock's snapshot and evaluates `demo.enabled` in the browser.
Set `endpoint` to the HTTP origin where you started the mock.
For Guance, follow the [RUM integration](#observability-cloud-rum) above.

Start the [local mock center](docs/sdk-setup.md#start-the-local-mock) in a separate
terminal. Build the package from the repository root with Node.js 20.6+
and use Python 3 to serve the example:

```bash
npm ci
npm run build
mkdir -p .test-dist/quickstart
```

Save this as `.test-dist/quickstart/main.ts` in the SDK root:

```ts
import { OpenFeature } from '@openfeature/web-sdk';
import { GFeatureWebProvider, Mode } from '@cloudcare/gfeature-web';

const provider = new GFeatureWebProvider({
  endpoint: '<YOUR_LOCAL_MOCK_ORIGIN>',
  mode: Mode.LocalSnapshot,
  clientToken: 'local-example',
  applicationId: 'demo-web',
  project: 'demo',
  environment: 'development',
});

try {
  await OpenFeature.setContext({ targetingKey: 'user-42', plan: 'pro' });
  await OpenFeature.setProviderAndWait(provider);
  const result = OpenFeature.getClient().getBooleanDetails('demo.enabled', false);
  console.log(`${result.value} / ${result.variant} / ${result.reason}`);
} finally {
  await OpenFeature.close();
}
```

Bundle and serve the example from the same terminal:

```bash
npm exec -- esbuild .test-dist/quickstart/main.ts --bundle --format=esm --target=es2022 \
  --outfile=.test-dist/quickstart/main.js
printf '%s\n' '<!doctype html><meta charset="utf-8"><title>GFeature quickstart</title><script type="module" src="./main.js"></script>' \
  > .test-dist/quickstart/index.html
python3 -m http.server 8000 --bind 127.0.0.1 --directory .test-dist/quickstart
```

Open [the example](http://127.0.0.1:8000/) and check the browser console:

```text
true / on / TARGETING_MATCH
```

### Verify flag telemetry locally

The standalone demo shows RUM adapter calls on the page and local
diagnostics in the browser console. Stop the mock example's web server if it
is using port 8000. From the repository root, run:

```bash
npm ci
npm run demo:telemetry
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [the demo](http://127.0.0.1:8000/telemetry-demo/) and open DevTools → Console.
The demo reads a built-in flag twice. The page shows two `gfeature_flag_evaluation`
Actions and one `gfeature_flag_exposure`. Click the checkout button to see
`gfeature_tracking` with the assigned variant. [Demo walkthrough](https://github.com/GuanceCloud/gfeature-web/tree/HEAD/telemetry-demo)

## Local snapshot mode

Local snapshot mode is the SDK default. Use it with the bundled mock or a center that explicitly serves browser-safe snapshots. Kodo requires `Mode.RemoteOfrep` in browsers. The Provider verifies RFC 8785 JCS/SHA-256
on every full snapshot download and cache restore. SSE notifications trigger a
snapshot request, and polling with ETag remains the recovery path. Refresh and reconnect failures use
exponential backoff with jitter. Returning online or making the page visible
triggers a best-effort refresh.

### Browser storage and snapshot integrity

This example caches snapshots from the local mock. Only use browser snapshots
for rules and variants that every user of the application may inspect.

```ts
import { BrowserStorageCache, GFeatureWebProvider, Mode } from '@cloudcare/gfeature-web';

const provider = new GFeatureWebProvider({
  endpoint: '<YOUR_LOCAL_MOCK_ORIGIN>',
  mode: Mode.LocalSnapshot,
  project: 'demo',
  environment: 'development',
  clientToken: 'local-example',
  applicationId: 'demo-web',
  cache: new BrowserStorageCache(window.localStorage, 'demo', 'development'),
});
```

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

Use this mode for Guance DataWay browser integration. In your browser entry
point, supply your workspace settings and a Boolean flag published to the
client view. Use the active user’s stable ID as the targeting key in your application.
For a local run, use the same mock settings and bundling steps
as the [local example](#read-your-first-flag). Both examples print
`true / on / TARGETING_MATCH` against the bundled mock.

```ts
import { OpenFeature } from '@openfeature/web-sdk';
import {
  GFeatureWebProvider,
  Mode,
} from '@cloudcare/gfeature-web';

const provider = new GFeatureWebProvider({
  endpoint: '<YOUR_DATAWAY_BASE_URL>',
  clientToken: '<YOUR_WORKSPACE_CLIENT_TOKEN>',
  applicationId: '<YOUR_RUM_APP_ID>',
  environment: '<YOUR_ENVIRONMENT_KEY>',
  mode: Mode.RemoteOfrep,
});

try {
  await OpenFeature.setContext({ targetingKey: 'user-42', plan: 'pro' });
  await OpenFeature.setProviderAndWait(provider);
  const result = OpenFeature.getClient().getBooleanDetails('demo.enabled', false);
  console.log(`${result.value} / ${result.variant} / ${result.reason}`);
} finally {
  await OpenFeature.close();
}
```

For Kodo, supply the workspace Client Token, the published environment and a
registered RUM application ID. The SDK uses remote OFREP to read the client view.
Set the optional `project` to a name such as `checkout` or `growth-experiment`
to label telemetry. Kodo derives the workspace from the Client Token for both
named and unnamed connections. To target a flag by a business attribute, pass
that attribute separately in `OpenFeature.setContext()`.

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

Use the [remote example](#remote-ofrep-mode) with the same application ID as Guance RUM.
The SDK sends `X-Token` for authentication and `X-Application-Id` to identify
the browser application. Kodo evaluates the client view for the authenticated
workspace and environment after checking that the application belongs to the workspace. Guance RUM supplies the same application ID on
events through its own `applicationId` setting.
See the [DataWay setup](docs/sdk-setup.md#connect-through-guance-dataway).

When using the local mock, allow the application's origin:

```bash
go run ./cmd/gfeature-center \
  -seed center/seed.json \
  -listen :8080 \
  -client-token local-example \
  -cors-allowed-origins https://app.example.com
```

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
