# GFeature SDK setup

## Start the local mock

The Go repository includes the development configuration service and a sample snapshot.
From a clone of [gfeature-go](https://github.com/GuanceCloud/gfeature-go), run the following with Go 1.26 or later.

```sh
go run ./cmd/gfeature-center -seed center/seed.json -listen 127.0.0.1:8080 \
  -client-token local-example -cors-allowed-origins http://127.0.0.1:8000
```

For the server SDK examples, export the following in the application shell.

```sh
export GFEATURE_ENDPOINT=http://127.0.0.1:8080
export GFEATURE_CLIENT_TOKEN=local-example
export GFEATURE_PROJECT=demo
export GFEATURE_ENVIRONMENT=development
```

## Connect through Guance DataWay

Set the endpoint to the DataWay site URL and use the workspace Client Token, project
and environment of the published flags. The Web SDK also takes the RUM application
ID to associate flag data with its RUM application.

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

Follow the integration guide for your SDK. Server applications export OpenTelemetry
metrics and traces to DataKit. Browser applications associate exposures and actions
with their Guance RUM session.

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

| Question | Guance signal | Fields to use |
| --- | --- | --- |
| Which variant did the SDK return? | APM span with `resource=gfeature.evaluate` | `feature_flag_key`, `feature_flag_result_variant`, `feature_flag_result_reason`, `gfeature_mode` |
| How often was each group evaluated? | `otel_service` metric `gfeature.evaluations` | Filter by `gfeature_project`, `gfeature_environment`, flag key and `gfeature_outcome=success`. Group by `feature_flag_result_variant`. Repeated evaluations by the same user each count. |
| Which Web exposures were recorded? | RUM Action with `action_name=gfeature_flag_exposure` | Filter by `app_id` and `gfeature_flag_key`. Group by `gfeature_variant`. Use `gfeature_revision`, `gfeature_reason`, and `gfeature_rule_id` to select the experiment. The Web adapter deduplicates exposures. |
| How many payment calls succeeded? | `otel_service` metric `gfeature.tracking.events` | Filter by `gfeature_tracking_name` (the name passed to `track`) and `gfeature_outcome=success`. Each successful call adds one, regardless of payment amount. |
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
