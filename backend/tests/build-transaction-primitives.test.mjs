import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { test } from 'node:test';
import {
  ExecutionPersistenceError,
  isCurrentBuildAttempt,
  requestReplayDisposition,
  validateBuildAttemptIdentity,
  validateBuildJobIdentity,
  validateBuildReservationSnapshot,
  validateParentGateSnapshot,
} from '../dist/src/persistence/execution-persistence.js';
import { BuildRpcError, validateBuildLeaseSnapshot } from '../dist/src/services/build/build-control.service.js';

const now = new Date('2026-12-14T00:00:00.000Z');
const digest = value => createHash('sha256').update(value).digest();

function fixture() {
  const parent = {
    id: '10000000-0000-4000-8000-000000000001', userId: 'student-1', status: 'BUILDING',
    gateClosedAt: null, closeCause: null, cancellationId: null, cancelGeneration: 0n,
    version: 1n, deadlineAt: new Date(now.getTime() + 60_000), deadlineElapsed: false,
    type: 'PLAYGROUND', sourceCode: 'int main(){}', sourceDigest: digest('int main(){}'), language: 'cpp',
    limits: {}, targetProfile: 'linux-amd64-cpp-gcc14', policyVersion: 'v1',
  };
  const job = {
    id: '20000000-0000-4000-8000-000000000001', executionId: parent.id, status: 'RUNNING',
    profile: parent.targetProfile, currentAttemptId: '30000000-0000-4000-8000-000000000001',
    currentGeneration: 1n, retryBudget: 0, retryPolicy: {}, nextEligibleAt: null,
    deadlineAt: new Date(now.getTime() + 50_000), version: 2n,
  };
  const tokenSettings = { enabled: true, trustDomain: 'test', backendInstanceId: 'backend-1', leaseSeconds: 60,
    tokenHmacKey: 'test-key-material-longer-than-32-bytes', tokenKeyVersion: 'key-v1', maxSourceBytes: 4096 };
  const attempt = {
    id: job.currentAttemptId, buildJobId: job.id, generation: 1n, outcome: null,
    workerId: 'worker-1', workerBootId: 'boot-1', runtimeIdentity: 'build:attempt:1',
    claimRequestId: 'request-1', claimDigest: digest('claim'), claimIdempotencyDigest: digest('idem'),
    leaseId: 'lease-1', leaseTokenDigest: null, leaseTokenKeyVersion: 'key-v1',
    renewalSequence: 0n, renewalDigest: null, leaseUntil: new Date(now.getTime() + 30_000),
    launchGrantedAt: now, fencedAt: null, settlementStatus: 'PENDING',
    currentReservationId: '40000000-0000-4000-8000-000000000001', version: 3n, startedAt: now,
  };
  const payload = [
    'judge-build-lease-token', tokenSettings.tokenKeyVersion, attempt.id, attempt.buildJobId,
    attempt.generation.toString(), attempt.workerId, attempt.workerBootId, attempt.leaseId,
    Buffer.from(attempt.claimIdempotencyDigest).toString('hex'),
  ].join('\0');
  const token = `${tokenSettings.tokenKeyVersion}.${createHmac('sha256', tokenSettings.tokenHmacKey).update(payload).digest('base64url')}`;
  attempt.leaseTokenDigest = digest(token);
  const reservation = {
    id: attempt.currentReservationId, executionId: parent.id, userId: parent.userId, pool: 'BUILD',
    profile: job.profile, workerId: attempt.workerId, buildAttemptId: attempt.id, generation: attempt.generation,
    resourceVector: { maxSlots: 1 }, status: 'CLAIMED', dispatchExpiresAt: null, claimedAt: now, releasedAt: null,
  };
  return { parent, job, attempt, reservation, tokenSettings, token };
}

function persistenceError(code) {
  return error => error instanceof ExecutionPersistenceError && error.code === code;
}

function rpcError(code) {
  return error => error instanceof BuildRpcError && error.safeCode === code;
}

test('Parent gate validates status and deadline snapshot', () => {
  const { parent } = fixture();
  assert.doesNotThrow(() => validateParentGateSnapshot(parent, ['BUILDING']));
  assert.throws(() => validateParentGateSnapshot({ ...parent, status: 'STOPPING' }), persistenceError('EXECUTION_GATE_CLOSED'));
  assert.throws(() => validateParentGateSnapshot({ ...parent, deadlineElapsed: true }), persistenceError('EXECUTION_DEADLINE_ELAPSED'));
  assert.throws(() => validateParentGateSnapshot(parent, ['CREATED']), persistenceError('EXECUTION_STATE_NOT_AUTHORIZABLE'));
});

test('BuildJob and BuildAttempt identity and generation are linked, not trusted by ID alone', () => {
  const { parent, job, attempt } = fixture();
  assert.doesNotThrow(() => validateBuildJobIdentity(parent, job, job.id));
  assert.throws(() => validateBuildJobIdentity(parent, { ...job, executionId: 'other' }, job.id), persistenceError('BUILD_JOB_IDENTITY_MISMATCH'));
  assert.doesNotThrow(() => validateBuildAttemptIdentity(parent, job, attempt, attempt.id));
  assert.throws(() => validateBuildAttemptIdentity(parent, job, { ...attempt, buildJobId: 'other' }, attempt.id), persistenceError('BUILD_ATTEMPT_IDENTITY_MISMATCH'));
  assert.equal(isCurrentBuildAttempt(parent, job, attempt, 1n), true);
  assert.equal(isCurrentBuildAttempt(parent, job, attempt, 2n), false);
  assert.equal(isCurrentBuildAttempt(parent, job, { ...attempt, generation: 2n }, 2n), false);
});

test('Build reservation snapshot enforces owner, profile, pool, state, release and expiry', () => {
  const { parent, job, attempt, reservation } = fixture();
  const check = (candidate, overrides = {}) => validateBuildReservationSnapshot(candidate, {
    parent, attempt, workerId: 'worker-1', profile: job.profile, allowedStatuses: ['CLAIMED'], now, ...overrides,
  });
  assert.doesNotThrow(() => check(reservation));
  assert.throws(() => check({ ...reservation, executionId: 'other' }), persistenceError('BUILD_RESERVATION_IDENTITY_MISMATCH'));
  assert.throws(() => check({ ...reservation, id: 'another-reservation' }), persistenceError('BUILD_RESERVATION_IDENTITY_MISMATCH'));
  assert.throws(() => check({ ...reservation, workerId: 'other' }), persistenceError('BUILD_RESERVATION_WORKER_MISMATCH'));
  assert.throws(() => check({ ...reservation, profile: 'other' }), persistenceError('BUILD_RESERVATION_IDENTITY_MISMATCH'));
  assert.throws(() => check({ ...reservation, pool: 'INTERACTIVE' }), persistenceError('BUILD_RESERVATION_IDENTITY_MISMATCH'));
  assert.throws(() => check({ ...reservation, status: 'RELEASED', releasedAt: now }), persistenceError('BUILD_RESERVATION_NOT_ACTIVE'));
  assert.throws(() => check({ ...reservation, workerId: null }), persistenceError('BUILD_RESERVATION_CLAIM_INCONSISTENT'));
  assert.throws(() => check({ ...reservation, status: 'RESERVED', workerId: null,
    dispatchExpiresAt: new Date(now.getTime() - 1) }, { allowedStatuses: ['RESERVED'] }), persistenceError('BUILD_RESERVATION_EXPIRED'));
  assert.doesNotThrow(() => check({ ...reservation, status: 'RESERVED', workerId: null }, { allowedStatuses: ['RESERVED'] }),
    'a live RESERVED row remains eligible for claim before it is bound to a Worker');
});

test('Build lease validation checks worker, boot, attempt, generation, lease, expiry, fence, and HMAC', () => {
  const { parent, job, attempt, tokenSettings, token } = fixture();
  const input = { generation: 1n, workerId: 'worker-1', workerBootId: 'boot-1', leaseId: 'lease-1', token, now };
  assert.doesNotThrow(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, attempt, input));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, attempt, { ...input, workerId: 'worker-2' }), rpcError('BUILD_CLAIMANT_MISMATCH'));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, attempt, { ...input, workerBootId: 'boot-2' }), rpcError('BUILD_CLAIMANT_MISMATCH'));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, attempt, { ...input, leaseId: 'lease-2' }), rpcError('BUILD_CLAIMANT_MISMATCH'));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, attempt, { ...input, generation: 2n }), rpcError('BUILD_GENERATION_STALE'));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, { ...attempt, leaseUntil: new Date(now.getTime() - 1) }, input), rpcError('BUILD_LEASE_EXPIRED'));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, { ...attempt, fencedAt: now }, input), rpcError('BUILD_ATTEMPT_FENCED'));
  assert.throws(() => validateBuildLeaseSnapshot(tokenSettings, parent, job, attempt, { ...input, token: 'wrong-token' }), rpcError('BUILD_LEASE_TOKEN_INVALID'));
});

test('request replay accepts exact identity/digest only and rejects malformed identities', () => {
  const firstDigest = digest('payload-1');
  const secondDigest = digest('payload-2');
  assert.equal(requestReplayDisposition({ storedRequestId: null, storedDigest: null,
    requestId: 'request-1', requestDigest: firstDigest }), 'NEW');
  assert.equal(requestReplayDisposition({ storedRequestId: 'request-1', storedDigest: firstDigest,
    requestId: 'request-1', requestDigest: firstDigest }), 'REPLAY');
  assert.equal(requestReplayDisposition({ storedRequestId: 'request-1', storedDigest: firstDigest,
    requestId: 'request-1', requestDigest: secondDigest }), 'CONFLICT');
  assert.equal(requestReplayDisposition({ storedRequestId: 'request-1', storedDigest: firstDigest,
    requestId: 'request-2', requestDigest: firstDigest }), 'CONFLICT');
  assert.throws(() => requestReplayDisposition({ storedRequestId: null, storedDigest: null,
    requestId: ' ', requestDigest: firstDigest }), persistenceError('REQUEST_IDENTITY_INVALID'));
  assert.throws(() => requestReplayDisposition({ storedRequestId: null, storedDigest: null,
    requestId: 'request-1', requestDigest: Buffer.alloc(31) }), persistenceError('REQUEST_IDENTITY_INVALID'));
  assert.throws(() => requestReplayDisposition({ storedRequestId: null, storedDigest: null,
    requestId: 'request-1', requestDigest: undefined }), persistenceError('REQUEST_IDENTITY_INVALID'));
  assert.throws(() => requestReplayDisposition({ storedRequestId: 'request-1', storedDigest: null,
    requestId: 'request-1', requestDigest: firstDigest }), persistenceError('STORED_REQUEST_IDENTITY_INCONSISTENT'));
});
