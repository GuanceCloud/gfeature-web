# GFeature SDK setup

Run the examples from the SDK source that accompanies this guide. If you install
a published package, use the README distributed with that package.

## Upgrade from 0.8.0 to 1.0.0

1. Keep the previous application build and dependency lock for rollback. Upgrade the SDK using its README. Keep the endpoint, environment, credential scope, cache location and revision guard unchanged. The snapshot, evaluator and integrity versions stay at 1.
2. Continue using checksum-only snapshots. Omit the deprecated trust bundle, signature requirement and key rotation calls. Leave `GFEATURE_REQUIRE_SIGNED_SNAPSHOTS` unset. A signed document or enabled signature verification is rejected.
3. Compare a known flag and a missing flag in both local and remote mode on a small deployment. Check the default, branch, error code, exposure and payment attribution. In Node.js, compare final outcomes with Decision helpers. Ordinary MultiProvider reads can record multiple attempts.
4. In Web, switch users and replace one shared domain while reading from another. For Web and PHP, verify that an empty view recovers to Ready after an outage. Watch fallback rates, refresh errors and cache age before widening the rollout.

To roll back the SDK, redeploy the previous application and lockfile. Preserve
cache and revision checkpoints. If flag configuration must also be reverted,
publish the previous configuration as a new, higher revision. An older snapshot
can be rejected by the revision guard.

## Connect through Guance DataWay

Replace each placeholder, including the angle brackets, with your own value. For a server application, supply your site's DataWay base URL, a Client Token
for the workspace, and the environment key shown in Feature Flags. For Web,
use the browser SDK's RUM setup and its registered application ID.

```sh
export GFEATURE_ENDPOINT='<DATAWAY_URL>'
export GFEATURE_CLIENT_TOKEN='<CLIENT_TOKEN>'
export GFEATURE_ENVIRONMENT='<ENVIRONMENT_KEY>'
```

The server read programs take two more inputs. Copy a published Boolean flag's key from Feature Flags, and get the user's stable identifier from your application.

```sh
export FLAG_KEY='<FLAG_KEY>'
export TARGETING_KEY='<YOUR_TARGETING_KEY>'
```

Each server SDK README runs the read against the same flag with `GFEATURE_MODE=local_snapshot` or `GFEATURE_MODE=remote_ofrep`. Node.js uses native `fetch` and sends `X-GFeature-SDK: node` on DataWay runtime requests. Deploy Kodo support for this marker before upgrading Node.js. Web supplies its registered application ID and can use local snapshots or remote OFREP on Kodo deployments serving the client view. Set the browser's OpenFeature context before registering the provider.

Kodo derives the workspace from the Client Token. The optional `GFEATURE_PROJECT` (Web: `project`) adds a business name to telemetry. For a direct-center connection, use the project in that center's snapshot.

In local snapshot mode, the Provider verifies SHA-256 over RFC 8785 JCS JSON
with the top-level `integrity` field removed. The default configuration accepts
Backend snapshots with `algorithm: sha256`, `canonicalization: JCS`, and a
64-character lowercase hexadecimal `checksum`. Use the same endpoint and
credentials when restoring a scoped cache. An existing cache entry without a
checksum is ignored until a full verified download repopulates the cache.
The SDK accepts checksum-only delivery. Signed snapshots, nonempty trust bundles and attempts to enable Ed25519 verification are rejected.

Use the site's base URL for `GFEATURE_ENDPOINT` (Web: `endpoint`). The SDK
appends `/v1/gfeature/…` and sends the Client Token in `X-Token`.
For a new server-side telemetry exporter, follow the setup below. For the
browser RUM `site` setting, use the intake URL supplied by the RUM application.

With the server variables exported, check the published scope from the application host.
A successful health check returns `{"status":"ok"}`.

```sh
curl -fsS --get "${GFEATURE_ENDPOINT%/}/v1/gfeature/healthz" \
  -H "X-Token: $GFEATURE_CLIENT_TOKEN" \
  --data-urlencode "environment=$GFEATURE_ENVIRONMENT" \
  --data-urlencode 'to_headless=true'
```

### Target users by application version

When a published rule compares application versions, pass the current application's version as a string in the evaluation context. Use the exact attribute key configured in Studio. For a rule using `app.version`, the context looks like this (replace both placeholders):

```json
{"targetingKey": "<YOUR_TARGETING_KEY>", "app.version": "<APP_VERSION>"}
```

Use your usual flag read method. Since 0.5.0, SDKs evaluate six version comparisons locally: equal, unequal, earlier, earlier or equal, later, and later or equal. Remote evaluation requires a service running the updated evaluator. Missing or malformed context versions leave that condition unmatched, including “unequal”.

Version precedence follows Studio. Numeric core components are compared in order, with missing trailing components treated as zero (`1.2` equals `1.2.0`; `18.0.0.1` follows `18`). Pre-releases precede the corresponding final release, and build metadata after `+` has no effect on comparisons.

## Send telemetry to Guance

**Python without an agent.** The Python SDK includes a DataWay helper. Install
the `dataway` extra and use `dataway_metrics(load_config_from_env())` as shown
in the Python README. The helper builds the exporters from your flag connection settings.

**New OTel or Beacon setup.** Set the three [flag connection values](#connect-through-guance-dataway)
first. Then copy this block into the startup environment for the application
or agent that will export to DataWay. It uses the same gateway and token.
Install and start the exporters as shown in your language's README.

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT="${GFEATURE_ENDPOINT%/}/otel"
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_HEADERS="X-Token=${GFEATURE_CLIENT_TOKEN},To-Headless=true"
export OTEL_METRICS_EXPORTER=otlp OTEL_TRACES_EXPORTER=otlp OTEL_LOGS_EXPORTER=otlp
```

OTel appends `v1/metrics`, `v1/traces` and `v1/logs` to this base URL.
DataWay uses the HTTP headers to identify the workspace. Signal-specific endpoint
or header settings take precedence over the shared settings. When the flag
service is a local mock, use the real telemetry gateway and its own token for
the exporter. [OTLP exporter configuration](https://opentelemetry.io/docs/specs/otel/protocol/exporter/#endpoint-urls-for-otlphttp)

**Existing OTel setup.** Keep an agent's working DataWay OTLP configuration. For a runtime with multiple metric exporters, include `otlp` in `OTEL_METRICS_EXPORTER` and omit `none`. The PHP OTel SDK requires a single exporter, so use `otlp` there.
If your service configures its own metrics pipeline in code or sends to a
Collector, pass its configured `MeterProvider` to gFeature when registering the
flag provider. The application keeps control of the destination and credentials.

To verify delivery, evaluate a flag and look for `gfeature.evaluations` in the
`otel_service` measurement. When logs and traces are enabled and the span is
sampled, match the `gfeature.evaluate` log and span by trace ID and span ID.

### DataKit direct writes

Keep the DataWay logs and traces configuration above. Switch the gFeature metrics writer with:

```sh
export GFEATURE_METRICS_EXPORTER=datakit
export GFEATURE_DATAKIT_METRICS_ENDPOINT='http://127.0.0.1:9529/v1/write/metric'
```

DataKit receives JSON points with `measurement=otel_service` and uses its own workspace credentials. The OTLP metrics receiver uses its default `otel_service` measurement. Both retain the existing instrument names, including `gfeature.evaluations`.

In PHP direct mode, call the provider's `shutdown()` at request end. In a long-running worker, schedule `flushMetrics()` every second outside flag evaluation.

### Optional OTLP export settings

The exporter defaults are sufficient for a first flag read. For a test where
you want one-second metric windows and delta counts, set
`OTEL_METRIC_EXPORT_INTERVAL=1000` and
`OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`. To tune batch delays
for traces or logs, use `OTEL_BSP_SCHEDULE_DELAY` or `OTEL_BLRP_SCHEDULE_DELAY`
(milliseconds). These settings apply to the application's OTel exporter.

### Upgrade from dedicated gfeature measurements

Remove `metrics_measurement=gfeature` from old gFeature Resource configuration and remove only the scope-specific `set_measurement("gfeature")` rule from DataKit pipelines. Replace old per-signal Bearer headers so they do not override the shared DataWay headers. Keep other application attributes. Change dashboards and alerts to `otel_service` for upgraded instances and query the legacy measurement for historical data.

### Query evaluations, errors and latency

In Guance Metrics, select the test run's time range and the `otel_service` measurement.
For a dedicated DataWay run, replace `<SERVICE_NAME>` with its `service.name`
(stored as `service_name`). For a direct writer with `OTEL_SERVICE_NAME` set, use
the `service` tag instead. If the writer has no service name, filter on its
`service_instance_id` or on environment, mode and flag.

```text
M::`otel_service`:(SUM(`gfeature.evaluations`),SUM(`gfeature.evaluation.duration_count`),SUM(`gfeature.evaluation.duration_sum`)) { `service_name` = '<SERVICE_NAME>', `gfeature_outcome` IN ['success','error'] } BY `gfeature_mode`, `gfeature_outcome`
```

Use delta temporality for this query. For example, three successful reads in one
window, two in the next and one missing flag should give five successful evaluations
and one error, with five and one latency samples respectively. Filter by
`gfeature_error_code` to investigate a cause such as `FLAG_NOT_FOUND`.
Compute mean latency in milliseconds as the sum of `gfeature.evaluation.duration_sum`
divided by the sum of `gfeature.evaluation.duration_count` for the same group when its count is positive.
For cumulative OTLP samples, calculate per-series increases before summing across windows.

### Server SDK instruments

| Signal | Counter | Duration histogram (ms) | What a count represents |
| --- | --- | --- | --- |
| Flag evaluation | `gfeature.evaluations` | `gfeature.evaluation.duration` | One executed read, including errors |
| Snapshot refresh | `gfeature.snapshot.refreshes` | `gfeature.snapshot.refresh.duration` | One refresh attempt |
| Center health check | `gfeature.center.health_checks` | `gfeature.center.health_check.duration` | One health check attempt |
| SSE connection | `gfeature.sse.connections` | — | One connection attempt |
| SSE event | `gfeature.sse.events` | — | One observed event, grouped by event type |
| OpenFeature hook | `gfeature.hook.invocations` | — | One invocation of a hook stage |
| Application tracking | `gfeature.tracking.events` | — | One tracking event processed by the SDK |

A successful evaluation increments `gfeature.evaluations` by one regardless of the flag value.
Errors use the same counter with `gfeature_outcome=error`. Latency is measured once per executed read.
The following instrumentation scopes identify the five server SDKs.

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
the configured server metrics writer for server-side counts. Applications that export OpenTelemetry
traces can also inspect individual evaluations in APM.

### Failed evaluations

Failed evaluations count once and retain the error outcome. The caller receives the default value supplied to its OpenFeature call. For a boolean default, its value appears in DQL as `gfeature_fallback_boolean`, including `false`. When the snapshot for this evaluation has exactly one variant matching the fallback value and type, the SDK also reports its key as `gfeature_fallback_variant`. Arbitrary string and object defaults are omitted from telemetry.

For OFREP, the request carries the evaluation context. The caller records the fallback locally. When a matching flag response supplies a release such as `R5`, a dashboard can match the boolean against that release's published variants. Keep an unmatched boolean in its own bucket and group errors without either field as unknown. Existing data can lack both fields.

### Business branches

Use a decision when the application switches on variant names. The SDK performs one OpenFeature client read. On success, `branchKey` is the selected variant and `branchSource` is `evaluation`. Successful reads without a variant have no branch. On failure, `value` is the supplied default, `variant` is absent, and the error code and message remain available.

On failure a nonempty caller branch takes precedence (`caller`). Without one, local mode can return a unique match for the default in the snapshot used for this read (`snapshot`). Multiple matches, hidden flags and remote failures leave the branch absent (`none`). A caller branch can name an application route even when the service is offline. It is never sent to OFREP. Use the original variant and a successful status for exposure and payment attribution.

| SDK | Example Boolean decision |
| --- | --- |
| Go | `d, err := gfeature.BooleanDecision(ctx, client, key, gfeature.DecisionDefault[bool]{Value: false, Branch: "control"}, user)` |
| Java | `var d = Decision.getBooleanDecision(client, key, new Decision.Default<>(false, "control"), user);` |
| Node.js | `const d = await getBooleanDecision(client, key, { value: false, branch: "control" }, user);` |
| Python | `d = get_boolean_decision(client, key, False, user, branch="control")` |
| PHP | `$d = Decision::getBooleanDecision($client, $key, false, $user, branch: 'control');` |
| Web | `const d = getBooleanDecision(client, key, { value: false, branch: "control" });` |

The same API covers strings, numbers and structured values. Omit the branch to use snapshot matching alone. In Go, check `err` and then read `d.BranchKey` for the fallback path. In Web, set the evaluation context on the client domain before reading. Existing OpenFeature value and details APIs retain their behavior.

### Evaluation metadata

SDK 0.6.0 exports metadata from the individual evaluation result.
`gfeature_flag_version` identifies the flag release (for example `R4`).
`gfeature_snapshot_revision` identifies the environment snapshot or remote batch that supplied the result (for example `142`).
If an evaluation has no version metadata, its event omits those fields, even when the provider has since loaded a newer revision.
The OpenFeature result continues to use the original dotted keys.

Evaluation spans, server evaluation logs, and Web RUM evaluation/exposure Actions include scalar result metadata.
Known keys such as `gfeature.rule_id` become `gfeature_rule_id`. Custom keys use `gfeature_meta_` followed by the original key with each byte outside ASCII `a-z0-9` encoded as an underscore and two lowercase hex digits. For example `owner` becomes `gfeature_meta_owner`, `a.b` becomes `gfeature_meta_a_2eb`, and `a_b` becomes `gfeature_meta_a_5fb`.
An exposure reserves `gfeature_rule_id` for an eligible matched rule. A flag-defined rule ID on a default result is preserved as `gfeature_meta_gfeature_2erule_5fid` on that exposure.

The evaluation counter and duration histogram use these four original metadata keys by default.
`gfeature.flag_version`, `gfeature.snapshot_revision`, `gfeature.source`, and `gfeature.rule_id`.
To add dimensions, pass original keys in the telemetry configuration using
Go `MetricMetadataKeys`, Python `metric_metadata_keys`, Java/Node/PHP/Web `metricMetadataKeys`.
For example `["owner"]` enables the `gfeature_meta_owner` metric tag. Keep high-cardinality fields such as `gfeature.snapshot_age_ms` on individual events unless you need a series per value. Metadata string values over 512 UTF-8 bytes are omitted from metric dimensions so other dimensions and counts still reach the writer. Application/exporter limits on individual events still apply.

When upgrading from 0.5.0 to 0.6.0, migrate dashboards, alerts and Collector processors that read snapshot revision.

| Signal | 0.5.0 | 0.6.0 |
| --- | --- | --- |
| Web RUM | `gfeature_revision` in global context | `gfeature_snapshot_revision` on evaluation and exposure Actions and reported evaluation errors when present in the result. Tracking Actions carry the revision of their provider context. |
| Go raw OTLP evaluation span | `gfeature.snapshot_revision` | `gfeature_snapshot_revision` |

Across a rolling upgrade, read the appropriate field for each SDK version. The 0.6.0 SDK omits the revision when the evaluation result supplies none.

To count delta evaluations by flag release and snapshot, select the time range in Guance and run this query.

```dql
M::otel_service:(SUM(`gfeature.evaluations`)) {
  `feature_flag_key` = '<FLAG_KEY>', `__temporality` = 'delta'
} BY `gfeature_flag_version`, `gfeature_snapshot_revision`
```

| Question | Guance signal | Fields to use |
| --- | --- | --- |
| Which variant did the SDK return? | APM span with `resource=gfeature.evaluate` | `feature_flag_key`, `feature_flag_result_variant`, `feature_flag_result_reason`, `gfeature_mode` |
| How often was each group evaluated? | Server measurement `otel_service`, field `gfeature.evaluations` | Filter by `gfeature_environment`, flag key and `gfeature_outcome=success`. Add a `gfeature_project` filter only for an explicitly configured SDK business name. A business `context.project` is not automatically exported as this tag. Group by `feature_flag_result_variant`. Repeated evaluations by the same user each count. |
| How often did a Web client read a flag? | RUM Action with `action_name=gfeature_flag_evaluation` | Count Actions by `gfeature_flag_key` and `gfeature_variant`. Filter on `gfeature_outcome=success` for successful reads. |
| Which Web exposures were recorded? | RUM Action with `action_name=gfeature_flag_exposure` | Filter by `app_id` and `gfeature_flag_key`. Group by `gfeature_variant`. Use `gfeature_snapshot_revision`, `gfeature_reason`, and `gfeature_rule_id` to select the experiment. The Web adapter deduplicates exposures. |
| How many payment calls succeeded? | Server measurement `otel_service`, field `gfeature.tracking.events` | Filter by `gfeature_tracking_name` (the name passed to `track`) and `gfeature_outcome=success`. Each successful call adds one, regardless of payment amount. |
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
for each assigned, allowlisted flag alias in the form `gfeature_flag_<alias>_variant`.

## Start the local mock

The Go SDK includes a development center and a seed snapshot. From the Go SDK source directory, choose a local test token and start the center:

```sh
export GFEATURE_CLIENT_TOKEN='<CLIENT_TOKEN>'
go run ./cmd/gfeature-center -seed center/seed.json -listen 127.0.0.1:8080 \
  -client-token "$GFEATURE_CLIENT_TOKEN"
```

In the application's shell, use `http://127.0.0.1:8080` as the flag endpoint and the same local token. Take the environment and a Boolean Flag Key from the seed file and supply your own targeting key. For OTLP delivery, configure a separate telemetry receiver.
