import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listDispatchableBuildJobs,
  reclaimExpiredBuildLeases,
} from '../dist/src/services/build/build-dispatcher.service.js';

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
      capturedSql = String(query?.sql ?? (query?.strings ?? []).join('?'));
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

test('reclaimExpiredBuildLeases fences expired attempt, transitions cancellable grant, and isolates errors', async () => {
  const calls = [];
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
      const tx = {
        async $queryRaw(query) {
          const sql = Array.isArray(query?.strings) ? query.strings.join(' ') : String(query);
          calls.push(sql);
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
          return [];
        },
      };
      return fn(tx);
    },
  };

  const result = await reclaimExpiredBuildLeases(db, { limit: 20 });
  assert.equal(result.scanned, 2);
  assert.equal(result.fenced, 1);
  assert.equal(result.cancelCommandsEnqueued, 1);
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
          const sql = query.strings.join(' ');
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
          const sql = query.strings.join(' ');
          if (sql.includes('UPDATE build_attempts')) {
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE host_launch_grants')) {
            return [{ id: liveGrantId, hostId: 'host-late' }];
          }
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
  assert.deepEqual(result.failed, []);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0][1], 'host-late');
  assert.equal(inserted[0][6], liveGrantId);
  assert.equal(inserted[0][7], `lease-expired:${candidate.buildAttemptId}:g3`);
});

test('reclaim does not enqueue CANCEL_BUILD when no grant transitions out of ISSUED or CONSUMED', async () => {
  const candidate = {
    buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    generation: 1n,
    hostId: 'host-stale',
    grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    grantStatus: 'CONSUMED',
    leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
  };
  const calls = [];

  const db = {
    async $queryRaw() {
      return [candidate];
    },
    async $transaction(fn) {
      return fn({
        async $queryRaw(query) {
          const sql = query.strings.join(' ');
          calls.push(sql);
          if (sql.includes('UPDATE build_attempts')) {
            return [{ id: candidate.buildAttemptId }];
          }
          if (sql.includes('UPDATE host_launch_grants')) {
            return [];
          }
          throw new Error(`Must not execute SQL when grant did not transition: ${sql}`);
        },
      });
    },
  };

  const result = await reclaimExpiredBuildLeases(db);
  assert.equal(result.scanned, 1);
  assert.equal(result.fenced, 1);
  assert.equal(result.cancelCommandsEnqueued, 0);
  assert.deepEqual(result.failed, []);
  assert.equal(calls.length, 2);
});
