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
          if (sql.includes('FROM build_jobs') && sql.includes('FOR SHARE')) {
            events.push('lock:build_jobs');
            return [{ id: buildJobId, executionId }];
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
              status: row.status,
              evidenceDigest: row.hasEvidenceDigest ? Buffer.alloc(32, 0xaa) : null,
              evidenceReference: row.hasEvidenceReference ? (row.evidenceReference ?? 'run:r-1') : null,
              stateVersion: 3n,
            }];
          }
          if (sql.includes('FROM runtime_settlement_evidence')) {
            const existing = existingEvidenceByAttempt[buildAttemptId];
            return existing ? [existing] : [];
          }
          return [];
        },
        async $executeRaw(query) {
          const sql = sqlText(query);
          if (sql.includes('UPDATE build_attempts') && sql.includes('"settlementStatus"')) {
            events.push('settle:build_attempts');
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
      hasEvidenceDigest: true,
      hasEvidenceReference: true,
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
  ]);
  const evidenceInsert = events.find((e) => typeof e === 'object' && e.op === 'insert:evidence');
  assert.equal(evidenceInsert.values[1], cmdId);
  assert.equal(evidenceInsert.values[6], false); // noLaunchVerified
  assert.equal(evidenceInsert.values[7], true);  // fencingVerified
  assert.equal(evidenceInsert.values[8], true);  // terminationVerified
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
    },
  ];
  const { settings } = createFakeSettings(candidates, { launchGrantedAt: null });
  const result = await reconcileReportedHostAgentSettlements(settings);

  assert.equal(result.settled, 0);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].code, 'SETTLEMENT_ATTEMPT_NOT_CLAIMED');
});
