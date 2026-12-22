import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { withExecutionTransaction, type ExecutionTx } from './execution-persistence.js';
import {
  recordAdmissionQuotaIntegrityViolation,
  recordAdmissionQuotaReconciliationFailure,
} from '../monitoring/metrics.js';

const PROFILE_KEY = 'execution-admission-v1';
const TERMINAL_PARENT = ['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'];
const TERMINAL_TASK = ['AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED', 'SYSTEM_ERROR', 'CANCELLED'];
const TERMINAL_BUILD_FOR_QUOTA = Prisma.sql`
  EXISTS (
    SELECT 1
    FROM build_jobs b
    JOIN build_attempts current_attempt
      ON current_attempt.id = b."currentAttemptId"
     AND current_attempt."buildJobId" = b.id
    WHERE b."executionId" = p.id
      AND (b.status = 'CANCELLED' OR (b.status = 'FAILED' AND b."retryBudget" = 0))
      AND current_attempt.generation = b."currentGeneration"
      AND current_attempt."settlementStatus" = 'SETTLED'
      AND NOT EXISTS (
        SELECT 1 FROM build_attempts old_attempt
        WHERE old_attempt."buildJobId" = b.id
          AND old_attempt."settlementStatus" <> 'SETTLED'
      )
  )
`;

type QuotaRow = {
  executionId: string;
  ownerId: string;
  totalWorkUnits: bigint;
  remainingWorkUnits: bigint;
  releasedAt: Date | null;
};

function readWorkUnits(value: Prisma.JsonValue, field: string): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ADMISSION_BUDGET_INVALID_JSON');
  const candidate = (value as Record<string, Prisma.JsonValue>).workUnits;
  if (typeof candidate !== 'number' || !Number.isSafeInteger(candidate) || candidate < 0) {
    throw new Error(`ADMISSION_BUDGET_INVALID_${field}`);
  }
  return candidate;
}

async function lockQuota(tx: ExecutionTx, executionId: string): Promise<QuotaRow | null> {
  const rows = await tx.$queryRaw<QuotaRow[]>(Prisma.sql`
    SELECT "executionId", "ownerId", "totalWorkUnits", "remainingWorkUnits", "releasedAt"
    FROM admission_work_quotas WHERE "executionId" = ${executionId}::uuid FOR UPDATE`);
  return rows[0] ?? null;
}

function assertQuotaState(quota: QuotaRow) {
  if (quota.totalWorkUnits < 0n || quota.remainingWorkUnits < 0n || quota.remainingWorkUnits > quota.totalWorkUnits) {
    throw new Error('ADMISSION_QUOTA_STATE_INVALID');
  }
  if ((quota.remainingWorkUnits === 0n) !== (quota.releasedAt !== null)) {
    throw new Error('ADMISSION_QUOTA_RELEASE_STATE_INCONSISTENT');
  }
}

async function subtractBudget(tx: ExecutionTx, quota: QuotaRow, units: bigint) {
  if (units < 0n || units > quota.totalWorkUnits || units > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('ADMISSION_QUOTA_RELEASE_INVALID');
  }
  const rows = await tx.$queryRaw<Array<{ scopeKind: string; scopeId: string; allocatedVector: Prisma.JsonValue }>>(Prisma.sql`
    SELECT "scopeKind"::text AS "scopeKind", "scopeId", "allocatedVector"
    FROM capacity_budgets
    WHERE "profileKey" = ${PROFILE_KEY}
      AND (("scopeKind" = 'GLOBAL' AND "scopeId" = 'global')
        OR ("scopeKind" = 'USER' AND "scopeId" = ${quota.ownerId}))
    ORDER BY "scopeKind", "scopeId" FOR UPDATE`);
  if (rows.length !== 2) throw new Error('ADMISSION_BUDGET_ROWS_MISSING');

  const decrements = rows.map(row => {
    const current = readWorkUnits(row.allocatedVector, 'WORK_UNITS');
    const decrement = Number(units);
    if (current < decrement) throw new Error('ADMISSION_BUDGET_UNDERFLOW');
    return { row, next: current - decrement };
  });
  for (const { row, next } of decrements) {
    const allocatedVector = row.allocatedVector as Prisma.JsonObject;
    await tx.capacityBudget.update({
      where: { scopeKind_scopeId_profileKey: { scopeKind: row.scopeKind as 'GLOBAL' | 'USER', scopeId: row.scopeId, profileKey: PROFILE_KEY } },
      data: { allocatedVector: { ...allocatedVector, workUnits: next }, version: { increment: 1 } },
    });
  }
}

async function releaseUnits(tx: ExecutionTx, quota: QuotaRow, units: bigint) {
  if (units === 0n) return false;
  assertQuotaState(quota);
  if (units < 0n || units > quota.remainingWorkUnits) throw new Error('ADMISSION_QUOTA_UNDERFLOW');
  if (quota.releasedAt !== null) throw new Error('ADMISSION_QUOTA_RELEASE_STATE_INCONSISTENT');
  await subtractBudget(tx, quota, units);
  const remaining = quota.remainingWorkUnits - units;
  const updated = await tx.admissionWorkQuota.updateMany({
    where: { executionId: quota.executionId, remainingWorkUnits: quota.remainingWorkUnits, releasedAt: null },
    data: {
      remainingWorkUnits: remaining,
      releasedAt: remaining === 0n ? new Date() : null,
      version: { increment: 1 },
    },
  });
  if (updated.count !== 1) throw new Error('ADMISSION_QUOTA_CAS_FAILED');
  return true;
}

type BuildQuotaState = {
  id: string;
  status: string;
  retryBudget: number;
  currentAttemptId: string | null;
  currentGeneration: bigint;
};

type BuildAttemptQuotaState = {
  id: string;
  generation: bigint;
  settlementStatus: string;
};

async function isBuildTerminalForQuota(tx: ExecutionTx, executionId: string): Promise<boolean> {
  const builds = await tx.$queryRaw<BuildQuotaState[]>(Prisma.sql`
    SELECT id, status::text AS status, "retryBudget", "currentAttemptId", "currentGeneration"
    FROM build_jobs WHERE "executionId" = ${executionId}::uuid ORDER BY id FOR UPDATE`);
  if (builds.length === 0) return false;
  if (builds.length !== 1) throw new Error('BUILD_JOB_CARDINALITY_INVALID');
  const build = builds[0];
  if (!(build.status === 'CANCELLED' || (build.status === 'FAILED' && build.retryBudget === 0))) return false;
  if (!build.currentAttemptId) return false;

  const attempts = await tx.$queryRaw<BuildAttemptQuotaState[]>(Prisma.sql`
    SELECT id, generation, "settlementStatus"::text AS "settlementStatus"
    FROM build_attempts WHERE "buildJobId" = ${build.id}::uuid ORDER BY generation FOR UPDATE`);
  if (!attempts.length) return false;
  const currentAttempt = attempts.find(attempt =>
    attempt.id === build.currentAttemptId && attempt.generation === build.currentGeneration);
  if (!currentAttempt || currentAttempt.settlementStatus !== 'SETTLED') return false;
  return attempts.every(attempt => attempt.settlementStatus === 'SETTLED');
}

/** Release a logical task's share only after the task is terminal and every attempt is physically settled. */
export async function releaseCheckerTaskQuota(tx: ExecutionTx, taskId: string): Promise<boolean> {
  const identity = await tx.$queryRaw<Array<{ executionId: string; checkerExecutionId: string }>>(Prisma.sql`
    SELECT ce."executionId", t."checkerExecutionId"
    FROM checker_tasks t JOIN checker_executions ce ON ce.id = t."checkerExecutionId"
    WHERE t.id = ${taskId}::uuid`);
  const taskIdentity = identity[0];
  if (!taskIdentity) throw new Error('CHECKER_TASK_NOT_FOUND');

  const parentRows = await tx.$queryRaw<Array<{ userId: string }>>(Prisma.sql`
    SELECT "userId" FROM interactive_executions WHERE id = ${taskIdentity.executionId}::uuid FOR SHARE`);
  if (!parentRows[0]) throw new Error('EXECUTION_NOT_FOUND');
  await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_executions WHERE id = ${taskIdentity.checkerExecutionId}::uuid FOR SHARE`);
  const taskRows = await tx.$queryRaw<Array<{ status: string; workShare: bigint; workReleasedAt: Date | null }>>(Prisma.sql`
    SELECT status::text AS status, "workShare", "workReleasedAt"
    FROM checker_tasks WHERE id = ${taskId}::uuid FOR UPDATE`);
  const task = taskRows[0];
  if (!task) throw new Error('CHECKER_TASK_NOT_FOUND');
  if (task.workReleasedAt) return false;
  if (!TERMINAL_TASK.includes(task.status)) return false;
  if (task.workShare <= 0n) throw new Error('CHECKER_TASK_WORK_SHARE_INVALID');

  const attempts = await tx.$queryRaw<Array<{ settlementStatus: string }>>(Prisma.sql`
    SELECT "settlementStatus"::text AS "settlementStatus"
    FROM checker_task_attempts WHERE "taskId" = ${taskId}::uuid ORDER BY generation FOR UPDATE`);
  if (attempts.some(attempt => attempt.settlementStatus !== 'SETTLED')) return false;
  if (['AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED'].includes(task.status) && attempts.length === 0) {
    throw new Error('CHECKER_TASK_VERDICT_WITHOUT_ATTEMPT');
  }

  const quota = await lockQuota(tx, taskIdentity.executionId);
  if (!quota) throw new Error('ADMISSION_QUOTA_MISSING');
  assertQuotaState(quota);
  if (quota.ownerId !== parentRows[0].userId) throw new Error('ADMISSION_QUOTA_OWNER_MISMATCH');
  const released = await releaseUnits(tx, quota, task.workShare);
  if (!released) return false;
  const marker = await tx.checkerTask.updateMany({
    where: { id: taskId, workReleasedAt: null, workShare: task.workShare },
    data: { workReleasedAt: new Date(), version: { increment: 1 } },
  });
  if (marker.count !== 1) throw new Error('CHECKER_TASK_QUOTA_RELEASE_CAS_FAILED');
  return true;
}

/**
 * Release only work that can no longer become a CheckerTask.
 *
 * Lock order:
 * Parent -> BuildJob (when needed) -> CheckerExecution -> CheckerTask -> Quota.
 * Task materialization is serialized by the Parent lock.
 */
export async function releaseUnmaterializedAdmissionQuota(
  tx: ExecutionTx,
  executionId: string
): Promise<bigint> {
  const parentRows = await tx.$queryRaw<Array<{
    id: string;
    userId: string;
    status: string;
    gateClosedAt: Date | null;
    checkerRequired: boolean;
    snapshotCount: number;
  }>>(Prisma.sql`
    SELECT
      id,
      "userId",
      status::text AS status,
      "gateClosedAt",
      "checkerRequired",
      "snapshotCount"
    FROM interactive_executions
    WHERE id = ${executionId}::uuid
    FOR UPDATE
  `);

  const parent = parentRows[0];
  if (!parent) throw new Error('EXECUTION_NOT_FOUND');

  const requiresQuota = parent.checkerRequired && parent.snapshotCount > 0;
  const parentCannotMaterialize =
    parent.gateClosedAt !== null || TERMINAL_PARENT.includes(parent.status);

  // Keep the existing lock order: Parent first, then BuildJob.
  const buildCannotMaterialize = parentCannotMaterialize
    ? false
    : await isBuildTerminalForQuota(tx, executionId);

  const mayNeverMaterialize =
    parentCannotMaterialize || buildCannotMaterialize;

  // Inspect task materialization even when the Parent is not yet releasable.
  // This ensures a missing quota is not silently treated as a no-op.
  await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id
    FROM checker_executions
    WHERE "executionId" = ${executionId}::uuid
    ORDER BY id
    FOR UPDATE
  `);

  const taskRows = await tx.$queryRaw<Array<{
    id: string;
    workShare: bigint;
    workReleasedAt: Date | null;
  }>>(Prisma.sql`
    SELECT
      t.id,
      t."workShare",
      t."workReleasedAt"
    FROM checker_tasks t
    JOIN checker_executions ce
      ON ce.id = t."checkerExecutionId"
    WHERE ce."executionId" = ${executionId}::uuid
    ORDER BY ce.id, t.ordinal, t.id
    FOR UPDATE OF t
  `);

  if (taskRows.some(task => task.workShare <= 0n)) {
    throw new Error('CHECKER_TASK_WORK_SHARE_INVALID');
  }

  // Lock quota after Parent, CheckerExecution and CheckerTask.
  const quota = await lockQuota(tx, executionId);

  if (!quota) {
    if (requiresQuota || taskRows.length > 0) {
      throw new Error('ADMISSION_QUOTA_MISSING');
    }

    // Playground or Trial without public snapshots.
    return 0n;
  }

  assertQuotaState(quota);

  if (quota.ownerId !== parent.userId) {
    throw new Error('ADMISSION_QUOTA_OWNER_MISMATCH');
  }

  // A valid quota may exist while the Parent can still materialize tasks.
  // Validate its existence and state above, but do not release it yet.
  if (!mayNeverMaterialize) return 0n;

  const taskUnitsStillReserved = taskRows.reduce(
    (sum, task) => sum + (task.workReleasedAt ? 0n : task.workShare),
    0n
  );

  if (taskUnitsStillReserved > quota.remainingWorkUnits) {
    throw new Error('ADMISSION_QUOTA_TASK_SHARES_INCONSISTENT');
  }

  // Only release quota that has not been materialized into CheckerTasks.
  const unmaterialized =
    quota.remainingWorkUnits - taskUnitsStillReserved;

  if (unmaterialized === 0n) return 0n;

  await releaseUnits(tx, quota, unmaterialized);
  return unmaterialized;
}

function getReconciliationError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const prismaCode = typeof error === 'object' && error !== null && 'code' in error
    && typeof error.code === 'string' ? error.code : undefined;
  const code = prismaCode ?? (/^[A-Z][A-Z0-9_]+$/.test(message) ? message : 'RECONCILIATION_FAILED');
  return { code, message: message.slice(0, 500) };
}

export type AdmissionQuotaIntegrityViolation = {
  executionId: string;
  code: 'ADMISSION_QUOTA_MISSING' | 'ADMISSION_QUOTA_STATE_INCONSISTENT';
};

export type AdmissionQuotaFailureStage = 'candidate' | 'integrity_audit';

/**
 * Optional bridge to the application's existing metrics/logger infrastructure.
 * The module also keeps process-local counters exposed by
 * getAdmissionQuotaMetricsSnapshot().
 */
export type AdmissionQuotaTelemetry = {
  onReconciliationFailure?: (stage: AdmissionQuotaFailureStage) => void;
  onIntegrityViolation?: (violation: AdmissionQuotaIntegrityViolation) => void;
};

function logAdmissionQuotaError(event: string, fields: Record<string, unknown>) {
  console.error(JSON.stringify({
    level: 'error',
    event,
    ...fields,
    timestamp: new Date().toISOString(),
  }));
}

function notifyReconciliationFailure(
  telemetry: AdmissionQuotaTelemetry | undefined,
  stage: AdmissionQuotaFailureStage,
) {
  try {
    telemetry?.onReconciliationFailure?.(stage);
  } catch (error) {
    logAdmissionQuotaError('admission_quota_telemetry_callback_failed', {
      stage,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function notifyIntegrityViolation(
  telemetry: AdmissionQuotaTelemetry | undefined,
  violation: AdmissionQuotaIntegrityViolation,
) {
  try {
    telemetry?.onIntegrityViolation?.(violation);
  } catch (error) {
    logAdmissionQuotaError('admission_quota_telemetry_callback_failed', {
      stage: 'integrity_audit',
      executionId: violation.executionId,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Read-only integrity audit.
 *
 * This function never creates, updates, releases or repairs quota records.
 * It detects missing quota rows and inconsistent aggregate/task state.
 */
export async function auditAdmissionQuotaIntegrity(
  client: PrismaClient,
  batchSize = 1000,
  telemetry?: AdmissionQuotaTelemetry,
  signal?: AbortSignal,
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new Error('INVALID_QUOTA_INTEGRITY_AUDIT_BATCH');
  }

  let cursor: string | null = null;
  let violationCount = 0;

  while (true) {
    if (signal?.aborted) break;
    let rows: AdmissionQuotaIntegrityViolation[];

    try {
      rows = await client.$queryRaw<AdmissionQuotaIntegrityViolation[]>(Prisma.sql`
        SELECT
          p.id AS "executionId",
          CASE
            WHEN q."executionId" IS NULL
              THEN 'ADMISSION_QUOTA_MISSING'
            ELSE 'ADMISSION_QUOTA_STATE_INCONSISTENT'
          END AS code
        FROM interactive_executions p
        LEFT JOIN admission_work_quotas q
          ON q."executionId" = p.id
        WHERE
          (${cursor}::uuid IS NULL OR p.id > ${cursor}::uuid)
          AND (
            (
              q."executionId" IS NULL
              AND (
                (
                  p."checkerRequired" = true
                  AND p."snapshotCount" > 0
                )
                OR EXISTS (
                  SELECT 1
                  FROM checker_tasks t
                  JOIN checker_executions ce
                    ON ce.id = t."checkerExecutionId"
                  WHERE ce."executionId" = p.id
                )
              )
            )
            OR
            (
              q."executionId" IS NOT NULL
              AND (
                q."ownerId" IS DISTINCT FROM p."userId"
                OR NOT (
                  p."checkerRequired" = true
                  AND p."snapshotCount" > 0
                )
                OR q."totalWorkUnits" < 0
                OR q."totalWorkUnits" <> p."snapshotCount"::bigint
                OR q."remainingWorkUnits" < 0
                OR q."remainingWorkUnits" > q."totalWorkUnits"
                OR (
                  (q."remainingWorkUnits" = 0)
                  IS DISTINCT FROM
                  (q."releasedAt" IS NOT NULL)
                )
                OR (
                  q."remainingWorkUnits" = 0
                  AND EXISTS (
                    SELECT 1
                    FROM checker_tasks t
                    JOIN checker_executions ce
                      ON ce.id = t."checkerExecutionId"
                    WHERE ce."executionId" = p.id
                      AND t."workReleasedAt" IS NULL
                  )
                )
                OR EXISTS (
                  SELECT 1
                  FROM checker_tasks t
                  JOIN checker_executions ce
                    ON ce.id = t."checkerExecutionId"
                  WHERE ce."executionId" = p.id
                    AND t."workShare" <= 0
                )
                OR COALESCE((
                  SELECT SUM(t."workShare")
                  FROM checker_tasks t
                  JOIN checker_executions ce
                    ON ce.id = t."checkerExecutionId"
                  WHERE ce."executionId" = p.id
                    AND t."workReleasedAt" IS NULL
                ), 0) > q."remainingWorkUnits"
              )
            )
          )
        ORDER BY p.id
        LIMIT ${batchSize}
      `);
    } catch (error) {
      const details = getReconciliationError(error);
      recordAdmissionQuotaReconciliationFailure('integrity_audit');

      logAdmissionQuotaError('admission_quota_integrity_audit_failed', {
        code: details.code,
        message: details.message,
      });

      notifyReconciliationFailure(telemetry, 'integrity_audit');
      // A failed scan must not be reported as a clean audit.
      throw error;
    }

    if (rows.length === 0) break;

    cursor = rows[rows.length - 1].executionId;

    if (signal?.aborted) break;

    for (const row of rows) {
      violationCount += 1;
      recordAdmissionQuotaIntegrityViolation();

      const violation: AdmissionQuotaIntegrityViolation = {
        executionId: row.executionId,
        code: row.code,
      };

      logAdmissionQuotaError('admission_quota_integrity_violation', {
        executionId: violation.executionId,
        code: violation.code,
      });

      notifyIntegrityViolation(telemetry, violation);
    }

    if (rows.length < batchSize) break;
  }

  return violationCount;
}

/** Durable-state recovery loop; a bad execution is logged and cannot block later candidates. */
export async function reconcileAdmissionQuota(
  client: PrismaClient,
  batchSize = 100,
  telemetry?: AdmissionQuotaTelemetry,
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new Error('INVALID_QUOTA_RECONCILIATION_BATCH');
  }

  let recovered = 0;
  let cursor: string | null = null;

  while (true) {
    const candidates: Array<{ executionId: string }> = await client.$queryRaw(Prisma.sql`
      SELECT q."executionId"
      FROM admission_work_quotas q
      JOIN interactive_executions p
        ON p.id = q."executionId"
      WHERE q."remainingWorkUnits" > 0
        AND (${cursor}::uuid IS NULL OR q."executionId" > ${cursor}::uuid)
        AND (
          (
            (
              p."gateClosedAt" IS NOT NULL
              OR p.status IN ('COMPLETED','CANCELLED','EXPIRED','INTERRUPTED','SYSTEM_ERROR')
              OR ${TERMINAL_BUILD_FOR_QUOTA}
            )
            AND q."remainingWorkUnits" <> COALESCE((
              SELECT SUM(t."workShare")
              FROM checker_tasks t
              JOIN checker_executions ce
                ON ce.id = t."checkerExecutionId"
              WHERE ce."executionId" = p.id
                AND t."workReleasedAt" IS NULL
            ), 0)
          )
          OR EXISTS (
            SELECT 1
            FROM checker_tasks t
            JOIN checker_executions ce
              ON ce.id = t."checkerExecutionId"
            WHERE ce."executionId" = p.id
              AND t.status IN ('AC','WA','RE','TLE','MLE','OUTPUT_LIMIT_EXCEEDED','SYSTEM_ERROR','CANCELLED')
              AND t."workReleasedAt" IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM checker_task_attempts a
                WHERE a."taskId" = t.id
                  AND a."settlementStatus" <> 'SETTLED'
              )
          )
        )
      ORDER BY q."executionId"
      LIMIT ${batchSize}
    `);

    if (candidates.length === 0) break;
    cursor = candidates[candidates.length - 1].executionId;

    for (const candidate of candidates) {
      try {
        const count = await withExecutionTransaction(client, async tx => {
          const released = await releaseUnmaterializedAdmissionQuota(tx, candidate.executionId);

          const tasks = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT t.id
            FROM checker_tasks t
            JOIN checker_executions ce
              ON ce.id = t."checkerExecutionId"
            WHERE ce."executionId" = ${candidate.executionId}::uuid
              AND t."workReleasedAt" IS NULL
              AND t.status IN ('AC','WA','RE','TLE','MLE','OUTPUT_LIMIT_EXCEEDED','SYSTEM_ERROR','CANCELLED')
            ORDER BY ce.id, t.ordinal, t.id
          `);

          let count = released > 0n ? 1 : 0;
          for (const task of tasks) {
            if (await releaseCheckerTaskQuota(tx, task.id)) count += 1;
          }
          return count;
        });

        recovered += count;
      } catch (error) {
        const details = getReconciliationError(error);
        recordAdmissionQuotaReconciliationFailure('candidate');

        logAdmissionQuotaError('admission_quota_reconciliation_failed', {
          stage: 'candidate',
          executionId: candidate.executionId,
          code: details.code,
          message: details.message,
        });

        // A telemetry failure must never prevent processing the next candidate.
        notifyReconciliationFailure(telemetry, 'candidate');
      }
    }

    if (candidates.length < batchSize) break;
  }

  return recovered;
}
