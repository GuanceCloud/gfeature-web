# GFeature SDK setup

## Start the local mock

The Go repository includes the development configuration service and a sample snapshot.
From a clone of [gfeature-go](https://github.com/GuanceCloud/gfeature-go), run the following with Go 1.25 or later.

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
