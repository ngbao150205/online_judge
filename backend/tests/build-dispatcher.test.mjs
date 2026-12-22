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

test('reclaimExpiredBuildLeases fences expired attempt, requests cancel, and isolates errors', async () => {
  const calls = [];
  const candidates = [
    {
      buildJobId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      executionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      buildAttemptId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      generation: 1n,
      hostId: 'host-1',
      grantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      grantStatus: 'ACTIVE',
      leaseUntil: new Date('2026-12-19T00:00:00.000Z'),
    },
    {
      buildJobId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      executionId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      buildAttemptId: '99999999-9999-4999-8999-999999999999',
      generation: 2n,
      hostId: 'host-2',
      grantId: '88888888-8888-4888-8888-888888888888',
      grantStatus: 'ACTIVE',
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
            return [];
          }
          if (sql.includes('INSERT INTO host_agent_commands')) {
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
  assert.ok(calls.some((s) => s.includes('INSERT INTO host_agent_commands')));
});
