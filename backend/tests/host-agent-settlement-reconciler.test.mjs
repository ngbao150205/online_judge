import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileReportedHostAgentSettlements } from '../dist/src/services/host-agent/settlement-reconciler.js';

function sqlText(query) {
  return Array.isArray(query?.strings) ? query.strings.join(' ') : String(query);
}

function createFakeSettings(candidates, opts = {}) {
  const events = [];
  const executionId = '00000000-0000-0000-0000-000000000010';
  const buildJobId = '00000000-0000-0000-0000-000000000011';
  const buildAttemptId = '00000000-0000-0000-0000-000000000012';
  const runtimeIdentity = `build:${buildAttemptId}:1`;
  const existingEvidenceByAttempt = opts.existingEvidenceByAttempt ?? {};
  const launchGrantedAt = opts.launchGrantedAt === undefined ? new Date('2026-12-19T09:58:00.000Z') : opts.launchGrantedAt;
  const jobStatus = opts.jobStatus ?? 'RUNNING';
  const currentAttemptId = opts.currentAttemptId === undefined ? buildAttemptId : opts.currentAttemptId;
  const currentGeneration = opts.currentGeneration ?? 1n;
  const retryBudget = opts.retryBudget ?? 0;

  const db = {
    async $queryRaw() {
      return candidates;
    },
    async $transaction(fn) {
      const tx = {
        async $queryRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('clock_timestamp')) {
            return [{ now: new Date('2026-12-19T10:00:00.000Z') }];
          }
          if (sql.includes('FROM host_agent_commands') && !sql.includes('FOR UPDATE')) {
            const commandId = query.values[0];
            const row = candidates.find((c) => c.commandId === commandId);
            if (!row) return [];
            return [{ executionId, buildJobId, buildAttemptId, grantId: row.grantId }];
          }
          if (sql.includes('FROM build_jobs') && sql.includes('FOR UPDATE')) {
            events.push('lock:build_jobs');
            return [{
              id: buildJobId,
              executionId,
              status: jobStatus,
              currentAttemptId,
              currentGeneration,
              retryBudget,
            }];
          }
          if (sql.includes('FROM build_attempts') && sql.includes('FOR UPDATE')) {
            events.push('lock:build_attempts');
            return [{
              id: buildAttemptId,
              buildJobId,
              generation: 1n,
              runtimeIdentity,
              launchGrantedAt,
              fencedAt: null,
              terminationVerifiedAt: null,
            }];
          }
          if (sql.includes('FROM host_launch_grants') && sql.includes('FOR UPDATE')) {
            events.push('lock:host_launch_grants');
            const grantId = query.values[0];
            return [{
              id: grantId,
              status: opts.grantStatusById?.[grantId] ?? 'CANCEL_REQUESTED',
              settlementEvidenceId: null,
            }];
          }
          if (sql.includes('FROM host_agent_commands') && sql.includes('FOR UPDATE')) {
            events.push('lock:host_agent_commands');
            const commandId = query.values[0];
            const row = candidates.find((c) => c.commandId === commandId);
            if (!row) return [];
            return [{
              commandId: row.commandId,
              hostId: row.hostId,
              executionId,
              buildJobId,
              buildAttemptId,
              generation: 1n,
              grantId: row.grantId,
              commandType: 'CANCEL_BUILD',
              cancellationReason: row.cancellationReason ?? 'USER_STOP',
              status: row.status,
              evidenceDigest: row.hasEvidenceDigest ? Buffer.alloc(32, 0xaa) : null,
              evidenceReference: row.hasEvidenceReference ? (row.evidenceReference ?? 'run:r-1') : null,
              resourceCleanupVerified: row.resourceCleanupVerified === undefined ? true : row.resourceCleanupVerified,
              stateVersion: 3n,
            }];
          }
          if (sql.includes('FROM runtime_settlement_evidence')) {
            const existing = existingEvidenceByAttempt[buildAttemptId];
            return existing ? [existing] : [];
          }
          if (sql.includes('UPDATE build_jobs')) {
            const isCancel = sql.includes(`'CANCELLED'::"BuildJobStatus"`);
            const allowed = isCancel
              ? ['PENDING', 'QUEUED', 'RETRY_WAIT', 'RUNNING']
              : ['QUEUED', 'RUNNING'];
            const matches = currentAttemptId === buildAttemptId
              && currentGeneration === 1n
              && allowed.includes(jobStatus)
              && (isCancel || retryBudget === 0);
            if (matches) {
              events.push({ op: 'close:build_jobs', mode: isCancel ? 'CANCELLED' : 'FAILED', values: query.values });
              return [{ id: buildJobId }];
            }
            return [];
          }
          return [];
        },
        async $executeRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('UPDATE build_attempts') && sql.includes('"settlementStatus"')) {
            events.push({ op: 'settle:build_attempts', values: query.values });
          } else if (sql.includes('UPDATE build_attempts')) {
            events.push('fence:build_attempts');
          } else if (sql.includes('INSERT INTO runtime_settlement_evidence')) {
            events.push({ op: 'insert:evidence', values: query.values });
          } else if (sql.includes('UPDATE host_agent_commands')) {
            events.push('settle:host_agent_commands');
          } else if (sql.includes('UPDATE host_launch_grants')) {
            events.push({ op: 'settle:host_launch_grants', values: query.values });
          } else if (sql.includes('UPDATE execution_reservations')) {
            events.push('release:execution_reservations');
          } else if (sql.includes('UPDATE execution_artifacts')) {
            events.push({ op: 'fail:execution_artifacts', values: query.values });
          }
          return 1;
        },
      };
      return fn(tx);
    },
  };
  return { settings: { db }, events };
}

test('reconcileReportedHostAgentSettlements fences attempt, inserts evidence, and settles in lock order', async () => {
  const cmdId = '11111111-1111-4111-8111-111111111111';
  const candidates = [
    {
      commandId: cmdId,
      hostId: 'host-a',
      grantId: '22222222-2222-4222-8222-222222222222',
      status: 'SETTLEMENT_REPORTED',
      cancellationReason: 'USER_STOP',
      hasEvidenceDigest: true,
      hasEvidenceReference: true,
      resourceCleanupVerified: true,
    },
  ];
  const { settings, events } = createFakeSettings(candidates);
  const result = await reconcileReportedHostAgentSettlements(settings, { limit: 10 });

  assert.equal(result.scanned, 1);
  assert.equal(result.settled, 1);
  assert.equal(result.replayed, 0);
  assert.equal(result.failed.length, 0);

  const ops = events.map((e) => (typeof e === 'string' ? e : e.op));
  assert.deepEqual(ops, [
    'lock:build_jobs',
    'lock:build_attempts',
    'lock:host_launch_grants',
    'lock:host_agent_commands',
    'fence:build_attempts',
    'insert:evidence',
    'settle:host_agent_commands',
    'settle:host_launch_grants',
    'settle:build_attempts',
    'release:execution_reservations',
    'close:build_jobs',
    'fail:execution_artifacts',
  ]);
  const evidenceInsert = events.find((e) => typeof e === 'object' && e.op === 'insert:evidence');
  assert.equal(evidenceInsert.values[1], cmdId);
  assert.equal(evidenceInsert.values[6], false); // noLaunchVerified
  assert.equal(evidenceInsert.values[7], true);  // fencingVerified
  assert.equal(evidenceInsert.values[8], true);  // terminationVerified
  assert.equal(evidenceInsert.values[9], true);  // resourceCleanupVerified
  const closeJob = events.find((e) => typeof e === 'object' && e.op === 'close:build_jobs');
  assert.equal(closeJob.mode, 'CANCELLED');
  const failArt = events.find((e) => typeof e === 'object' && e.op === 'fail:execution_artifacts');
  assert.equal(failArt.values[0], 'USER_STOP');
});

test('reconcileReportedHostAgentSettlements isolates incomplete evidence and skips mutations', async () => {
  const candidates = [
    {
      commandId: '33333333-3333-4333-8333-333333333333',
      hostId: 'host-a',
      grantId: '44444444-4444-4444-8444-444444444444',
      status: 'SETTLEMENT_REPORTED',
      hasEvidenceDigest: true,
      hasEvidenceReference: false,
      resourceCleanupVerified: true,
    },
    {
      commandId: '55555555-5555-4555-8555-555555555555',
      hostId: 'host-a',
      grantId: '66666666-6666-4666-8666-666666666666',
      status: 'SETTLED',
      hasEvidenceDigest: false,
      hasEvidenceReference: false,
    },
  ];
  const { settings, events } = createFakeSettings(candidates);
  const result = await reconcileReportedHostAgentSettlements(settings);

  assert.equal(result.scanned, 2);
  assert.equal(result.settled, 0);
  assert.equal(result.replayed, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].code, 'SETTLEMENT_EVIDENCE_INCOMPLETE');
  const mutOps = events.filter((e) => {
    const op = typeof e === 'string' ? e : e.op;
    return !op.startsWith('lock:');
  });
  assert.equal(mutOps.length, 0);
});

test('reconcileReportedHostAgentSettlements rejects run evidence when attempt was never launched', async () => {
  const candidates = [
    {
      commandId: '77777777-7777-4777-8777-777777777777',
      hostId: 'host-a',
      grantId: '88888888-8888-4888-8888-888888888888',
      status: 'SETTLEMENT_REPORTED',
      hasEvidenceDigest: true,
      hasEvidenceReference: true,
      evidenceReference: 'run:fake-run',
      resourceCleanupVerified: true,
    },
  ];
  const { settings } = createFakeSettings(candidates, { launchGrantedAt: null });
  const result = await reconcileReportedHostAgentSettlements(settings);

  assert.equal(result.settled, 0);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].code, 'SETTLEMENT_ATTEMPT_NOT_CLAIMED');
});

test('reconcileReportedHostAgentSettlements rejects missing or false resourceCleanupVerified', async () => {
  for (const flag of [null, false]) {
    const candidates = [
      {
        commandId: '99999999-9999-4999-8999-999999999999',
        hostId: 'host-a',
        grantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        status: 'SETTLEMENT_REPORTED',
        cancellationReason: 'RECOVERY',
        hasEvidenceDigest: true,
        hasEvidenceReference: true,
        resourceCleanupVerified: flag,
      },
    ];
    const { settings, events } = createFakeSettings(candidates);
    const result = await reconcileReportedHostAgentSettlements(settings);
    assert.equal(result.settled, 0);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].code, 'SETTLEMENT_CLEANUP_NOT_VERIFIED');
    assert.equal(events.filter((e) => !(typeof e === 'string' ? e : e.op).startsWith('lock:')).length, 0);
  }
});

test('reconcileReportedHostAgentSettlements fails job and artifact on RECOVERY with retryBudget=0', async () => {
  const candidates = [
    {
      commandId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      hostId: 'host-a',
      grantId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      status: 'SETTLEMENT_REPORTED',
      cancellationReason: 'RECOVERY',
      hasEvidenceDigest: true,
      hasEvidenceReference: true,
      resourceCleanupVerified: true,
    },
  ];
  const { settings, events } = createFakeSettings(candidates, { retryBudget: 0 });
  const result = await reconcileReportedHostAgentSettlements(settings);

  assert.equal(result.settled, 1);
  assert.equal(result.failed.length, 0);
  const settleAttempt = events.find((e) => typeof e === 'object' && e.op === 'settle:build_attempts');
  assert.equal(settleAttempt.values[2], 'SYSTEM_ERROR');
  const closeJob = events.find((e) => typeof e === 'object' && e.op === 'close:build_jobs');
  assert.equal(closeJob.mode, 'FAILED');
  assert.equal(closeJob.values[0], 'BUILD_CANCELLED_RECOVERY');
  const failArt = events.find((e) => typeof e === 'object' && e.op === 'fail:execution_artifacts');
  assert.equal(failArt.values[0], 'BUILD_CANCELLED_RECOVERY');
});

test('reconcileReportedHostAgentSettlements does not close job on RECOVERY with retryBudget > 0 or stale generation', async () => {
  const base = [{
    commandId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    hostId: 'host-a',
    grantId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    status: 'SETTLEMENT_REPORTED',
    cancellationReason: 'RECOVERY',
    hasEvidenceDigest: true,
    hasEvidenceReference: true,
    resourceCleanupVerified: true,
  }];

  const withBudget = createFakeSettings(base, { retryBudget: 1 });
  const res1 = await reconcileReportedHostAgentSettlements(withBudget.settings);
  assert.equal(res1.settled, 1);
  assert.equal(withBudget.events.some((e) => typeof e === 'object' && (e.op === 'close:build_jobs' || e.op === 'fail:execution_artifacts')), false);

  const staleGen = createFakeSettings(base, { currentGeneration: 2n, currentAttemptId: '00000000-0000-0000-0000-000000000099' });
  const res2 = await reconcileReportedHostAgentSettlements(staleGen.settings);
  assert.equal(res2.settled, 1);
  assert.equal(staleGen.events.some((e) => typeof e === 'object' && (e.op === 'close:build_jobs' || e.op === 'fail:execution_artifacts')), false);
});

test('reconcileReportedHostAgentSettlements still fails BUILDING artifact when job already CANCELLED or FAILED', async () => {
  const candidates = [{
    commandId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    hostId: 'host-a',
    grantId: '12121212-1212-4212-8212-121212121212',
    status: 'SETTLEMENT_REPORTED',
    cancellationReason: 'PARENT_DEADLINE',
    hasEvidenceDigest: true,
    hasEvidenceReference: true,
    resourceCleanupVerified: true,
  }];
  const { settings, events } = createFakeSettings(candidates, { jobStatus: 'CANCELLED' });
  const result = await reconcileReportedHostAgentSettlements(settings);

  assert.equal(result.settled, 1);
  assert.equal(events.some((e) => typeof e === 'object' && e.op === 'close:build_jobs'), false);
  const failArt = events.find((e) => typeof e === 'object' && e.op === 'fail:execution_artifacts');
  assert.ok(failArt);
  assert.equal(failArt.values[0], 'PARENT_DEADLINE');
});
