import test from 'node:test';
import assert from 'node:assert/strict';
import { stopExecutionService } from '../dist/src/services/execution/stop.service.js';
import { consumeParentCancellationEvents } from '../dist/src/services/build/parent-cancellation-consumer.service.js';

function sqlText(query) {
  return Array.isArray(query?.strings) ? query.strings.join(' ') : String(query?.sql ?? query);
}

test('stopExecutionService rejects non-owner with 404 EXECUTION_NOT_FOUND without closing gate', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  let writeAttempted = false;
  const db = {
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('UPDATE interactive_executions')) {
            writeAttempted = true;
          }
          return [{
            id: execId,
            userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            status: 'BUILDING',
            gateClosedAt: null,
            closeCause: null,
            cancellationId: null,
            cancelGeneration: 0n,
            version: 1n,
            deadlineAt: new Date(Date.now() + 60_000),
            deadlineElapsed: false,
          }];
        },
        async $executeRaw() {
          writeAttempted = true;
          return 0;
        },
      });
    },
  };

  await assert.rejects(
    () => stopExecutionService({ userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', executionId: execId }, db),
    (err) => err.statusCode === 404 && err.code === 'EXECUTION_NOT_FOUND',
  );
  assert.equal(writeAttempted, false);
});

test('stopExecutionService returns idempotent replay when same cancellationId already closed gate', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const closedAt = new Date('2026-12-28T10:00:00.000Z');
  const db = {
    async $transaction(fn) {
      return fn({
        async $queryRaw() {
          return [{
            id: execId,
            userId,
            status: 'STOPPING',
            gateClosedAt: closedAt,
            closeCause: 'USER_STOP',
            cancellationId: `user-stop:${execId}`,
            cancelGeneration: 1n,
            version: 2n,
            deadlineAt: new Date(Date.now() + 60_000),
            deadlineElapsed: false,
          }];
        },
      });
    },
  };

  const res = await stopExecutionService({ userId, executionId: execId }, db);
  assert.equal(res.closed, false);
  assert.equal(res.replayed, true);
  assert.equal(res.status, 'STOPPING');
  assert.equal(res.cancelGeneration, '1');
  assert.equal(res.gateClosedAt, closedAt.toISOString());
});

test('consumeParentCancellationEvents cancels BuildRequested, settles unlaunched build, releases reservation, and ACKs event', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const attemptId = '33333333-3333-4333-8333-333333333333';
  const eventRowId = '44444444-4444-4444-8444-444444444444';
  const ops = [];
  let evidenceValues = null;

  const db = {
    async $queryRaw(query) {
      const sql = sqlText(query);
      if (sql.includes('WITH candidates AS')) {
        return [{ id: eventRowId, eventId: `parent-cancel:${execId}:u1`, executionId: execId, payload: {}, attempts: 1 }];
      }
      throw new Error(`Unexpected root SQL: ${sql}`);
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) {
            ops.push('lock_parent');
            return [{
              id: execId,
              status: 'STOPPING',
              closeCause: 'USER_STOP',
              cancellationId: 'u1',
              interactiveRequired: true,
              checkerRequired: true,
              interactiveDisposition: null,
              checkerDisposition: null,
            }];
          }
          if (sql.includes('UPDATE execution_outbox') && sql.includes('"cancelledAt"')) {
            ops.push('cancel_build_requested');
            return [{ id: 'outbox-build-1' }];
          }
          if (sql.includes('FROM build_jobs')) {
            ops.push('lock_job');
            return [{ id: jobId, status: 'QUEUED', currentAttemptId: attemptId, currentGeneration: 1n }];
          }
          if (sql.includes('FROM build_attempts')) {
            ops.push('lock_attempt');
            return [{
              id: attemptId,
              generation: 1n,
              runtimeIdentity: null,
              launchGrantedAt: null,
              fencedAt: null,
              settlementStatus: 'PENDING',
            }];
          }
          if (sql.includes('UPDATE host_launch_grants')) return [];
          if (sql.includes('FROM host_launch_grants')) return [];
          if (sql.includes('FROM host_workspace_authorizations')) return [];
          if (sql.includes('FROM runtime_settlement_evidence')) return [];
          if (sql.includes('INSERT INTO runtime_settlement_evidence')) {
            ops.push('insert_evidence');
            evidenceValues = query.values;
            return [];
          }
          if (sql.includes('UPDATE build_attempts') && sql.includes("'SETTLED'")) {
            ops.push('settle_attempt');
            return [{ id: attemptId }];
          }
          if (sql.includes('UPDATE execution_reservations')) {
            ops.push('release_reservation');
            return [{ id: 'res-1' }];
          }
          if (sql.includes('UPDATE build_jobs')) {
            ops.push('cancel_job');
            return [{ id: jobId }];
          }
          if (sql.includes('UPDATE execution_artifacts')) {
            ops.push('fail_artifact');
            return [{ id: 'art-1' }];
          }
          if (sql.includes('UPDATE execution_outbox') && sql.includes('"acknowledgedAt"')) {
            ops.push('ack_event');
            return [{ id: eventRowId }];
          }
          throw new Error(`Unexpected tx SQL: ${sql}`);
        },
      });
    },
  };

  const res = await consumeParentCancellationEvents(db);
  assert.equal(res.claimed, 1);
  assert.equal(res.acknowledged, 1);
  assert.equal(res.buildRequestsCancelled, 1);
  assert.equal(res.cancelCommandsEnqueued, 0);
  assert.equal(res.settledNoGrant, 1);
  assert.equal(res.reservationsReleased, 1);
  assert.equal(res.buildJobsCancelled, 1);
  assert.equal(res.unresolved, 0);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(ops, [
    'lock_parent',
    'cancel_build_requested',
    'lock_job',
    'lock_attempt',
    'insert_evidence',
    'settle_attempt',
    'release_reservation',
    'cancel_job',
    'fail_artifact',
    'ack_event',
  ]);
  // noLaunchVerified = true when launchGrantedAt is null
  assert.equal(evidenceValues[6], true);
  assert.equal(evidenceValues[7], false);
  assert.equal(evidenceValues[8], false);
});

test('consumeParentCancellationEvents fails closed to UNRESOLVED if authorized workspace exists without grant', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const attemptId = '33333333-3333-4333-8333-333333333333';
  const eventRowId = '44444444-4444-4444-8444-444444444444';

  const db = {
    async $queryRaw() {
      return [{ id: eventRowId, eventId: `parent-cancel:${execId}:u2`, executionId: execId, payload: {}, attempts: 1 }];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) {
            return [{ id: execId, status: 'STOPPING', closeCause: 'USER_STOP', cancellationId: 'u2', interactiveRequired: true, checkerRequired: false, interactiveDisposition: null, checkerDisposition: null }];
          }
          if (sql.includes('UPDATE execution_outbox') && sql.includes('"cancelledAt"')) return [];
          if (sql.includes('FROM build_jobs')) return [{ id: jobId, status: 'RUNNING', currentAttemptId: attemptId, currentGeneration: 1n }];
          if (sql.includes('FROM build_attempts')) return [{ id: attemptId, generation: 1n, runtimeIdentity: 'build:x:1', launchGrantedAt: new Date(), fencedAt: null, settlementStatus: 'PENDING' }];
          if (sql.includes('UPDATE host_launch_grants')) return [];
          if (sql.includes('FROM host_launch_grants')) return [];
          if (sql.includes('FROM host_workspace_authorizations')) return [{ id: 'auth-1' }];
          if (sql.includes('UPDATE build_attempts') && sql.includes("'UNRESOLVED'")) return [{ id: attemptId }];
          if (sql.includes('UPDATE execution_outbox') && sql.includes('"acknowledgedAt"')) return [{ id: eventRowId }];
          throw new Error(`Unexpected SQL: ${sql}`);
        },
      });
    },
  };

  const res = await consumeParentCancellationEvents(db);
  assert.equal(res.acknowledged, 1);
  assert.equal(res.unresolved, 1);
  assert.equal(res.settledNoGrant, 0);
  assert.equal(res.reservationsReleased, 0);
  assert.equal(res.buildJobsCancelled, 0);
});

test('consumeParentCancellationEvents cancels unattempted PENDING build_job when no attempts or grants exist', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const eventRowId = '44444444-4444-4444-8444-444444444444';

  const db = {
    async $queryRaw() {
      return [{ id: eventRowId, eventId: `parent-cancel:${execId}:u3`, executionId: execId, payload: {}, attempts: 1 }];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) {
            return [{ id: execId, status: 'STOPPING', closeCause: 'USER_STOP', cancellationId: 'u3', interactiveRequired: true, checkerRequired: false, interactiveDisposition: null, checkerDisposition: null }];
          }
          if (sql.includes('UPDATE execution_outbox') && sql.includes('"cancelledAt"')) return [{ id: 'outbox-1' }];
          if (sql.includes('FROM build_jobs')) return [{ id: jobId, status: 'PENDING', currentAttemptId: null, currentGeneration: 0n }];
          if (sql.includes('UPDATE host_launch_grants')) return [];
          if (sql.includes('FROM build_attempts')) return [];
          if (sql.includes('FROM host_launch_grants')) return [];
          if (sql.includes('UPDATE build_jobs')) return [{ id: jobId }];
          if (sql.includes('UPDATE execution_outbox') && sql.includes('"acknowledgedAt"')) return [{ id: eventRowId }];
          throw new Error(`Unexpected SQL: ${sql}`);
        },
      });
    },
  };

  const res = await consumeParentCancellationEvents(db);
  assert.equal(res.acknowledged, 1);
  assert.equal(res.buildRequestsCancelled, 1);
  assert.equal(res.buildJobsCancelled, 1);
  assert.equal(res.settledNoGrant, 0);
  assert.deepEqual(res.failed, []);
});
