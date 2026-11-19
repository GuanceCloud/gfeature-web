import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { canonicalPayload, evaluate, resolveConfig, Snapshot } from '../src/index.js';
import { changedFlagKeys } from '../src/revision.js';
import { hex } from '../src/encoding.js';
import { sha256 } from '../src/sha256.js';
import type { JsonObject } from '../src/types.js';

installWebCrypto();
const ROOT = new URL('../../', import.meta.url);

test('shared evaluator v1 vectors', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const snapshot = new Snapshot(vectors.snapshot as JsonObject);
  for (const entry of vectors.cases as JsonObject[]) {
    const expected = entry.expected as JsonObject;
    const result = snapshot.evaluate(String(entry.flagKey), entry.defaultValue!, entry.context as JsonObject, new Date(String(entry.now)));
    assert.deepEqual(result.value, expected.value, String(entry.name));
    assert.equal(result.variant, expected.variant, String(entry.name));
    assert.equal(result.reason, expected.reason, String(entry.name));
    assert.equal(result.errorCode, expected.errorCode, String(entry.name));
    assert.equal(result.metadata['gfeature.rule_id'], expected.ruleId, String(entry.name));
  }
});

test('shared prerequisite DAG is memoized once per top-level evaluation', () => {
  const flags: JsonObject = {};
  for (let level = 30; level >= 0; level--) {
    for (const side of ['left', 'right']) {
      const key = `level-${level}-${side}`;
      flags[key] = {
        key,
        type: 'boolean',
        enabled: true,
        offVariant: 'on',
        variants: { on: true },
        ...(level < 30 ? { prerequisites: [
          { flagKey: `level-${level + 1}-left`, variant: 'on' },
          { flagKey: `level-${level + 1}-right`, variant: 'on' },
        ] } : {}),
      };
    }
  }
  let reads = 0;
  const guardedFlags = new Proxy(flags, {
    get(target, key, receiver) {
      if (++reads > 1_000) throw new Error('shared prerequisite DAG was evaluated repeatedly');
      return Reflect.get(target, key, receiver);
    },
  });
  const source = { revision: 1, flags: guardedFlags } as JsonObject;
  assert.equal(evaluate(source, 'level-0-left', false).value, true);
  assert(reads < 1_000);

  flags['level-1-left'] = {
    key: 'level-1-left', type: 'boolean', enabled: false,
    offVariant: 'off', variants: { on: true, off: false },
  };
  assert.equal(evaluate(source, 'level-0-left', false).reason, 'PREREQUISITE_FAILED');
});

test('repeated segment rules reuse one match result', () => {
  let reads = 0;
  const segment = new Proxy({
    key: 'expensive', included: [], excluded: [],
    conditions: [{ attribute: 'plan', operator: 'equals', value: 'never' }],
  }, {
    get(target, key, receiver) {
      if (++reads > 20) throw new Error('segment was matched once per rule');
      return Reflect.get(target, key, receiver);
    },
  });
  const rules = Array.from({ length: 1_000 }, (_, index) => ({
    id: `rule-${index}`, segment: 'expensive', serve: { variant: 'on' },
  }));
  const source = {
    revision: 1,
    segments: { expensive: segment },
    flags: { target: {
      key: 'target', type: 'boolean', enabled: true, offVariant: 'off',
      variants: { on: true, off: false }, rules,
    } },
  } as unknown as JsonObject;
  assert.equal(evaluate(source, 'target', false, { plan: 'actual' }).value, false);
  assert(reads < 20);
});

test('shared JSON graph budget protects programmatic snapshot object values', () => {
  const source = snapshotWithObjectValue(sharedJsonGraph());
  assert.throws(() => new Snapshot(source), /exceeds JSON graph work budget 100000/);
  assert.throws(() => resolveConfig({
    project: 'budget', environment: 'test', initialSnapshot: source,
  }), /exceeds JSON graph work budget 100000/);
  assert.throws(() => canonicalPayload(source), /exceeds JSON graph work budget 100000/);
});

test('shared integrity v1 vector verifies checksum and Ed25519 signature', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/integrity-v1/vector.json', ROOT), 'utf8')) as JsonObject;
  const source = structuredClone(vector.snapshot as JsonObject);
  assert.equal(hex(sha256(canonicalPayload(source))), vector.expectedChecksum);
  source.integrity = {
    algorithm: 'sha256',
    canonicalization: 'JCS',
    checksum: String(vector.expectedChecksum),
    keyId: String(vector.keyId),
    signatureAlgorithm: 'ed25519',
    signature: String(vector.expectedSignature),
  };
  const seed = Buffer.from(String(vector.seedBase64), 'base64');
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(publicDer.subarray(publicDer.length - 32));
  await new Snapshot(source).verify({ [String(vector.keyId)]: publicKey }, true);

  const tampered = structuredClone(source);
  ((tampered.flags as JsonObject).enabled as JsonObject).enabled = false;
  await assert.rejects(new Snapshot(tampered).verify({ [String(vector.keyId)]: publicKey }, true), /checksum mismatch/);
});

test('signed snapshot cache serialization preserves original document', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/integrity-v1/cache-roundtrip.json', ROOT), 'utf8')) as JsonObject;
  const publicKey = new Uint8Array(Buffer.from(String(vector.publicKeyBase64), 'base64'));
  const trusted = { [String(vector.keyId)]: publicKey };
  const source = new Snapshot(vector.snapshot as JsonObject);
  await source.verify(trusted, true);
  const payload = source.toJson();
  const serialized = JSON.parse(payload) as JsonObject;
  assert.deepEqual(serialized.segments, {});
  assert.deepEqual(((serialized.flags as JsonObject).enabled as JsonObject).rules, []);
  await Snapshot.fromJson(payload).verify(trusted, true);
});

test('shared revision v1 vector', async () => {
  const vector = JSON.parse(await readFile(new URL('testdata/revision-v1/vector.json', ROOT), 'utf8')) as JsonObject;
  const current = new Snapshot(vector.current as JsonObject);
  const next = new Snapshot(vector.next as JsonObject);
  assert.deepEqual(changedFlagKeys(current, next), vector.expectedChanged);
});

test('malformed scalar types are rejected', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const source = (): JsonObject => structuredClone(vectors.snapshot as JsonObject);
  const revision = source(); revision.revision = '42';
  assert.throws(() => new Snapshot(revision), /revision/);
  const unsafeRevision = source(); unsafeRevision.revision = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => new Snapshot(unsafeRevision), /revision/);
  const enabled = source(); ((enabled.flags as JsonObject).rollout as JsonObject).enabled = 'true';
  assert.throws(() => new Snapshot(enabled), /enabled/);
  const generated = source(); generated.generatedAt = 1;
  assert.throws(() => new Snapshot(generated), /generated at/);
  const invalidDate = source(); invalidDate.generatedAt = '2026-02-30T00:00:00Z';
  assert.throws(() => new Snapshot(invalidDate), /generated at/);
  const future = source(); future.generatedAt = new Date(Date.now() + 10 * 60_000).toISOString();
  assert.throws(() => new Snapshot(future), /too far in the future/);
  const signedWithoutTime = source(); signedWithoutTime.integrity = { signature: 'AA==' };
  assert.throws(() => new Snapshot(signedWithoutTime), /signed snapshot requires generated at/);
  const unsafeNumber = source();
  ((((unsafeNumber.flags as JsonObject).disabled as JsonObject).variants as JsonObject).one) = Number.MAX_SAFE_INTEGER + 1;
  assert.throws(() => new Snapshot(unsafeNumber), /variant/);
  const nonFinite = source();
  ((((nonFinite.flags as JsonObject).disabled as JsonObject).variants as JsonObject).one) = Number.NaN;
  assert.throws(() => new Snapshot(nonFinite), /variant/);
  const invalidUnicode = source(); invalidUnicode.project = '\uD800';
  assert.throws(() => new Snapshot(invalidUnicode), /invalid Unicode/);
});

test('unknown and duplicate fields are rejected', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const unknown = structuredClone(vectors.snapshot as JsonObject); unknown.unknown = true;
  assert.throws(() => new Snapshot(unknown), /unknown field/);
  const payload = JSON.stringify(vectors.snapshot).replace('"project":"conformance"', '"project":"other","project":"conformance"');
  assert.throws(() => Snapshot.fromJson(payload), /duplicate JSON object key/);
  const nested = `{"project":${'['.repeat(129)}0${']'.repeat(129)}}`;
  assert.throws(() => Snapshot.fromJson(nested), /JSON nesting exceeds depth 128/);
  assert.throws(() => Snapshot.fromJson('{"project":"\\ud800"}'), /invalid Unicode/);
  assert.throws(() => Snapshot.fromJson(new Uint8Array([0x7b, 0x22, 0x76, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])));
});

test('snapshot data access cannot mutate verified evaluation state', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const snapshot = new Snapshot(vectors.snapshot as JsonObject);
  const exposed = snapshot.data;
  ((((exposed.flags as JsonObject).disabled as JsonObject).variants as JsonObject).zero) = 99;
  assert.equal(snapshot.evaluate('disabled', 7).value, 0);
});

test('very long prerequisite chains fail at the protocol depth limit', async () => {
  const vectors = JSON.parse(await readFile(new URL('testdata/evaluator-v1/vectors.json', ROOT), 'utf8')) as JsonObject;
  const source = structuredClone(vectors.snapshot as JsonObject);
  const flags: JsonObject = {};
  for (let index = 0; index < 4096; index++) {
    const key = `flag-${index}`;
    flags[key] = {
      key,
      type: 'boolean',
      enabled: true,
      offVariant: 'off',
      variants: { off: false },
      ...(index + 1 < 4096 ? { prerequisites: [{ flagKey: `flag-${index + 1}`, variant: 'off' }] } : {}),
    };
  }
  source.flags = flags;
  assert.throws(() => new Snapshot(source), /prerequisite chain exceeds depth 64/);
});

function sharedJsonGraph(): JsonObject {
  let value: JsonObject = { leaf: true };
  for (let level = 0; level < 16; level++) value = { left: value, right: value };
  return value;
}

function snapshotWithObjectValue(value: JsonObject): JsonObject {
  return {
    schemaVersion: 1,
    evaluatorVersion: 1,
    project: 'budget',
    environment: 'test',
    revision: 1,
    flags: {
      object: {
        key: 'object', type: 'object', enabled: true,
        offVariant: 'value', variants: { value },
      },
    },
  };
}

function installWebCrypto(): void {
  if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto });
}
