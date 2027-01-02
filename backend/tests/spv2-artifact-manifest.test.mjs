import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { ArtifactStorageService } from '../dist/src/services/build/artifact-storage.service.js';
import { findActiveBuildProfile } from '../dist/src/services/build/language-profile-registry.js';

const digest = 'sha256:' + 'a'.repeat(64);
const payload = Buffer.from('fixture artifact bytes');
const checksum = createHash('sha256').update(payload).digest('hex');
const cases = [
  ['c', 'linux/amd64', 'gcc-14-linux-amd64', 'elf_binary'],
  ['cpp', 'linux/amd64', 'gcc-14-linux-amd64', 'elf_binary'],
  ['cpp', 'linux/arm64', 'gcc-14-linux-arm64', 'elf_binary'],
  ['python', 'linux/amd64', 'python-3.12-linux-amd64', 'python_bundle'],
  ['python', 'linux/arm64', 'python-3.12-linux-arm64', 'python_bundle'],
  ['javascript', 'linux/amd64', 'node-24-linux-amd64', 'node_bundle'],
  ['typescript', 'linux/amd64', 'node-24-linux-amd64', 'node_bundle'],
  ['java', 'linux/amd64', 'openjdk-21-linux-amd64', 'jvm_jar'],
  ['java', 'linux/arm64', 'openjdk-21-linux-arm64', 'jvm_jar'],
  ['go', 'linux/amd64', 'go-linux-amd64', 'elf_binary'],
  ['go', 'linux/arm64', 'go-linux-arm64', 'elf_binary'],
];

function fixture(row) {
  const [language, platform, abiProfile, artifact_type] = row;
  const expected = {
    executionId: 'execution', buildJobId: 'job', buildAttemptId: 'attempt',
    fencingGeneration: '1', artifactId: 'artifact', artifactVersion: 1,
    objectKey: 'payload', manifestKey: 'manifest', language, platform, abiProfile,
    toolchainDigest: digest, runtimeDigest: digest, expectedCompletionEventId: 'event',
    reportedChecksumHex: checksum, reportedSizeBytes: payload.length,
  };
  const manifest = {
    schemaVersion: 2, artifact_type,
    executionId: expected.executionId, buildJobId: expected.buildJobId,
    buildAttemptId: expected.buildAttemptId, fencingGeneration: expected.fencingGeneration,
    artifactId: expected.artifactId, artifactVersion: expected.artifactVersion,
    objectKey: expected.objectKey, language, platform, abiProfile,
    toolchainDigest: digest, runtimeDigest: digest, checksumSha256: checksum,
    sizeBytes: payload.length, completionEventId: expected.expectedCompletionEventId,
  };
  return { expected, manifest };
}

async function verify(expected, manifest, actualPayload = payload) {
  const service = new ArtifactStorageService({
    enabled: true, bucket: 'fixture', region: 'us-east-1', endpoint: 'http://127.0.0.1:1',
    forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test',
    presignTtlSeconds: 60, maxArtifactBytes: 4096, conditionalWrite: true,
  });
  const calls = [];
  service.internalClient.send = async command => {
    calls.push(command.input.Key);
    if (command.input.Key === 'manifest') {
      return { Body: Readable.from([Buffer.from(JSON.stringify(manifest))]) };
    }
    assert.equal(command.input.Key, 'payload');
    if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: actualPayload.length };
    return { Body: Readable.from([actualPayload]) };
  };
  try {
    return { result: await service.verifyUploadedArtifact(expected), calls };
  } finally {
    service.destroy();
  }
}

test('SPV2 typed manifest v2 verifies all registered languages', async () => {
  for (const row of cases) {
    const { expected, manifest } = fixture(row);
    const { result } = await verify(expected, manifest);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.manifest.artifact_type, row[3]);
    assert.equal(result.manifest.schemaVersion, 2);
    assert.equal(result.checksumHex, checksum);
  }
});

test('SPV2 legacy v1 is accepted only for existing non-Node profiles', async () => {
  for (const row of cases) {
    const { expected, manifest } = fixture(row);
    manifest.schemaVersion = 1;
    delete manifest.artifact_type;
    const { result, calls } = await verify(expected, manifest);
    assert.equal(result.ok, row[3] !== 'node_bundle' && row[3] !== 'jvm_jar' && row[0] !== 'go');
    if (!result.ok) {
      assert.equal(result.code, 'ARTIFACT_METADATA_MISMATCH');
      assert.deepEqual(calls, ['manifest']);
    }
  }
});

test('SPV2 typed manifest rejects missing, malformed and mismatched type', async () => {
  const { expected, manifest } = fixture(cases[5]);
  for (const [change, code] of [
    [{ artifact_type: undefined }, 'ARTIFACT_MANIFEST_INVALID'],
    [{ artifact_type: 'NODE_BUNDLE' }, 'ARTIFACT_MANIFEST_INVALID'],
    [{ artifact_type: ' node_bundle ' }, 'ARTIFACT_MANIFEST_INVALID'],
    [{ artifact_type: 'elf_binary' }, 'ARTIFACT_METADATA_MISMATCH'],
    [{ schemaVersion: 1 }, 'ARTIFACT_MANIFEST_INVALID'],
    [{ schemaVersion: 3 }, 'ARTIFACT_MANIFEST_INVALID'],
    [{ platform: 'linux/arm64' }, 'ARTIFACT_METADATA_MISMATCH'],
    [{ toolchainDigest: 'node:24' }, 'ARTIFACT_MANIFEST_INVALID'],
  ]) {
    const { result, calls } = await verify(expected, { ...manifest, ...change });
    assert.equal(result.ok, false);
    assert.equal(result.code, code);
    assert.deepEqual(calls, ['manifest']);
  }
  const { result } = await verify(
    { ...expected, abiProfile: 'wrong-abi' },
    { ...manifest, abiProfile: 'wrong-abi' },
  );
  assert.equal(result.code, 'ARTIFACT_METADATA_MISMATCH');
});

test('SPV2 backend binds Node manifest identity and completion event to its durable expectation', async () => {
  const { expected, manifest } = fixture(cases[6]);
  const mismatches = [
    ['executionId', { executionId: 'other-execution' }],
    ['buildJobId', { buildJobId: 'other-job' }],
    ['buildAttemptId', { buildAttemptId: 'other-attempt' }],
    ['fencingGeneration', { fencingGeneration: '2' }],
    ['artifactId', { artifactId: 'other-artifact' }],
    ['artifactVersion', { artifactVersion: 2 }],
    ['objectKey', { objectKey: 'other-payload' }],
    ['language', { language: 'javascript' }],
    ['platform', { platform: 'linux/arm64' }],
    ['abiProfile', { abiProfile: 'other-node-abi' }],
    ['toolchainDigest', { toolchainDigest: 'sha256:' + 'b'.repeat(64) }],
    ['runtimeDigest', { runtimeDigest: 'sha256:' + 'c'.repeat(64) }],
    ['completionEventId', { completionEventId: 'other-event' }],
  ];

  for (const [field, change] of mismatches) {
    const { result, calls } = await verify(expected, { ...manifest, ...change });
    assert.equal(result.ok, false, `${field} mismatch must fail closed`);
    assert.equal(result.code, 'ARTIFACT_METADATA_MISMATCH', `${field} mismatch code`);
    assert.deepEqual(calls, ['manifest'], `${field} mismatch must reject before reading payload`);
  }

  const { result, calls } = await verify(
    { ...expected, expectedCompletionEventId: 'other-event' },
    manifest,
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ARTIFACT_METADATA_MISMATCH');
  assert.deepEqual(calls, ['manifest']);
});

test('SPV2 typed manifest continues to verify actual payload checksum and size', async () => {
  const { expected, manifest } = fixture(cases[6]);
  const wrong = Buffer.alloc(payload.length, 0x61);
  assert.equal((await verify(expected, manifest, wrong)).result.code, 'ARTIFACT_CHECKSUM_MISMATCH');
  assert.equal((await verify(expected, { ...manifest, sizeBytes: payload.length + 1 })).result.code, 'ARTIFACT_SIZE_MISMATCH');
});

test('SPV2 Node digest configuration is strict and does not open admission', async () => {
  process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:5432/test';
  process.env.JWT_SECRET ||= 'test-fixture';
  const { readEnvironment } = await import('../dist/src/config/env.js');
  const base = { DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test', JWT_SECRET: 'test-fixture' };
  assert.equal(readEnvironment(base).EXECUTION_NODE_IMAGE_DIGEST, undefined);
  assert.equal(readEnvironment({ ...base, EXECUTION_NODE_IMAGE_DIGEST: digest }).EXECUTION_NODE_IMAGE_DIGEST, digest);
  for (const bad of ['node:24', 'sha256:deadbeef', 'sha256:' + 'A'.repeat(64), ' ' + digest]) {
    assert.throws(() => readEnvironment({ ...base, EXECUTION_NODE_IMAGE_DIGEST: bad }), /EXECUTION_NODE_IMAGE_DIGEST/);
  }
  assert.equal(findActiveBuildProfile('javascript', 'linux/amd64'), undefined);
  assert.equal(findActiveBuildProfile('typescript', 'linux/amd64'), undefined);
});
