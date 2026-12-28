import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listDispatchableBuildJobs,
  reclaimExpiredBuildLeases,
} from '../dist/src/services/build/build-dispatcher.service.js';

function sqlText(query) {
  return Array.isArray(query?.strings) ? query.strings.join(' ') : String(query?.sql ?? query);
}

test('listDispatchableBuildJobs returns pending jobs and rejects invalid limit', async () => {
  const sample = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      executionId: '22222222-2222-4222-8222-222222222222',
      profile: 'cpp20',
      currentAttemptId: null,
      currentGeneration: 0n,
      retryBudget: 2,
      deadlineAt: new Date('2026-12-20T12:00:00.000Z'),
      createdAt: new Date('2026-12-20T00:00:00.000Z'),
    },
  ];
  let capturedSql = '';
  const db = {
    async $queryRaw(query) {
      capturedSql = sqlText(query);
      return sample;
    },
  };

  const rows = await listDispatchableBuildJobs(db, { limit: 10, profile: 'cpp20' });
  assert.match(capturedSql, /status\s*=\s*'QUEUED'/);
  assert.doesNotMatch(capturedSql, /status\s*=\s*'PENDING'/);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].profile, 'cpp20');

  await assert.rejects(
    () => listDispatchableBuildJobs(db, { limit: 0 }),
    /DISPATCHER_LIMIT_INVALID/,
  );
});

test('reclaimExpiredBuildLeases fences expired attempt in lock order, transitions cancellable grant, and isolates errors', async () => {
  const lockOrder = [];
  const insertedParams = [];
  const candidates = [
    {
      buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      generation: 1n,
      hostId: 'host-1',
      grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      grantStatus: 'CONSUMED',
      leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
    },
    {
      buildJobId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      executionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      buildAttemptId: '99999999-9999-4999-8999-999999999999',
      generation: 2n,
      hostId: 'host-2',
      grantId: '88888888-8888-4888-8888-888888888888',
      grantStatus: 'ISSUED',
      leaseUntil: new Date('2026-12-19T00:01:00.000Z'),
    },
  ];

  const db = {
    async $queryRaw() {
      return candidates;
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) {
            lockOrder.push(`parent:${query.values[0]}`);
            return [{ id: query.values[0] }];
          }
          if (sql.includes('FROM build_jobs')) {
            lockOrder.push(`job:${query.values[0]}`);
            return [{ id: query.values[0] }];
          }
          if (sql.includes('FROM build_attempts')) {
            lockOrder.push(`attempt:${query.values[0]}`);
            return [{
              id: query.values[0],
              runtimeIdentity: `build:${query.values[0]}:${query.values[2]}`,
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: null,
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
              leaseExpired: true,
            }];
          }
          if (sql.includes('UPDATE build_attempts')) {
            const id = query.values[0];
            if (id === '99999999-9999-4999-8999-999999999999') {
              throw new Error('DB_LOCK_TIMEOUT');
            }
            return [{ id }];
          }
          if (sql.includes('UPDATE host_launch_grants')) {
            assert.match(sql, /"buildAttemptId"\s*=/);
            assert.match(sql, /generation\s*=/);
            assert.match(sql, /status IN \('ISSUED'::"HostLaunchGrantStatus", 'CONSUMED'::"HostLaunchGrantStatus"\)/);
            assert.match(sql, /RETURNING id::text AS id, "hostId"/);
            assert.equal(query.values[0], candidates[0].buildAttemptId);
            assert.equal(query.values[1], candidates[0].generation);
            return [{ id: '12121212-1212-4121-8121-121212121212', hostId: 'host-live-1' }];
          }
          if (sql.includes('INSERT INTO host_agent_commands')) {
            insertedParams.push(query.values);
            return [{ commandId: '77777777-7777-4777-8777-777777777777' }];
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db, { limit: 20 });
  assert.deepEqual(lockOrder.slice(0, 3), [
    `parent:${candidates[0].executionId}`,
    `job:${candidates[0].buildJobId}`,
    `attempt:${candidates[0].buildAttemptId}`,
  ]);
  assert.equal(result.scanned, 2);
  assert.equal(result.fenced, 1);
  assert.equal(result.cancelCommandsEnqueued, 1);
  assert.equal(result.settledNoGrant, 0);
  assert.equal(result.reservationsReleased, 0);
  assert.equal(result.unresolved, 0);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].buildAttemptId, '99999999-9999-4999-8999-999999999999');
  assert.equal(result.failed[0].code, 'DB_LOCK_TIMEOUT');
  assert.equal(insertedParams.length, 1);
  assert.equal(insertedParams[0][1], 'host-live-1');
  assert.equal(insertedParams[0][6], '12121212-1212-4121-8121-121212121212');
});

test('reclaim skips a candidate when the current lease no longer qualifies for fencing', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    generation: 1n,
    hostId: 'host-1',
    grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    grantStatus: 'CONSUMED',
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };

  const writes = [];
  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) return [{ id: candidate.executionId }];
          if (sql.includes('FROM build_jobs')) return [{ id: candidate.buildJobId }];
          if (sql.includes('FROM build_attempts')) {
            return [{
              id: candidate.buildAttemptId,
              runtimeIdentity: 'build:x:1',
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: null,
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
              leaseExpired: true,
            }];
          }
          writes.push(sql);
          assert.match(sql, /UPDATE build_attempts/);
          assert.match(sql, /generation\s*=/);
          assert.match(sql, /"leaseUntil"\s+IS NOT NULL/);
          assert.match(sql, /"leaseUntil"\s*<=\s*clock_timestamp\(\)/);
          assert.equal(query.values[0], candidate.buildAttemptId);
          assert.equal(query.values[1], candidate.generation);
          return [];
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 0);
  assert.equal(result.cancelCommandsEnqueued, 0);
  assert.equal(result.settledNoGrant, 0);
  assert.equal(result.unresolved, 0);
  assert.deepEqual(result.failed, []);
  assert.equal(writes.length, 1);
});

test('reclaim discovers and cancels a late-issued grant absent from the initial scan snapshot', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    generation: 3n,
    hostId: null,
    grantId: null,
    grantStatus: null,
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };
  const liveGrantId = '34343434-3434-4343-8343-343434343434';
  const inserted = [];

  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) return [{ id: candidate.executionId }];
          if (sql.includes('FROM build_jobs')) return [{ id: candidate.buildJobId }];
          if (sql.includes('FROM build_attempts')) {
            return [{
              id: candidate.buildAttemptId,
              runtimeIdentity: 'build:c:3',
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: null,
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: candidate.leaseUntil,
              leaseExpired: true,
            }];
          }
          if (sql.includes('UPDATE build_attempts')) return [{ id: candidate.buildAttemptId }];
          if (sql.includes('UPDATE host_launch_grants')) return [{ id: liveGrantId, hostId: 'host-late' }];
          if (sql.includes('INSERT INTO host_agent_commands')) {
            inserted.push(query.values);
            return [{ commandId: '56565656-5656-4565-8565-565656565656' }];
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 1);
  assert.equal(result.cancelCommandsEnqueued, 1);
  assert.equal(result.settledNoGrant, 0);
  assert.deepEqual(result.failed, []);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0][1], 'host-late');
  assert.equal(inserted[0][6], liveGrantId);
  assert.equal(inserted[0][7], `lease-expired:${candidate.buildAttemptId}:g3`);
});

test('reclaim does not enqueue CANCEL_BUILD or auto-settle when a non-cancellable grant already exists', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    generation: 1n,
    hostId: 'host-stale',
    grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    grantStatus: 'CANCEL_REQUESTED',
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };
  const ops = [];

  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) return [{ id: candidate.executionId }];
          if (sql.includes('FROM build_jobs')) return [{ id: candidate.buildJobId }];
          if (sql.includes('FROM build_attempts')) {
            return [{
              id: candidate.buildAttemptId,
              runtimeIdentity: 'build:c:1',
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: null,
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: candidate.leaseUntil,
              leaseExpired: true,
            }];
          }
          if (sql.includes('UPDATE build_attempts')) {
            ops.push('fence');
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE host_launch_grants')) {
            ops.push('update_grant');
            return [];
          }
          if (sql.includes('FROM host_launch_grants')) {
            ops.push('check_grant');
            return [{ id: candidate.grantId, status: 'CANCEL_REQUESTED' }];
          }
          throw new Error(`Must not settle or enqueue when grant exists: ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 1);
  assert.equal(result.cancelCommandsEnqueued, 0);
  assert.equal(result.settledNoGrant, 0);
  assert.equal(result.reservationsReleased, 0);
  assert.equal(result.unresolved, 0);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(ops, ['fence', 'update_grant', 'check_grant']);
});

test('reclaim settles, releases reservation, and closes job/artifact when launchGrantedAt is set without grant or workspace auth', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'f2df3fde-0000-4000-8000-000000000001',
    generation: 1n,
    hostId: null,
    grantId: null,
    grantStatus: null,
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };
  const ops = [];
  let evidenceInsertValues = null;

  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) return [{ id: candidate.executionId }];
          if (sql.includes('FROM build_jobs')) return [{ id: candidate.buildJobId }];
          if (sql.includes('FROM build_attempts')) {
            return [{
              id: candidate.buildAttemptId,
              runtimeIdentity: `build:${candidate.buildAttemptId}:1`,
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: null,
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: candidate.leaseUntil,
              leaseExpired: true,
            }];
          }
          if (sql.includes('UPDATE build_attempts') && sql.includes('"fencedAt" = clock_timestamp()')) {
            ops.push('fence');
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE host_launch_grants')) {
            ops.push('update_grant');
            return [];
          }
          if (sql.includes('FROM host_launch_grants')) {
            ops.push('check_grant');
            return [];
          }
          if (sql.includes('FROM host_workspace_authorizations')) {
            ops.push('check_auth');
            return [];
          }
          if (sql.includes('FROM runtime_settlement_evidence')) {
            ops.push('check_evidence');
            return [];
          }
          if (sql.includes('INSERT INTO runtime_settlement_evidence')) {
            ops.push('insert_evidence');
            evidenceInsertValues = query.values;
            return [];
          }
          if (sql.includes('UPDATE build_attempts') && sql.includes("'SETTLED'")) {
            ops.push('settle_attempt');
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE execution_reservations')) {
            ops.push('release_reservation');
            return [{ id: '10101010-1010-4010-8010-101010101010' }];
          }
          if (sql.includes('UPDATE build_jobs')) {
            ops.push('close_job');
            assert.match(sql, /"retryBudget"\s*=\s*0/);
            return [{ id: candidate.buildJobId }];
          }
          if (sql.includes('UPDATE execution_artifacts')) {
            ops.push('close_artifact');
            return [{ id: '20202020-2020-4020-8020-202020202020' }];
          }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 1);
  assert.equal(result.cancelCommandsEnqueued, 0);
  assert.equal(result.settledNoGrant, 1);
  assert.equal(result.reservationsReleased, 1);
  assert.equal(result.unresolved, 0);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(ops, [
    'fence',
    'update_grant',
    'check_grant',
    'check_auth',
    'check_evidence',
    'insert_evidence',
    'settle_attempt',
    'release_reservation',
    'close_job',
    'close_artifact',
  ]);
  // Verify evidence flags when launchGrantedAt IS NOT NULL:
  // [id, evidenceId, executionId, generation, runtimeIdentity, buildAttemptId, noLaunch, fencing, termination, digest, ref]
  assert.equal(evidenceInsertValues[1], `lease-expired-no-grant:${candidate.buildAttemptId}:g1`);
  assert.equal(evidenceInsertValues[6], false);
  assert.equal(evidenceInsertValues[7], true);
  assert.equal(evidenceInsertValues[8], true);
  assert.equal(evidenceInsertValues[9].length, 32);
  assert.equal(evidenceInsertValues[10], `reclaim:no-grant:${candidate.buildAttemptId}:g1`);
});

test('reclaim fails closed to UNRESOLVED without releasing reservation when workspace auth succeeded without grant', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    generation: 1n,
    hostId: null,
    grantId: null,
    grantStatus: null,
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };
  const ops = [];

  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) return [{ id: candidate.executionId }];
          if (sql.includes('FROM build_jobs')) return [{ id: candidate.buildJobId }];
          if (sql.includes('FROM build_attempts')) {
            return [{
              id: candidate.buildAttemptId,
              runtimeIdentity: `build:${candidate.buildAttemptId}:1`,
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: null,
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: candidate.leaseUntil,
              leaseExpired: true,
            }];
          }
          if (sql.includes('UPDATE build_attempts') && sql.includes('"fencedAt" = clock_timestamp()')) {
            ops.push('fence');
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE host_launch_grants')) return [];
          if (sql.includes('FROM host_launch_grants')) return [];
          if (sql.includes('FROM host_workspace_authorizations')) {
            ops.push('check_auth');
            return [{ id: 'auth-1' }];
          }
          if (sql.includes('UPDATE build_attempts') && sql.includes("'UNRESOLVED'")) {
            ops.push('mark_unresolved');
            return [{ id: candidate.buildAttemptId }];
          }
          throw new Error(`Must not settle or release reservation when workspace is authorized: ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 1);
  assert.equal(result.settledNoGrant, 0);
  assert.equal(result.reservationsReleased, 0);
  assert.equal(result.unresolved, 1);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(ops, ['fence', 'check_auth', 'mark_unresolved']);
});

test('reclaim recovers an already-fenced PENDING no-grant attempt without double-counting fenced or closing retryable job', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'f2df3fde-0000-4000-8000-000000000002',
    generation: 1n,
    hostId: null,
    grantId: null,
    grantStatus: null,
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };
  const ops = [];

  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('FROM interactive_executions')) return [{ id: candidate.executionId }];
          if (sql.includes('FROM build_jobs')) return [{ id: candidate.buildJobId }];
          if (sql.includes('FROM build_attempts')) {
            return [{
              id: candidate.buildAttemptId,
              runtimeIdentity: `build:${candidate.buildAttemptId}:1`,
              launchGrantedAt: new Date('2026-12-18T23:55:00.000Z'),
              fencedAt: new Date('2026-12-19T00:05:00.000Z'),
              completedAt: null,
              settlementStatus: 'PENDING',
              leaseUntil: candidate.leaseUntil,
              leaseExpired: true,
            }];
          }
          if (sql.includes('UPDATE host_launch_grants')) return [];
          if (sql.includes('FROM host_launch_grants')) return [];
          if (sql.includes('FROM host_workspace_authorizations')) return [];
          if (sql.includes('FROM runtime_settlement_evidence')) return [];
          if (sql.includes('INSERT INTO runtime_settlement_evidence')) {
            ops.push('insert_evidence');
            return [];
          }
          if (sql.includes('UPDATE build_attempts') && sql.includes("'SETTLED'")) {
            ops.push('settle_attempt');
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE execution_reservations')) {
            ops.push('release_reservation');
            return [{ id: 'res-1' }];
          }
          if (sql.includes('UPDATE build_jobs')) {
            ops.push('close_job_skipped');
            return [];
          }
          throw new Error(`Unexpected SQL (artifact must stay intact when job did not close): ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 0);
  assert.equal(result.cancelCommandsEnqueued, 0);
  assert.equal(result.settledNoGrant, 1);
  assert.equal(result.reservationsReleased, 1);
  assert.equal(result.unresolved, 0);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(ops, ['insert_evidence', 'settle_attempt', 'release_reservation', 'close_job_skipped']);
});
