import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeOutboxBackoffSeconds,
  evaluateOutboxCandidate,
  publishPendingBuildRequests,
} from '../dist/src/services/build/build-outbox-publisher.service.js';

const EXEC_ID = '11111111-1111-4111-8111-111111111111';
const JOB_ID = '22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333';
const ARTIFACT_ID = '44444444-4444-4444-8444-444444444444';
const OUTBOX_ID_1 = '55555555-5555-4555-8555-555555555555';
const OUTBOX_ID_2 = '66666666-6666-4666-8666-666666666666';
const SOURCE_HEX = 'a'.repeat(64);
const NOW = new Date('2026-12-27T09:00:00.000Z');
const FUTURE = new Date('2026-12-27T09:05:00.000Z');
const PAST = new Date('2026-12-27T08:59:00.000Z');

function makeRow(overrides = {}) {
  const eventId = `build-request:${ATTEMPT_ID}:1`;
  const objectKey = `artifacts/${EXEC_ID}/${ATTEMPT_ID}/1/artifact.bin`;
  const manifestKey = `artifacts/${EXEC_ID}/${ATTEMPT_ID}/1/manifest.json`;
  const payload = {
    schemaVersion: 1,
    eventId,
    eventType: 'BuildRequested',
    executionId: EXEC_ID,
    buildJobId: JOB_ID,
    buildAttemptId: ATTEMPT_ID,
    fencingGeneration: '1',
    sourceRef: `interactive-execution:${EXEC_ID}`,
    sourceDigest: SOURCE_HEX,
    language: 'cpp',
    targetPlatform: 'linux/arm64',
    toolchainProfile: 'linux-arm64-cpp-gcc14',
    limits: { wallTimeLimitMs: 10000, memoryLimitBytes: 268435456 },
    deadlineAt: FUTURE.toISOString(),
    artifactId: ARTIFACT_ID,
    artifactVersion: 1,
    objectKey,
    manifestKey,
  };
  return {
    id: OUTBOX_ID_1,
    eventId,
    eventType: 'BuildRequested',
    eventVersion: 1,
    executionId: EXEC_ID,
    aggregateId: JOB_ID,
    payload,
    attempts: 0,
    dbNow: NOW,
    parentStatus: 'CREATED',
    parentGateClosedAt: null,
    parentDeadlineAt: FUTURE,
    parentLanguage: 'cpp',
    parentTargetProfile: 'linux-arm64-cpp-gcc14',
    parentSourceDigestHex: SOURCE_HEX,
    jobId: JOB_ID,
    jobStatus: 'QUEUED',
    jobProfile: 'linux-arm64-cpp-gcc14',
    jobCurrentAttemptId: ATTEMPT_ID,
    jobCurrentGeneration: 1n,
    jobNextEligibleAt: null,
    jobDeadlineAt: FUTURE,
    attemptId: ATTEMPT_ID,
    attemptGeneration: 1n,
    attemptOutcome: null,
    attemptFencedAt: null,
    attemptSettlementStatus: 'PENDING',
    attemptHasClaim: false,
    artifactId: ARTIFACT_ID,
    artifactExecutionId: EXEC_ID,
    artifactVersion: 1,
    artifactObjectKey: objectKey,
    artifactManifestKey: manifestKey,
    artifactLifecycle: 'BUILDING',
    ...overrides,
  };
}

function querySql(query) {
  return Array.isArray(query?.strings) ? query.strings.join(' ') : String(query);
}

async function importWithEnvDefaults(specifier) {
  const prevDb = process.env.DATABASE_URL;
  const prevJwt = process.env.JWT_SECRET;
  if (!prevDb) process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';
  if (!prevJwt) process.env.JWT_SECRET = 'test-secret';
  try {
    return await import(specifier);
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwt;
  }
}

test('readEnvironment fails closed when EXECUTION_BUILD_MAX_ATTEMPTS is not 1', async () => {
  const { readEnvironment } = await importWithEnvDefaults('../dist/src/config/env.js');
  const base = {
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
    JWT_SECRET: 'secret',
    SQS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-jobs',
    RESULT_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-results',
  };

  assert.equal(readEnvironment(base).EXECUTION_BUILD_MAX_ATTEMPTS, 1);
  assert.equal(readEnvironment({ ...base, EXECUTION_BUILD_MAX_ATTEMPTS: '1' }).EXECUTION_BUILD_MAX_ATTEMPTS, 1);
  assert.throws(
    () => readEnvironment({ ...base, EXECUTION_BUILD_MAX_ATTEMPTS: '2' }),
    /EXECUTION_BUILD_MAX_ATTEMPTS/,
  );
  assert.throws(
    () => readEnvironment({ ...base, EXECUTION_BUILD_MAX_ATTEMPTS: '4' }),
    /EXECUTION_BUILD_MAX_ATTEMPTS/,
  );
  assert.throws(
    () => readEnvironment({ ...base, EXECUTION_BUILD_MAX_ATTEMPTS: '' }),
  );
});

test('readEnvironment enforces fail-closed Build Outbox configuration', async () => {
  const { readEnvironment } = await importWithEnvDefaults('../dist/src/config/env.js');
  const base = {
    DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/test',
    JWT_SECRET: 'secret',
    SQS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-jobs',
    RESULT_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-results',
  };

  const disabled = readEnvironment(base);
  assert.equal(disabled.BUILD_DISPATCHER_ENABLED, false);
  assert.equal(disabled.BUILD_OUTBOX_PUBLISHER_ENABLED, false);

  assert.throws(
    () => readEnvironment({ ...base, BUILD_OUTBOX_PUBLISHER_ENABLED: 'true' }),
    /BUILD_COMMAND_QUEUE_URL/,
  );

  assert.throws(
    () => readEnvironment({
      ...base,
      BUILD_OUTBOX_PUBLISHER_ENABLED: 'true',
      BUILD_COMMAND_QUEUE_URL: `${base.SQS_QUEUE_URL}/`,
    }),
    /tách biệt khỏi SQS_QUEUE_URL và RESULT_QUEUE_URL/,
  );

  assert.throws(
    () => readEnvironment({
      ...base,
      BUILD_OUTBOX_PUBLISHER_ENABLED: 'true',
      BUILD_COMMAND_QUEUE_URL: base.RESULT_QUEUE_URL,
    }),
    /tách biệt khỏi SQS_QUEUE_URL và RESULT_QUEUE_URL/,
  );

  assert.throws(
    () => readEnvironment({
      ...base,
      BUILD_OUTBOX_LEASE_SECONDS: '10',
      BUILD_OUTBOX_SEND_TIMEOUT_MS: '10000',
    }),
    /BUILD_OUTBOX_LEASE_SECONDS/,
  );

  const enabled = readEnvironment({
    ...base,
    BUILD_DISPATCHER_ENABLED: 'true',
    BUILD_OUTBOX_PUBLISHER_ENABLED: 'true',
    BUILD_COMMAND_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/build-commands',
    BUILD_OUTBOX_BATCH_SIZE: '20',
    BUILD_OUTBOX_LEASE_SECONDS: '30',
    BUILD_OUTBOX_SEND_TIMEOUT_MS: '10000',
    BUILD_OUTBOX_MAX_BACKOFF_SECONDS: '60',
  });
  assert.equal(enabled.BUILD_DISPATCHER_ENABLED, true);
  assert.equal(enabled.BUILD_OUTBOX_PUBLISHER_ENABLED, true);
  assert.equal(enabled.BUILD_OUTBOX_BATCH_SIZE, 20);
});

test('evaluateOutboxCandidate validates contract, aliases keys, defers retry delay, and rejects stale/invalid rows', () => {
  const valid = evaluateOutboxCandidate(makeRow());
  assert.equal(valid.kind, 'publish');
  assert.equal(valid.envelope.artifactKey, valid.envelope.objectKey);
  assert.equal(valid.envelope.idempotencyKey, valid.envelope.eventId);

  const deferred = evaluateOutboxCandidate(makeRow({ jobNextEligibleAt: FUTURE }));
  assert.equal(deferred.kind, 'defer');
  assert.equal(deferred.availableAt.toISOString(), FUTURE.toISOString());

  assert.deepEqual(evaluateOutboxCandidate(makeRow({ eventVersion: 2 })), { kind: 'cancel', reason: 'UNSUPPORTED_EVENT_VERSION' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ payload: { ...makeRow().payload, buildAttemptId: 'not-a-uuid' } })), { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ payload: { ...makeRow().payload, sourceRef: 'interactive-execution:wrong' } })), { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ parentGateClosedAt: PAST })), { kind: 'cancel', reason: 'PARENT_GATE_CLOSED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ parentStatus: 'RUNNING' })), { kind: 'cancel', reason: 'PARENT_NOT_ELIGIBLE' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ parentDeadlineAt: PAST })), { kind: 'cancel', reason: 'PARENT_DEADLINE_EXPIRED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ jobStatus: 'RUNNING' })), { kind: 'cancel', reason: 'BUILD_JOB_NOT_QUEUED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ jobDeadlineAt: PAST })), { kind: 'cancel', reason: 'BUILD_DEADLINE_EXPIRED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ attemptFencedAt: PAST })), { kind: 'cancel', reason: 'ATTEMPT_FENCED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ attemptHasClaim: true })), { kind: 'cancel', reason: 'ATTEMPT_ALREADY_CLAIMED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ attemptSettlementStatus: 'UNRESOLVED' })), { kind: 'cancel', reason: 'ATTEMPT_SETTLEMENT_NOT_PENDING' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ jobCurrentGeneration: 2n })), { kind: 'cancel', reason: 'ATTEMPT_SUPERSEDED' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ artifactObjectKey: 'artifacts/other/key' })), { kind: 'cancel', reason: 'PAYLOAD_DB_MISMATCH' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ artifactLifecycle: 'READY' })), { kind: 'cancel', reason: 'ARTIFACT_NOT_BUILDING' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow({ parentSourceDigestHex: 'b'.repeat(64) })), { kind: 'cancel', reason: 'PAYLOAD_DB_MISMATCH' });
  assert.deepEqual(evaluateOutboxCandidate(makeRow(), 100), { kind: 'cancel', reason: 'OUTBOX_PAYLOAD_TOO_LARGE' });
});

test('computeOutboxBackoffSeconds uses post-increment attempts, caps properly, and bounds jitter', () => {
  assert.equal(computeOutboxBackoffSeconds(1, 60, () => 0), 1);
  assert.equal(computeOutboxBackoffSeconds(2, 60, () => 0), 2);
  assert.equal(computeOutboxBackoffSeconds(3, 60, () => 1), 5);
  assert.equal(computeOutboxBackoffSeconds(20, 60, () => 1), 60);
});

test('publishPendingBuildRequests filters BuildRequested only, skips poisoned sibling, and uses DB clock + SKIP LOCKED', async () => {
  const poisoned = makeRow({ id: OUTBOX_ID_2, eventVersion: 99 });
  const good = makeRow({ id: OUTBOX_ID_1, parentStatus: 'BUILDING' });
  const sent = [];
  const executed = [];
  let scanSql = '';

  const db = {
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = querySql(query);
          if (sql.includes('FROM execution_outbox eo')) {
            scanSql = sql;
            return [poisoned, good];
          }
          if (sql.includes('UPDATE execution_outbox') && sql.includes('RETURNING attempts')) {
            return [{ attempts: 1, leaseUntil: FUTURE }];
          }
          return [];
        },
        async $executeRaw(query) {
          executed.push({ sql: querySql(query), values: query.values });
          return 1;
        },
      });
    },
    async $queryRaw() {
      return [good];
    },
    async $executeRaw(query) {
      executed.push({ sql: querySql(query), values: query.values });
      return 1;
    },
  };

  const result = await publishPendingBuildRequests(db, {
    async send(envelope) {
      sent.push(envelope);
      return { messageId: 'msg-1' };
    },
  }, { batchSize: 10, leaseSeconds: 30, sendTimeoutMs: 5000 });

  assert.match(scanSql, /eo\."eventType"\s*=\s*'BuildRequested'/);
  assert.match(scanSql, /eo\."deliveredAt"\s+IS NULL/);
  assert.match(scanSql, /eo\."cancelledAt"\s+IS NULL/);
  assert.match(scanSql, /FOR UPDATE OF eo SKIP LOCKED/);
  assert.match(scanSql, /clock_timestamp\(\)/);
  assert.doesNotMatch(scanSql, /payload->>.*::uuid/);
  assert.doesNotMatch(scanSql, /\bNOW\(\)/);
  assert.doesNotMatch(scanSql, /UPDATE build_jobs/);

  assert.deepEqual(result, {
    scanned: 2, claimed: 1, published: 1, cancelled: 1, deferred: 0, retried: 0, aborted: 0, fenceLost: 0,
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].objectKey, good.artifactObjectKey);
  assert.equal(sent[0].artifactKey, good.artifactObjectKey);
  assert.equal(sent[0].idempotencyKey, good.eventId);

  const cancelCall = executed.find((item) => item.sql.includes('"cancelledAt" = clock_timestamp()'));
  assert.ok(cancelCall);
  assert.equal(cancelCall.values[0], 'UNSUPPORTED_EVENT_VERSION');

  const deliveredCall = executed.find((item) => item.sql.includes('"deliveredAt" = clock_timestamp()'));
  assert.ok(deliveredCall);
  assert.doesNotMatch(deliveredCall.sql, /"acknowledgedAt"/);
  assert.match(deliveredCall.sql, /"leaseUntil"\s*>\s*clock_timestamp\(\)/);
});

test('publishPendingBuildRequests handles retry backoff, warning threshold, and fence loss cleanly', async () => {
  const row = makeRow();
  const warnings = [];
  const executed = [];
  let failSend = true;
  let deliverRowsUpdated = 0;

  const db = {
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = querySql(query);
          if (sql.includes('FROM execution_outbox eo')) return [row];
          if (sql.includes('RETURNING attempts')) return [{ attempts: 5, leaseUntil: FUTURE }];
          return [];
        },
        async $executeRaw() { return 1; },
      });
    },
    async $queryRaw() { return [row]; },
    async $executeRaw(query) {
      const sql = querySql(query);
      executed.push({ sql, values: query.values });
      if (sql.includes('"deliveredAt" = clock_timestamp()')) return deliverRowsUpdated;
      return 1;
    },
  };

  const retryResult = await publishPendingBuildRequests(db, {
    async send() {
      if (failSend) throw new Error('secret-endpoint-failure');
      return { messageId: 'msg-2' };
    },
  }, { maxBackoffSeconds: 60, warnAfterAttempts: 5, randomFn: () => 0, logger: { warn: (msg) => warnings.push(msg) } });

  assert.equal(retryResult.retried, 1);
  assert.equal(warnings.length, 1);
  const retrySql = executed.find((item) => item.sql.includes("'SQS_SEND_FAILED'"));
  assert.ok(retrySql);
  assert.equal(retrySql.values[0], 16); // attempts=5 -> 2^(5-1) = 16s
  assert.doesNotMatch(retrySql.sql, /secret-endpoint-failure/);

  failSend = false;
  deliverRowsUpdated = 0;
  const fenceResult = await publishPendingBuildRequests(db, {
    async send() { return { messageId: 'msg-3' }; },
  }, { logger: { warn: (msg) => warnings.push(msg) } });
  assert.equal(fenceResult.published, 0);
  assert.equal(fenceResult.fenceLost, 1);
  assert.match(warnings.at(-1), /build_outbox_delivery_fence_lost/);
});

test('createSqsBuildCommandSender sends Standard SQS message attributes without FIFO fields and enforces byte limit', async () => {
  const {
    BuildCommandPermanentError,
    createSqsBuildCommandSender,
  } = await importWithEnvDefaults('../dist/src/services/build/build-command-queue.service.js');

  let captured = null;
  const sender = createSqsBuildCommandSender({
    queueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/build-commands',
    maxBytes: 2048,
    async sendCommand(command, opts) {
      captured = { input: command.input, hasSignal: Boolean(opts.abortSignal) };
      return { MessageId: 'sqs-123' };
    },
  });

  const envelope = evaluateOutboxCandidate(makeRow()).envelope;
  const res = await sender.send(envelope, { timeoutMs: 2500 });
  assert.equal(res.messageId, 'sqs-123');
  assert.equal(captured.hasSignal, true);
  assert.equal(captured.input.MessageGroupId, undefined);
  assert.equal(captured.input.MessageDeduplicationId, undefined);
  assert.equal(captured.input.MessageAttributes.eventType.StringValue, 'BuildRequested');
  assert.equal(captured.input.MessageAttributes.eventVersion.StringValue, '1');
  assert.equal(captured.input.MessageAttributes.eventId.StringValue, envelope.eventId);

  const tinySender = createSqsBuildCommandSender({
    queueUrl: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/build-commands',
    maxBytes: 64,
    async sendCommand() { return { MessageId: 'never' }; },
  });
  await assert.rejects(() => tinySender.send(envelope), BuildCommandPermanentError);
});

test('SPV2 C outbox accepts exact AMD64 profile and rejects cross-platform/profile', () => {
  const profile = 'linux-amd64-c-gcc14';
  const row = makeRow({ parentLanguage: 'c', parentTargetProfile: profile, jobProfile: profile,
    payload: { ...makeRow().payload, language: 'c', targetPlatform: 'linux/amd64', toolchainProfile: profile } });
  const result = evaluateOutboxCandidate(row);
  assert.equal(result.kind, 'publish');
  assert.equal(result.envelope.language, 'c');
  assert.equal(result.envelope.toolchainProfile, profile);
  for (const update of [{ targetPlatform: 'linux/arm64' }, { toolchainProfile: 'linux-amd64-cpp-gcc14' }]) {
    assert.deepEqual(evaluateOutboxCandidate({ ...row, payload: { ...row.payload, ...update } }),
      { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' });
  }
});

test('SPV2 registry rejects outbox platform/profile mismatch and Node payloads with mismatched durable identity', () => {
  const valid = makeRow();
  assert.equal(evaluateOutboxCandidate(valid).kind, 'publish');
  for (const payload of [
    { ...valid.payload, targetPlatform: 'linux/amd64' },
    { ...valid.payload, toolchainProfile: 'linux-arm64-python312' },
  ]) {
    assert.deepEqual(evaluateOutboxCandidate({ ...valid, payload }),
      { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' });
  }
  for (const [language, toolchainProfile] of [
    ['javascript', 'linux-amd64-node24-js'], ['typescript', 'linux-amd64-node24-ts59'],
  ]) {
    const payload = { ...valid.payload, language, targetPlatform: 'linux/amd64', toolchainProfile };
    assert.deepEqual(evaluateOutboxCandidate({ ...valid, payload }),
      { kind: 'cancel', reason: 'PAYLOAD_DB_MISMATCH' });
    const result = evaluateOutboxCandidate({ ...valid, payload, parentLanguage: language,
      parentTargetProfile: toolchainProfile, jobProfile: toolchainProfile });
    assert.equal(result.kind, 'publish');
    assert.equal(result.envelope.language, language);
    assert.equal(result.envelope.toolchainProfile, toolchainProfile);
    assert.equal(result.envelope.targetPlatform, 'linux/amd64');
    assert.equal(result.envelope.sourceDigest, SOURCE_HEX);
    assert.equal(result.envelope.sourceRef, payload.sourceRef);
  }
});
