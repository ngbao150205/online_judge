import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileParentLifecycles } from '../dist/src/services/build/parent-lifecycle.service.js';

function sqlText(query) {
  return Array.isArray(query?.strings) ? query.strings.join(' ') : String(query?.sql ?? query);
}

function makeStoppingDb({ closeCause, settlement, buildStatus = 'RUNNING', failureKind = null, currentAttemptId = '33333333-3333-4333-8333-333333333333', attemptSettlement = 'SETTLED', jobCancelled = true }) {
  const execId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const createdFinal = [];
  const outboxEvents = [];
  let effectiveJobStatus = buildStatus;

  const db = {
    async $queryRaw() {
      return [{ id: execId }];
    },
    async $transaction(fn) {
      let version = 3n;
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions') && sql.includes('FOR UPDATE')) {
            return [{
              id: execId, userId: 'u1', status: 'STOPPING', gateClosedAt: new Date(), closeCause,
              cancellationId: 'cancel:1', cancelGeneration: 1n, version,
              deadlineAt: new Date(Date.now() + 60_000), deadlineElapsed: false,
            }];
          }
          if (sql.includes('FROM interactive_executions')) {
            return [{
              type: 'PLAYGROUND', interactiveRequired: true, checkerRequired: false,
              interactiveDisposition: null, checkerDisposition: null, snapshotCount: 0, policyVersion: 'v1',
            }];
          }
          if (sql.includes('FROM build_jobs')) {
            return [{ id: jobId, status: effectiveJobStatus, failureKind, failureCode: null, currentAttemptId, currentGeneration: 1n, selectedArtifactId: null }];
          }
          if (sql.includes('FROM build_attempts')) {
            return currentAttemptId ? [{ id: currentAttemptId, settlementStatus: attemptSettlement }] : [];
          }
          if (sql.includes('FROM host_launch_grants')) return [];
          if (sql.includes('UPDATE build_jobs')) {
            if (jobCancelled) {
              effectiveJobStatus = 'CANCELLED';
              return [{ id: jobId }];
            }
            return [];
          }
          if (sql.includes('UPDATE execution_artifacts')) return [{ id: 'art-1' }];
          if (sql.includes('FROM interactive_sessions')) return [{ count: 0n }];
          if (sql.includes('FROM checker_executions')) return [{ count: 0n }];
          if (sql.includes('UPDATE interactive_executions')) {
            version += 1n;
            return [{ version }];
          }
          if (sql.includes('execution_runtime_settlement')) {
            return [{ settlement, logicalWorkClosed: true }];
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
        interactiveExecution: {
          async findUnique() {
            return { type: 'PLAYGROUND', interactiveRequired: true, checkerRequired: false, interactiveDisposition: 'CANCELLED', checkerDisposition: null, closeCause };
          },
          async updateMany(args) {
            assert.equal(args.where.version, 4n);
            return { count: 1 };
          },
        },
        buildJob: { async findUnique() { return { status: effectiveJobStatus, failureKind }; } },
        interactiveSession: { async findUnique() { return null; } },
        checkerExecution: { async findUnique() { return null; } },
        executionFinalResult: {
          async create(args) {
            createdFinal.push(args.data);
            return args.data;
          },
        },
        executionOutbox: {
          async create(args) {
            outboxEvents.push(args.data);
            return args.data;
          },
        },
      });
    },
  };
  return { db, createdFinal, outboxEvents };
}

test('reconcileParentLifecycles advances BUILDING to DISPATCHING on SUCCEEDED build with READY artifact', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const artId = '33333333-3333-4333-8333-333333333333';
  let casCalled = false;

  const db = {
    async $queryRaw() { return [{ id: execId }]; },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions') && sql.includes('FOR UPDATE')) {
            return [{
              id: execId, userId: 'u1', status: 'BUILDING', gateClosedAt: null, closeCause: null,
              cancellationId: null, cancelGeneration: 0n, version: 1n,
              deadlineAt: new Date(Date.now() + 60_000), deadlineElapsed: false,
            }];
          }
          if (sql.includes('FROM interactive_executions')) {
            return [{
              type: 'PLAYGROUND', interactiveRequired: true, checkerRequired: false,
              interactiveDisposition: null, checkerDisposition: null, snapshotCount: 0, policyVersion: 'v1',
            }];
          }
          if (sql.includes('FROM build_jobs')) {
            return [{ id: jobId, status: 'SUCCEEDED', failureKind: null, failureCode: null, currentAttemptId: null, currentGeneration: 1n, selectedArtifactId: artId }];
          }
          if (sql.includes('FROM execution_artifacts')) return [{ lifecycle: 'READY' }];
          throw new Error(`Unexpected query: ${sql}`);
        },
        async $executeRaw(query) {
          assert.equal(query.values[0], 'DISPATCHING');
          assert.equal(query.values[1], execId);
          assert.equal(query.values[2], 1n);
          assert.equal(query.values[3], 'BUILDING');
          casCalled = true;
          return 1;
        },
      });
    },
  };

  const res = await reconcileParentLifecycles(db);
  assert.equal(casCalled, true);
  assert.equal(res.scanned, 1);
  assert.equal(res.advancedToDispatching, 1);
  assert.deepEqual(res.failed, []);
});

test('reconcileParentLifecycles finalizes STOPPING USER_STOP with settled build to CANCELLED', async () => {
  const { db, createdFinal, outboxEvents } = makeStoppingDb({ closeCause: 'USER_STOP', settlement: 'SETTLED' });
  const res = await reconcileParentLifecycles(db);
  assert.deepEqual(res.failed, []);
  assert.equal(res.finalizedCancelled, 1);
  assert.equal(createdFinal[0]?.parentStatus, 'CANCELLED');
  assert.equal(createdFinal[0]?.buildStatus, 'CANCELLED');
  assert.equal(createdFinal[0]?.runtimeSettlement, 'SETTLED');
  assert.equal(outboxEvents[0]?.eventType, 'PARENT_FINALIZED');
});

test('reconcileParentLifecycles finalizes STOPPING PARENT_DEADLINE to EXPIRED when settled', async () => {
  const { db, createdFinal } = makeStoppingDb({ closeCause: 'PARENT_DEADLINE', settlement: 'SETTLED', buildStatus: 'PENDING', currentAttemptId: null });
  const res = await reconcileParentLifecycles(db);
  assert.deepEqual(res.failed, []);
  assert.equal(res.finalizedExpired, 1);
  assert.equal(createdFinal[0]?.parentStatus, 'EXPIRED');
  assert.equal(createdFinal[0]?.buildStatus, 'CANCELLED');
});

test('reconcileParentLifecycles finalizes STOPPING USER_STOP to INTERRUPTED when UNRESOLVED', async () => {
  const { db, createdFinal } = makeStoppingDb({ closeCause: 'USER_STOP', settlement: 'UNRESOLVED', attemptSettlement: 'UNRESOLVED', buildStatus: 'FAILED', failureKind: 'SYSTEM_ERROR', jobCancelled: false });
  const res = await reconcileParentLifecycles(db);
  assert.deepEqual(res.failed, []);
  assert.equal(res.finalizedInterrupted, 1);
  assert.equal(createdFinal[0]?.parentStatus, 'INTERRUPTED');
  assert.equal(createdFinal[0]?.runtimeSettlement, 'UNRESOLVED');
});

test('reconcileParentLifecycles finalizes STOPPING SYSTEM_FAILURE to SYSTEM_ERROR', async () => {
  const { db, createdFinal } = makeStoppingDb({ closeCause: 'SYSTEM_FAILURE', settlement: 'SETTLED', buildStatus: 'FAILED', failureKind: 'BUILD_TIMEOUT', jobCancelled: false });
  const res = await reconcileParentLifecycles(db);
  assert.deepEqual(res.failed, []);
  assert.equal(res.finalizedSystemError, 1);
  assert.equal(createdFinal[0]?.parentStatus, 'SYSTEM_ERROR');
  assert.equal(createdFinal[0]?.buildFailureKind, 'BUILD_TIMEOUT');
});

test('reconcileParentLifecycles transitions PLAYGROUND COMPILE_ERROR BUILDING -> FINALIZING -> COMPLETED', async () => {
  const execId = '11111111-1111-4111-8111-111111111111';
  const jobId = '22222222-2222-4222-8222-222222222222';
  const createdFinal = [];
  const outboxEvents = [];

  const db = {
    async $queryRaw() { return [{ id: execId }]; },
    async $transaction(fn) {
      let status = 'BUILDING';
      let version = 1n;
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions') && sql.includes('FOR UPDATE')) {
            return [{
              id: execId, userId: 'u1', status, gateClosedAt: null, closeCause: null,
              cancellationId: null, cancelGeneration: 0n, version,
              deadlineAt: new Date(Date.now() + 60_000), deadlineElapsed: false,
            }];
          }
          if (sql.includes('FROM interactive_executions')) {
            return [{
              type: 'PLAYGROUND', interactiveRequired: true, checkerRequired: false,
              interactiveDisposition: null, checkerDisposition: null, snapshotCount: 0, policyVersion: 'v1',
            }];
          }
          if (sql.includes('FROM build_jobs')) {
            return [{ id: jobId, status: 'FAILED', failureKind: 'COMPILE_ERROR', failureCode: null, currentAttemptId: null, currentGeneration: 1n, selectedArtifactId: null }];
          }
          if (sql.includes('execution_runtime_settlement')) {
            return [{ settlement: 'SETTLED', logicalWorkClosed: true }];
          }
          if (sql.includes('FROM interactive_sessions')) return [{ count: 0n }];
          if (sql.includes('FROM checker_executions')) return [{ count: 0n }];
          if (sql.includes('UPDATE interactive_executions')) {
            version += 1n;
            return [{ version }];
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
        async $executeRaw(query) {
          assert.equal(query.values[0], 'FINALIZING');
          status = 'FINALIZING';
          version += 1n;
          return 1;
        },
        interactiveExecution: {
          async findUnique() {
            return { type: 'PLAYGROUND', interactiveRequired: true, checkerRequired: false, interactiveDisposition: 'NOT_STARTED', checkerDisposition: null, closeCause: null };
          },
          async updateMany(args) {
            if (args.where.gateClosedAt === null) return { count: 1 };
            assert.equal(args.data.status, 'COMPLETED');
            status = 'COMPLETED';
            version += 1n;
            return { count: 1 };
          },
        },
        buildJob: { async findUnique() { return { status: 'FAILED', failureKind: 'COMPILE_ERROR' }; } },
        interactiveSession: { async findUnique() { return null; } },
        checkerExecution: { async findUnique() { return null; } },
        executionFinalResult: {
          async create(args) {
            createdFinal.push(args.data);
            return args.data;
          },
        },
        executionOutbox: {
          async create(args) {
            outboxEvents.push(args.data);
            return args.data;
          },
        },
      });
    },
  };

  const res = await reconcileParentLifecycles(db);
  assert.deepEqual(res.failed, []);
  assert.equal(res.finalizedCompleted, 1);
  assert.equal(createdFinal[0]?.parentStatus, 'COMPLETED');
  assert.equal(createdFinal[0]?.buildStatus, 'FAILED');
  assert.equal(createdFinal[0]?.buildFailureKind, 'COMPILE_ERROR');
  assert.equal(createdFinal[0]?.officialState, null);
  assert.equal(outboxEvents[0]?.eventType, 'PARENT_FINALIZED');
});
