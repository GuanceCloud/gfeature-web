# GFeature SDK setup

GFeature SDK stable releases start at `0.3.0`, inclusive. Subsequent public releases use plain `X.Y.Z` versions.

## Start the local mock

The Go repository includes the development configuration service and a sample snapshot.
From a clone of [gfeature-go](https://github.com/GuanceCloud/gfeature-go), run the following with Go 1.26 or later.

```sh
go run ./cmd/gfeature-center -seed center/seed.json -listen 127.0.0.1:8080 \
  -client-token local-example -cors-allowed-origins http://127.0.0.1:8000
```

For the server SDK examples, replace the origin placeholder with the HTTP origin
of your running mock and export the values in the application shell.

```sh
export GFEATURE_ENDPOINT='<YOUR_LOCAL_MOCK_ORIGIN>'
export GFEATURE_CLIENT_TOKEN=local-example
export GFEATURE_PROJECT=demo
export GFEATURE_ENVIRONMENT=development
```

## Connect through Guance DataWay

Supply the DataWay base URL for your workspace through the application's
configuration. Set the project to the workspace UUID and the environment to
the published environment key. Server examples use the workspace Client Token.
Browser applications use the workspace Client Token and the RUM application
ID with `Mode.RemoteOfrep` to evaluate the client view.

```sh
export GFEATURE_ENDPOINT='<YOUR_DATAWAY_BASE_URL>'
export GFEATURE_CLIENT_TOKEN='<YOUR_WORKSPACE_CLIENT_TOKEN>'
export GFEATURE_PROJECT='<YOUR_WORKSPACE_UUID>'
export GFEATURE_ENVIRONMENT='<YOUR_ENVIRONMENT_KEY>'
```

Each server SDK's README runs the same flag read with `GFEATURE_MODE=local_snapshot`
and `GFEATURE_MODE=remote_ofrep`. The Web README shows the corresponding browser
configurations and sets the OpenFeature context before registration.

In local snapshot mode, the Provider verifies SHA-256 over RFC 8785 JCS JSON
with the top-level `integrity` field removed. The default configuration accepts
Backend snapshots with `algorithm: sha256`, `canonicalization: JCS`, and a
64-character lowercase hexadecimal `checksum`. Use the same endpoint and
credentials when restoring a scoped cache. An existing cache entry without a
checksum is ignored until a full verified download repopulates the cache.
The SDK accepts checksum-only delivery. Signed snapshots, nonempty trust bundles and attempts to enable Ed25519 verification are rejected.

Use the site's base URL for `GFEATURE_ENDPOINT` (Web: `endpoint`). The SDK
appends `/v1/gfeature/…` and sends the Client Token in `X-Token`.
Use the DataKit OTLP receiver for `OTEL_EXPORTER_OTLP_ENDPOINT` and the RUM
application's intake URL for the browser RUM `site` setting.

With the server variables exported, check the published scope from the application host.
The local mock returns `{"status":"ok"}` for `demo/development`.

```sh
curl -fsS --get "${GFEATURE_ENDPOINT%/}/v1/gfeature/healthz" \
  -H "X-Token: $GFEATURE_CLIENT_TOKEN" \
  --data-urlencode "project=$GFEATURE_PROJECT" \
  --data-urlencode "environment=$GFEATURE_ENVIRONMENT" \
  --data-urlencode 'to_headless=true'
```

## Send telemetry to Guance

For local snapshot and remote OFREP evaluation, five server SDKs can send
their seven counters and three duration histograms directly to DataKit:

```sh
export GFEATURE_METRICS_EXPORTER=datakit
export GFEATURE_DATAKIT_METRICS_ENDPOINT='<YOUR_DATAKIT_BASE_URL>/v1/write/metric'
export OTEL_SERVICE_NAME='<YOUR_SERVICE_NAME>'
```

Select the **gfeature** measurement and sum the interval deltas over the query
window. Group by `service`, `service_instance_id` (host and process ID), or
the existing flag and variant tags. Histograms use milliseconds and upper bounds
1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000 and +Inf. Each interval holds up to
128 instrument/label combinations per provider. Additional series and observations
with a label over 512 UTF-8 bytes are dropped. A failed HTTP write drops its
batch. An ambiguous response is never replayed.

The default `otel` exporter keeps the application's metric provider. DataKit's
default OTLP mapping writes to **otel_service**. Switch dashboards and alerts at
cutover. Earlier data stays in its original measurement. To roll back, select
`otel` and restore the dashboard selection. Traces in either mode use the
application's tracer. Web keeps its own OTLP metrics and Guance RUM actions.

[Go](https://github.com/GuanceCloud/gfeature-go) ·
[Node.js](https://github.com/GuanceCloud/gfeature-node) ·
[Python](https://github.com/GuanceCloud/gfeature-python) ·
[Java](https://github.com/GuanceCloud/gfeature-java) ·
[PHP](https://github.com/GuanceCloud/gfeature-php) ·
[Web](https://github.com/GuanceCloud/gfeature-web)

## A/B reporting fields

All six SDKs can export OpenTelemetry metrics and traces. Web can additionally
send exposure and business Actions to its RUM application. The following names
use DataKit's default OTLP mapping and the default Web Action names.

Successful Go evaluation spans also include `gfeature_snapshot_revision` after
DataKit mapping. It records the revision actually used for that evaluation;
failed resolutions have no revision attribute. GFeature does not currently
post an `sdk_observed` event to Backend or Kodo.

| Question | Guance signal | Fields to use |
| --- | --- | --- |
| Which variant did the SDK return? | APM span with `resource=gfeature.evaluate` | `feature_flag_key`, `feature_flag_result_variant`, `feature_flag_result_reason`, `gfeature_mode` |
| How often was each group evaluated? | `gfeature` (server direct) or `otel_service` (OTLP), field `gfeature.evaluations` | Filter by `gfeature_project`, `gfeature_environment`, flag key and `gfeature_outcome=success`. Group by `feature_flag_result_variant`. Repeated evaluations by the same user each count. |
| Which Web exposures were recorded? | RUM Action with `action_name=gfeature_flag_exposure` | Filter by `app_id` and `gfeature_flag_key`. Group by `gfeature_variant`. Use `gfeature_revision`, `gfeature_reason`, and `gfeature_rule_id` to select the experiment. The Web adapter deduplicates exposures. |
| How many payment calls succeeded? | `gfeature` (server direct) or `otel_service` (OTLP), field `gfeature.tracking.events` | Filter by `gfeature_tracking_name` (the name passed to `track`) and `gfeature_outcome=success`. Each successful call adds one, regardless of payment amount. |
| Which Web group gets a payment? | RUM Action with `action_name=gfeature_tracking` | Filter by `gfeature_event_name`. Group by `gfeature_flag_<alias>_variant`. Use `gfeature_event_value` for the numeric value passed to `track`. |

Use a stable `targetingKey` per user for percentage rollouts. To attribute a
payment, keep the variant the user actually saw. Changing weights can change
the variant returned on a later evaluation. On Web, read the flag and call
`track` through the same domain client. If the application retries a payment
notification, deduplicate it by order or payment ID before calling `track`.

The native tracking counter carries project, environment, mode, provider name,
tracking name, and outcome, plus `app_id` on Web when configured. For
server-side payment attribution or revenue, record the evaluated variant and
amount in the application's business event through its tracking handler.
Server applications that need unique exposure counts can emit an exposure
event keyed by subject, experiment, and assignment. When computing a total
from cumulative OTLP counters, aggregate the increase of each series over
the selected time window.

DataKit maps the OTLP attribute `feature_flag.result.variant` to
`feature_flag_result_variant`. Metric names retain their dots. A RUM
exposure uses `gfeature_variant`, while its subsequent payment has a field
for each assigned, allowlisted flag alias, such as `gfeature_flag_checkout_variant`.
