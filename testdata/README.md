# Cross-language conformance data

These JSON files are implementation-independent release contracts.

- `evaluator-v1/vectors.json` must produce the exact expected value, variant,
  reason, error code, and rule ID in every language.
- `integrity-v1/vector.json` must produce the exact checksum and Ed25519
  signature from the supplied deterministic test seed.
- `integrity-v1/cache-roundtrip.json` ensures cache serialization preserves the
  exact signed document, including explicit empty optional collections. Its
  cache names cover migration from the historical Go and Node fingerprints
  to their shared scope name and signed-payload fingerprint.

Language SDKs may add cases but must not edit existing expected results. A
semantic change requires a new evaluator, integrity, or vector format version.
The deterministic private seed is test data only and must never be used outside
tests.
