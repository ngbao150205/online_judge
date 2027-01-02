import assert from 'node:assert/strict';
import test from 'node:test';
import { readEnvironment } from '../dist/src/config/env.js';
import {
  buildCheckerShardPlan,
  extractCheckerResourceVector,
} from '../dist/src/services/checker/checker-orchestrator.service.js';
import {
  evaluateCheckerOutboxCandidate,
  computeCheckerOutboxBackoffSeconds,
} from '../dist/src/services/checker/checker-outbox-publisher.service.js';
import {
  serializeCheckerCommandEnvelope,
  CheckerCommandPermanentError,
} from '../dist/src/services/checker/checker-command-queue.service.js';

const baseEnv = {
  DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
  JWT_SECRET: 'test-fixture',
};

const sampleIds = {
  executionId: '11111111-1111-4111-8111-111111111111',
  checkerExecutionId: '22222222-2222-4222-8222-222222222222',
  checkerTaskId: '33333333-3333-4333-8333-333333333333',
  checkerTaskAttemptId: '44444444-4444-4444-8444-444444444444',
  reservationId: '55555555-5555-4555-8555-555555555555',
  snapshotId: '66666666-6666-4666-8666-666666666666',
  artifactId: '77777777-7777-4777-8777-777777777777',
};

function makeEnvelope(overrides = {}) {
  return {
    schemaVersion: 1,
    eventId: `checker-task-requested:${sampleIds.checkerTaskId}:g1`,
    eventType: 'CheckerTaskRequested',
    idempotencyKey: `checker:${sampleIds.checkerTaskId}:g1`,
    executionId: sampleIds.executionId,
    checkerExecutionId: sampleIds.checkerExecutionId,
    checkerTaskId: sampleIds.checkerTaskId,
    checkerTaskAttemptId: sampleIds.checkerTaskAttemptId,
    reservationId: sampleIds.reservationId,
    fencingGeneration: '1',
    snapshotId: sampleIds.snapshotId,
    ordinal: 0,
    shardId: 0,
    profile: 'linux-amd64-cpp-gcc14',
    artifactId: sampleIds.artifactId,
    artifactVersion: 1,
    objectKey: 'artifacts/exec/solution',
    manifestKey: 'artifacts/exec/manifest.json',
    language: 'cpp',
    platform: 'linux/amd64',
    abiProfile: 'gcc-14-linux-amd64',
    toolchainDigest: 'sha256:' + 'a'.repeat(64),
    runtimeDigest: 'sha256:' + 'b'.repeat(64),
    testcaseDigest: 'c'.repeat(64),
    limits: { timeLimitMs: 1000, memoryLimitMiB: 256, outputLimitBytes: 1048576, cpuQuotaMilli: 1000, pidsLimit: 64 },
    policyVersion: 'spv2-v1',
    deadlineAt: '2027-01-02T12:00:00.000Z',
    ...overrides,
  };
}

function makeCandidate(overrides = {}) {
  const env = makeEnvelope();
  return {
    id: '88888888-8888-4888-8888-888888888888',
    eventId: env.eventId,
    eventType: 'CheckerTaskRequested',
    eventVersion: 1,
    executionId: sampleIds.executionId,
    aggregateId: sampleIds.checkerTaskAttemptId,
    payload: env,
    attempts: 0,
    parentStatus: 'RUNNING',
    parentGateClosedAt: null,
    parentDeadlineAt: new Date('2027-01-02T12:00:00.000Z'),
    checkerTaskStatus: 'QUEUED',
    checkerTaskAttemptId: sampleIds.checkerTaskAttemptId,
    checkerTaskCurrentGeneration: 1n,
    attemptGeneration: 1n,
    reservationStatus: 'RESERVED',
    reservationExpiresAt: new Date('2027-01-02T11:50:00.000Z'),
    now: new Date('2027-01-02T11:40:00.000Z'),
    ...overrides,
  };
}

test('K1 checker flags default false and enforce distinct queue URL', () => {
  const env = readEnvironment(baseEnv);
  assert.equal(env.CHECKER_ORCHESTRATOR_ENABLED, false);
  assert.equal(env.CHECKER_OUTBOX_PUBLISHER_ENABLED, false);
  assert.equal(env.EXECUTION_BUILD_MAX_ATTEMPTS, 1);

  assert.throws(() => readEnvironment({
    ...baseEnv,
    CHECKER_OUTBOX_PUBLISHER_ENABLED: 'true',
  }), /CHECKER_COMMAND_QUEUE_URL/);

  assert.throws(() => readEnvironment({
    ...baseEnv,
    BUILD_COMMAND_QUEUE_URL: 'http://127.0.0.1:9324/000000000000/judge-build-commands',
    CHECKER_COMMAND_QUEUE_URL: 'http://127.0.0.1:9324/000000000000/judge-build-commands/',
    CHECKER_OUTBOX_PUBLISHER_ENABLED: 'true',
  }), /tách biệt/);

  assert.throws(() => readEnvironment({
    ...baseEnv,
    CHECKER_OUTBOX_LEASE_SECONDS: '10',
    CHECKER_OUTBOX_SEND_TIMEOUT_MS: '10000',
  }), /CHECKER_OUTBOX_LEASE_SECONDS/);

  const enabled = readEnvironment({
    ...baseEnv,
    CHECKER_ORCHESTRATOR_ENABLED: 'true',
    CHECKER_OUTBOX_PUBLISHER_ENABLED: 'true',
    BUILD_COMMAND_QUEUE_URL: 'http://127.0.0.1:9324/000000000000/judge-build-commands',
    CHECKER_COMMAND_QUEUE_URL: 'http://127.0.0.1:9324/000000000000/judge-checker-commands',
  });
  assert.equal(enabled.CHECKER_ORCHESTRATOR_ENABLED, true);
  assert.equal(enabled.CHECKER_OUTBOX_PUBLISHER_ENABLED, true);
});

test('K1 buildCheckerShardPlan distributes ordinals deterministically and caps shardCount', () => {
  const plan = buildCheckerShardPlan([0, 1, 2], 8);
  assert.equal(plan.shardCount, 3);
  assert.deepEqual(plan.buckets, [
    { shardId: 0, requiredCount: 1 },
    { shardId: 1, requiredCount: 1 },
    { shardId: 2, requiredCount: 1 },
  ]);

  const five = buildCheckerShardPlan([0, 1, 2, 3, 4], 2);
  assert.equal(five.shardCount, 2);
  assert.deepEqual(five.buckets, [
    { shardId: 0, requiredCount: 3 },
    { shardId: 1, requiredCount: 2 },
  ]);
  assert.equal(five.shardForOrdinal.get(4), 0);
  assert.throws(() => buildCheckerShardPlan([], 2), /CHECKER_SHARD_PLAN_EMPTY/);
});

test('K1 extractCheckerResourceVector normalizes missing/invalid limits safely', () => {
  assert.deepEqual(extractCheckerResourceVector({ timeLimitMs: 1500, memoryLimitMiB: -5 }), {
    timeLimitMs: 1500,
    memoryLimitMiB: 256,
    outputLimitBytes: 1_048_576,
    cpuQuotaMilli: 1000,
    pidsLimit: 64,
  });
});

test('K1 outbox evaluator rejects stale gate, superseded attempt, hidden payload leakage & oversize', () => {
  assert.equal(evaluateCheckerOutboxCandidate(makeCandidate()).kind, 'publish');

  assert.deepEqual(
    evaluateCheckerOutboxCandidate(makeCandidate({ parentGateClosedAt: new Date('2027-01-02T11:39:00.000Z') })),
    { kind: 'cancel', reason: 'PARENT_GATE_CLOSED' },
  );
  assert.deepEqual(
    evaluateCheckerOutboxCandidate(makeCandidate({ checkerTaskAttemptId: '99999999-9999-4999-8999-999999999999' })),
    { kind: 'cancel', reason: 'CHECKER_ATTEMPT_SUPERSEDED' },
  );
  assert.deepEqual(
    evaluateCheckerOutboxCandidate(makeCandidate({ reservationStatus: 'REVOKED' })),
    { kind: 'cancel', reason: 'CHECKER_RESERVATION_NOT_RESERVED' },
  );
  assert.deepEqual(
    evaluateCheckerOutboxCandidate(makeCandidate({ reservationExpiresAt: new Date('2027-01-02T11:39:00.000Z') })),
    { kind: 'cancel', reason: 'CHECKER_RESERVATION_EXPIRED' },
  );
  assert.deepEqual(
    evaluateCheckerOutboxCandidate(makeCandidate({ payload: makeEnvelope({ inputData: 'secret' }) })),
    { kind: 'cancel', reason: 'CHECKER_OUTBOX_PAYLOAD_INVALID' },
  );
  assert.throws(
    () => serializeCheckerCommandEnvelope(makeEnvelope({ objectKey: 'x'.repeat(70_000) })),
    CheckerCommandPermanentError,
  );
  assert.equal(computeCheckerOutboxBackoffSeconds(10, 60, () => 1), 60);
});
