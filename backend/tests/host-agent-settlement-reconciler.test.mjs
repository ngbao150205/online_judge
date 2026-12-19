import test from 'node:test';
import assert from 'node:assert/strict';
import { reconcileReportedHostAgentSettlements } from '../dist/src/services/host-agent/settlement-reconciler.js';

function createFakeSettings(candidates, grantStatusById = {}) {
  const updates = [];
  const db = {
    async $queryRaw() {
      return candidates;
    },
    async $transaction(fn) {
      let currentRow = null;
      const tx = {
        async $queryRaw(query) {
          const sql = Array.isArray(query?.strings) ? query.strings.join(' ') : String(query);
          if (sql.includes('clock_timestamp') || sql.includes('NOW()')) {
            return [{ now: new Date('2026-12-19T10:00:00.000Z') }];
          }
          if (sql.includes('FROM host_agent_commands') && sql.includes('FOR UPDATE')) {
            const commandId = query.values[0];
            currentRow = candidates.find((c) => c.commandId === commandId) ?? null;
            if (!currentRow) return [];
            return [{
              commandId: currentRow.commandId,
              hostId: currentRow.hostId,
              executionId: '00000000-0000-0000-0000-000000000010',
              buildJobId: '00000000-0000-0000-0000-000000000011',
              buildAttemptId: '00000000-0000-0000-0000-000000000012',
              generation: 1n,
              grantId: currentRow.grantId,
              commandCursor: 1n,
              commandType: 'CANCEL_BUILD',
              cancellationId: 'cancel-1',
              cancellationReason: 'USER_STOP',
              status: currentRow.status,
              deliveryCount: 1,
              lastDeliveredAt: new Date('2026-12-19T09:59:00.000Z'),
              acknowledgedAt: new Date('2026-12-19T09:59:10.000Z'),
              settlementReportedAt: new Date('2026-12-19T09:59:20.000Z'),
              settledAt: currentRow.status === 'SETTLED' ? new Date('2026-12-19T09:59:30.000Z') : null,
              evidenceDigest: currentRow.hasEvidenceDigest ? Buffer.alloc(32, 0xaa) : null,
              evidenceReference: currentRow.hasEvidenceReference ? 'journal://cancel/1' : null,
              stateVersion: 3n,
            }];
          }
          if (sql.includes('FROM host_launch_grants') && sql.includes('FOR UPDATE')) {
            const grantId = query.values[0];
            return [{
              id: grantId,
              status: grantStatusById[grantId] ?? 'CANCEL_REQUESTED',
              settledAt: null,
              stateVersion: 2n,
            }];
          }
          if (sql.includes('UPDATE host_agent_commands')) {
            updates.push({ table: 'host_agent_commands', commandId: currentRow.commandId });
            return [{
              status: 'SETTLED',
              settledAt: new Date('2026-12-19T10:00:00.000Z'),
              stateVersion: 4n,
            }];
          }
          if (sql.includes('UPDATE host_launch_grants')) {
            updates.push({ table: 'host_launch_grants', grantId: currentRow.grantId, values: query.values });
            return [{ status: 'SETTLED' }];
          }
          return [];
        },
      };
      return fn(tx);
    },
  };
  return { settings: { db }, updates };
}

test('reconcileReportedHostAgentSettlements settles reported command with complete evidence', async () => {
  const candidates = [
    {
      commandId: '11111111-1111-4111-8111-111111111111',
      hostId: 'host-a',
      grantId: '22222222-2222-4222-8222-222222222222',
      status: 'SETTLEMENT_REPORTED',
      hasEvidenceDigest: true,
      hasEvidenceReference: true,
    },
  ];
  const { settings, updates } = createFakeSettings(candidates);
  const result = await reconcileReportedHostAgentSettlements(settings, { limit: 10 });

  assert.equal(result.scanned, 1);
  assert.equal(result.settled, 1);
  assert.equal(result.replayed, 0);
  assert.equal(result.failed.length, 0);
  assert.equal(updates.length, 2);
});

test('reconcileReportedHostAgentSettlements isolates per-command failure and continues batch', async () => {
  const candidates = [
    {
      commandId: '33333333-3333-4333-8333-333333333333',
      hostId: 'host-a',
      grantId: '44444444-4444-4444-8444-444444444444',
      status: 'SETTLEMENT_REPORTED',
      hasEvidenceDigest: true,
      hasEvidenceReference: false, // triggers SETTLEMENT_EVIDENCE_INCOMPLETE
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
  const { settings } = createFakeSettings(candidates);
  const result = await reconcileReportedHostAgentSettlements(settings);

  assert.equal(result.scanned, 2);
  assert.equal(result.settled, 0);
  assert.equal(result.replayed, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].commandId, '33333333-3333-4333-8333-333333333333');
  assert.equal(result.failed[0].code, 'SETTLEMENT_EVIDENCE_INCOMPLETE');
});
