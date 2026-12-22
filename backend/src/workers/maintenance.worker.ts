import { setTimeout as delay } from 'node:timers/promises';
import { env } from '../config/env.js';
import prisma from '../config/db.js';
import { cleanupExpiredSessions, dispatchOutboxBatch, reconcileSubmissions } from '../services/outbox.service.js';
import { reconcileExpiredPlaygroundRuns } from '../services/execution/history.service.js';
import { auditAdmissionQuotaIntegrity, reconcileAdmissionQuota } from '../persistence/admission-quota.js';

export async function runMaintenanceWorker(signal: AbortSignal) {
  let lastCleanup = 0;
  let lastQuotaAuditStartedAt = 0;
  let quotaAuditInFlight: Promise<void> | undefined;

  const startQuotaAudit = () => {
    if (signal.aborted || quotaAuditInFlight) return;
    lastQuotaAuditStartedAt = Date.now();
    quotaAuditInFlight = (async () => {
      const startedAt = new Date().toISOString();
      console.info(JSON.stringify({ level: 'info', event: 'admission_quota_integrity_audit_started', startedAt }));
      try {
        const violations = await auditAdmissionQuotaIntegrity(prisma, 1000, undefined, signal);
        console.info(JSON.stringify({
          level: 'info',
          event: 'admission_quota_integrity_audit_finished',
          startedAt,
          completedAt: new Date().toISOString(),
          violations,
          aborted: signal.aborted,
        }));
      } catch (error) {
        console.error(JSON.stringify({
          level: 'error',
          event: 'admission_quota_integrity_audit_worker_failed',
          startedAt,
          completedAt: new Date().toISOString(),
          code: error instanceof Error ? error.message : 'UNKNOWN_ERROR',
        }));
      } finally {
        quotaAuditInFlight = undefined;
      }
    })();
  };

  // Run once at startup. Auditing runs independently so a long scan cannot hold
  // up reconciliation, session cleanup, or outbox dispatch.
  startQuotaAudit();
  while (!signal.aborted) {
    try {
      const dispatched = await dispatchOutboxBatch(signal);
      if (signal.aborted) break;
      await reconcileSubmissions();
      await reconcileExpiredPlaygroundRuns();
      await reconcileAdmissionQuota(prisma);
      if (Date.now() - lastQuotaAuditStartedAt >= env.ADMISSION_QUOTA_AUDIT_INTERVAL_SECONDS * 1000) {
        startQuotaAudit();
      }
      if (Date.now() - lastCleanup > 3600000) { await cleanupExpiredSessions(); lastCleanup = Date.now(); }
      if (dispatched === 10) continue;
    } catch (error) { console.error('[Maintenance] Sẽ thử lại:', error instanceof Error ? error.name : 'UnknownError'); }
    try { await delay(env.MAINTENANCE_INTERVAL_SECONDS * 1000, undefined, { signal }); } catch { break; }
  }
  // Audit checks the signal between batches; await its current bounded query
  // before the worker returns and infrastructure shutdown begins.
  await quotaAuditInFlight;
}
