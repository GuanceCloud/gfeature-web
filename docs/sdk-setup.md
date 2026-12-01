# GFeature SDK setup

Run the examples from the SDK source that accompanies this guide. If you install
a published package, use the README distributed with that package.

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

Use your site's DataWay endpoint with `/v1/gfeature` forwarding enabled,
a workspace Client Token and the published environment. Web also requires a
registered RUM application ID and uses remote OFREP with Kodo.

```sh
export GFEATURE_ENDPOINT='<YOUR_DATAWAY_BASE_URL>'
export GFEATURE_CLIENT_TOKEN='<YOUR_WORKSPACE_CLIENT_TOKEN>'
export GFEATURE_ENVIRONMENT='<YOUR_ENVIRONMENT_KEY>'
# export GFEATURE_PROJECT=checkout  # Optional business name.
```

Kodo derives the workspace from the token. `GFEATURE_PROJECT` (Web: `project`)
is a name the application chooses. For example, a team can use `checkout`
for a project, or `growth-experiment` for a set of flags. The SDK reports
the configured name as `gfeature.project`. Kodo accepts requests that omit
the name and checks the format when supplied. Both settings read the same
workspace and view for the same token, environment and client type.

For a direct-center connection, use the project in that center’s snapshot.
The bundled mock uses `demo`.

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
A successful health check returns `{"status":"ok"}`.

```sh
curl -fsS --get "${GFEATURE_ENDPOINT%/}/v1/gfeature/healthz" \
  -H "X-Token: $GFEATURE_CLIENT_TOKEN" \
  --data-urlencode "environment=$GFEATURE_ENVIRONMENT" \
  --data-urlencode 'to_headless=true'
```

## Send telemetry to Guance

The five server SDKs use the application’s OpenTelemetry meter by default.
To write metrics directly to DataKit in local snapshot or remote OFREP mode,
set the exporter and the HTTP write URL before starting the application.

```sh
export GFEATURE_METRICS_EXPORTER=datakit
export GFEATURE_DATAKIT_METRICS_ENDPOINT='<YOUR_DATAKIT_BASE_URL>/v1/write/metric'
# export OTEL_SERVICE_NAME=checkout-api  # Optional service label for filtering metrics.
```

`OTEL_SERVICE_NAME` is optional. When it is unset or empty, metrics still go to
`gfeature` and the writer omits the `service` tag. Set it to your application's
service name to filter by service.

Select the **gfeature** measurement and sum the interval deltas over the query
window. Group by `service_instance_id` (host and process ID) or
the existing flag and variant tags. Histograms use milliseconds and upper bounds
1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000 and +Inf. Each interval holds up to
128 instrument/label combinations per provider. Additional series and observations
with a label over 512 UTF-8 bytes are dropped. A failed HTTP write drops its
batch. An ambiguous response is never replayed.

The evaluation counter is `gfeature.evaluations`. The duration histogram writes
`gfeature.evaluation.duration_count`, `_sum`, `_min`, `_max` and `_bucket`
under the same prefix. Group by `scope_name` and `gfeature_mode` to compare SDKs
and evaluation modes. The direct writer sets the following scope names.

| SDK | `scope_name` |
| --- | --- |
| Go | `github.com/GuanceCloud/gfeature-go/pkg/gfeature` |
| Java | `io.gfeature.sdk` |
| Node.js | `gfeature-node` |
| PHP | `gfeature-php` |
| Python | `gfeature-python` |

Traces use the application's OpenTelemetry tracer.
For Web evaluation counts, exposures and payments, initialize Guance RUM. Browser OTLP export is optional.

[Go](https://github.com/GuanceCloud/gfeature-go) ·
[Node.js](https://github.com/GuanceCloud/gfeature-node) ·
[Python](https://github.com/GuanceCloud/gfeature-python) ·
[Java](https://github.com/GuanceCloud/gfeature-java) ·
[PHP](https://github.com/GuanceCloud/gfeature-php) ·
[Web](https://github.com/GuanceCloud/gfeature-web)

## A/B reporting fields

Use RUM Actions for browser flag reads, exposures and business events. Use
DataKit metrics for server-side counts. Applications that export OpenTelemetry
traces can also inspect individual evaluations in APM.

Successful Go evaluation spans also include `gfeature_snapshot_revision` after
DataKit mapping. It records the revision actually used for that evaluation;
failed resolutions have no revision attribute. GFeature does not currently
post an `sdk_observed` event to Backend or Kodo.

| Question | Guance signal | Fields to use |
| --- | --- | --- |
| Which variant did the SDK return? | APM span with `resource=gfeature.evaluate` | `feature_flag_key`, `feature_flag_result_variant`, `feature_flag_result_reason`, `gfeature_mode` |
| How often was each group evaluated? | Server DataKit measurement `gfeature`, field `gfeature.evaluations` | Filter by `gfeature_environment`, flag key and `gfeature_outcome=success`. Add a `gfeature_project` filter only for an explicitly configured SDK business name. A business `context.project` is not automatically exported as this tag. Group by `feature_flag_result_variant`. Repeated evaluations by the same user each count. |
| How often did a Web client read a flag? | RUM Action with `action_name=gfeature_flag_evaluation` | Count Actions by `gfeature_flag_key` and `gfeature_variant`. Filter on `gfeature_outcome=success` for successful reads. |
| Which Web exposures were recorded? | RUM Action with `action_name=gfeature_flag_exposure` | Filter by `app_id` and `gfeature_flag_key`. Group by `gfeature_variant`. Use `gfeature_revision`, `gfeature_reason`, and `gfeature_rule_id` to select the experiment. The Web adapter deduplicates exposures. |
| How many payment calls succeeded? | Server DataKit measurement `gfeature`, field `gfeature.tracking.events` | Filter by `gfeature_tracking_name` (the name passed to `track`) and `gfeature_outcome=success`. Each successful call adds one, regardless of payment amount. |
| Which Web group gets a payment? | RUM Action with `action_name=gfeature_tracking` | Filter by `gfeature_event_name`. Group by `gfeature_flag_<alias>_variant`. Use `gfeature_event_value` for the numeric value passed to `track`. |

Use a stable `targetingKey` per user for percentage rollouts. To attribute a
payment, keep the variant the user actually saw. Changing weights can change
the variant returned on a later evaluation. On Web, read the flag and call
`track` through the same domain client. If the application retries a payment
notification, deduplicate it by order or payment ID before calling `track`.

The native tracking counter carries the SDK connection’s project (empty when omitted), environment, mode, provider name,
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
