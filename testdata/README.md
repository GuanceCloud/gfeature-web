# Cross-language conformance data

These JSON files are implementation-independent release contracts.

- `evaluator-v1/vectors.json` must produce the exact expected value, variant,
  reason, error code, and rule ID in every language.
- `integrity-v1/vector.json` must produce the exact checksum and Ed25519
  signature from the supplied deterministic test seed in legacy offline tests.
- `snapshot-integrity/backend-checksum.json` exercises checksum-only Backend delivery.
- `datakit-metrics/delta.json` defines the direct writer’s delta counter and histogram expectations for the five server SDKs.
- `revision-v1/vector.json` covers revision ordering and content conflicts.
- `integrity-v1/cache-roundtrip.json` is the legacy signed input rejected by SDKs.
- `integrity-v1/checksum-roundtrip.json` exercises current cache serialization,
  including explicit empty optional collections. Its
  cache names cover migration from the historical Go and Node fingerprints
  to their shared scope name and canonical payload fingerprint.

Language SDKs may add cases but must not edit existing expected results. A
semantic change requires a new evaluator, integrity, or vector format version.
The deterministic private seed is test data only and must never be used outside
tests.

`evaluator-rollout/snapshot.json` and `evaluator-rollout/vectors.json` exercise nested condition
groups, current rollout percentages, fallthrough and override priority. Each SDK
checks the same local evaluation results and rejects the malformed rules in
`evaluator-rollout/invalid-rules.json`. In the monorepo, run an SDK test
command through `bash scripts/test-with-ofrep.sh <command>` so those cases also
run against the Go Mock Center's OFREP endpoint. Standalone SDK checkouts can use
`GFEATURE_TEST_OFREP_ENDPOINT` to point at a Mock Center seeded with the fixture.
The local-only vectors that omit `targetingKey` have corresponding HTTP 400
assertions in the Go OFREP test.
