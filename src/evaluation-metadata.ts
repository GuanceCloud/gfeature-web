const defaultMetricKeys = [
  'gfeature.flag_version', 'gfeature.snapshot_revision', 'gfeature.source', 'gfeature.rule_id',
];
const knownKeys = new Set([...defaultMetricKeys, 'gfeature.override', 'gfeature.prerequisite_flag',
  'gfeature.prerequisite_variant', 'gfeature.evaluation_reason', 'gfeature.snapshot_age_ms']);
const encoder = new TextEncoder();

export function metricMetadataKeys(extra: readonly string[] = []): ReadonlySet<string> {
  return new Set([...defaultMetricKeys, ...extra]);
}

function attributeName(key: string): string {
  if (knownKeys.has(key)) return key.replace('.', '_');
  let name = 'gfeature_meta_';
  for (const byte of encoder.encode(key)) {
    const literal = (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57);
    name += literal ? String.fromCharCode(byte) : '_' + byte.toString(16).padStart(2, '0');
  }
  return name;
}

export function metadataAttributes(metadata?: Readonly<Record<string, unknown>>, metricKeys?: ReadonlySet<string>) {
  const attributes: Record<string, boolean | number | string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) {
    if (metricKeys && !metricKeys.has(key)) continue;
    if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') continue;
    if (metricKeys && typeof value === 'string' && encoder.encode(value).length > 512) continue;
    attributes[attributeName(key)] = value;
  }
  return attributes;
}


// OpenFeature passes the provider metadata object to final hooks. Keep attribution
// local so an OFREP response or another provider cannot supply a fallback key.
export const localFallbackVariants = new WeakMap<object, string>();
