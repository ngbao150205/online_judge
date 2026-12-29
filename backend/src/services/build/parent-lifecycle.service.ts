import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import {
  closeParentGate,
  compareAndSetParent,
  finalizeParent,
  insertOfficialEvaluationOnce,
  lockParentGate,
  type ParentStatusValue,
} from '../../persistence/execution-persistence.js';

type DbLike = Pick<PrismaClient, '$queryRaw' | '$transaction'>;

export interface ParentLifecycleCursor {
  deadlineAt: Date;
  createdAt: Date;
  id: string;
}

type CandidateRow = ParentLifecycleCursor;

type ExecutionMetaRow = {
  type: 'PLAYGROUND' | 'PROBLEM_TRIAL' | 'PROBLEM_SUBMIT';
  interactiveRequired: boolean;
  checkerRequired: boolean;
  interactiveDisposition: string | null;
  checkerDisposition: string | null;
  snapshotCount: number;
  policyVersion: string;
};

type BuildJobRow = {
  id: string;
  status: string;
  failureKind: string | null;
  failureCode: string | null;
  currentAttemptId: string | null;
  currentGeneration: bigint;
  selectedArtifactId: string | null;
};

type BuildAttemptRow = {
  id: string;
  settlementStatus: string;
};

export interface ReconcileParentLifecyclesOptions {
  limit?: number;
  cursor?: ParentLifecycleCursor | null;
}

export interface ReconcileParentLifecyclesResult {
  nextCursor: ParentLifecycleCursor | null;
  scanned: number;
  advancedToDispatching: number;
  closedForDeadlineOrFailure: number;
  finalizedCompleted: number;
  finalizedCancelled: number;
  finalizedExpired: number;
  finalizedInterrupted: number;
  finalizedSystemError: number;
  waiting: number;
  failed: Array<{ executionId: string; code: string }>;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const TERMINAL_STATUSES = new Set(['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR']);

function normalizeLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(raw) || raw <= 0) throw new Error('PARENT_LIFECYCLE_LIMIT_INVALID');
  return Math.min(raw, MAX_LIMIT);
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string' && rec.code.trim() !== '') return rec.code;
    if (typeof rec.message === 'string' && rec.message.trim() !== '') return rec.message;
  }
  return 'UNKNOWN_ERROR';
}

function sha256Digest(material: string): Uint8Array<ArrayBuffer> {
  const hash = createHash('sha256').update(material).digest();
  const out = new Uint8Array(new ArrayBuffer(hash.byteLength));
  out.set(hash);
  return out;
}

const OFFICIAL_VERDICT_TO_SUBMISSION_STATUS = {
  ACCEPTED: 'ACCEPTED',
  WRONG_ANSWER: 'WRONG_ANSWER',
  RUNTIME_ERROR: 'RUNTIME_ERROR',
  TIME_LIMIT_EXCEEDED: 'TIME_LIMIT_EXCEEDED',
  MEMORY_LIMIT_EXCEEDED: 'MEMORY_LIMIT_EXCEEDED',
  OUTPUT_LIMIT_EXCEEDED: 'RUNTIME_ERROR',
  COMPILE_ERROR: 'COMPILE_ERROR',
} as const;

function mapOfficialToSubmissionStatus(
  official: { state: string; verdict: string | null } | null,
) {
  if (!official) return null;
  if (official.state === 'INCOMPLETE') return 'SYSTEM_ERROR' as const;
  if (official.state === 'FINAL' && official.verdict) {
    return OFFICIAL_VERDICT_TO_SUBMISSION_STATUS[
      official.verdict as keyof typeof OFFICIAL_VERDICT_TO_SUBMISSION_STATUS
    ] ?? null;
  }
  return null;
}

export async function reconcileParentLifecycles(
  db: DbLike,
  options: ReconcileParentLifecyclesOptions = {},
): Promise<ReconcileParentLifecyclesResult> {
  const limit = normalizeLimit(options.limit);
  const cursor = options.cursor;

  // Advance through waiting candidates instead of repeatedly
  // scanning the same prefix of the eligible parent set.
  const cursorPredicate = cursor
    ? Prisma.sql`
        AND (ie."deadlineAt", ie."createdAt", ie.id) >
            (${cursor.deadlineAt}::timestamptz,
             ${cursor.createdAt}::timestamptz,
             ${cursor.id}::uuid)
      `
    : Prisma.empty;

  const candidates = await db.$queryRaw<CandidateRow[]>(Prisma.sql`
    SELECT ie.id::text AS id,
           ie."deadlineAt",
           ie."createdAt"
    FROM interactive_executions ie
    LEFT JOIN build_jobs bj ON bj."executionId" = ie.id
    WHERE ie.status IN (
      'CREATED'::"ParentStatus",
      'BUILDING'::"ParentStatus",
      'DISPATCHING'::"ParentStatus",
      'RUNNING'::"ParentStatus",
      'FINALIZING'::"ParentStatus",
      'STOPPING'::"ParentStatus"
    )
      AND (
        ie.status = 'STOPPING'::"ParentStatus"
        OR ie."deadlineAt" <= NOW()
        OR (
          ie.status = 'BUILDING'::"ParentStatus"
          AND bj.status IN (
            'SUCCEEDED'::"BuildJobStatus",
            'FAILED'::"BuildJobStatus",
            'CANCELLED'::"BuildJobStatus"
          )
        )
        OR ie.status = 'FINALIZING'::"ParentStatus"
      )
    ${cursorPredicate}
    ORDER BY ie."deadlineAt" ASC, ie."createdAt" ASC, ie.id ASC
    LIMIT ${limit}
  `);

  const result: ReconcileParentLifecyclesResult = {
    // Reset at the end of a sweep so previously waiting parents
    // and newly eligible earlier candidates are revisited.
    nextCursor: candidates.length === limit
      ? (candidates[candidates.length - 1] ?? null)
      : null,
    scanned: candidates.length,
    advancedToDispatching: 0,
    closedForDeadlineOrFailure: 0,
    finalizedCompleted: 0,
    finalizedCancelled: 0,
    finalizedExpired: 0,
    finalizedInterrupted: 0,
    finalizedSystemError: 0,
    waiting: 0,
    failed: [],
  };

  for (const candidate of candidates) {
    try {
      const action = await db.$transaction(async (tx) => {
        // Lock order: Parent -> BuildJob -> BuildAttempt.
        let parent = await lockParentGate(tx, candidate.id, 'UPDATE');
        if (TERMINAL_STATUSES.has(parent.status)) return 'WAITING' as const;

        const metaRows = await tx.$queryRaw<ExecutionMetaRow[]>(Prisma.sql`
          SELECT type::text AS type,
                 "interactiveRequired",
                 "checkerRequired",
                 "interactiveDisposition",
                 "checkerDisposition",
                 "snapshotCount",
                 "policyVersion"
          FROM interactive_executions
          WHERE id = ${candidate.id}::uuid
        `);
        const meta = metaRows[0];
        if (!meta) return 'WAITING' as const;

        const jobRows = await tx.$queryRaw<BuildJobRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 status::text AS status,
                 "failureKind"::text AS "failureKind",
                 "failureCode",
                 "currentAttemptId"::text AS "currentAttemptId",
                 "currentGeneration",
                 "selectedArtifactId"::text AS "selectedArtifactId"
          FROM build_jobs
          WHERE "executionId" = ${candidate.id}::uuid
          FOR UPDATE
        `);
        let job = jobRows[0] ?? null;

        let currentAttempt: BuildAttemptRow | null = null;
        if (job?.currentAttemptId) {
          const attemptRows = await tx.$queryRaw<BuildAttemptRow[]>(Prisma.sql`
            SELECT id::text AS id,
                   "settlementStatus"::text AS "settlementStatus"
            FROM build_attempts
            WHERE id = ${job.currentAttemptId}::uuid
              AND "buildJobId" = ${job.id}::uuid
            FOR UPDATE
          `);
          currentAttempt = attemptRows[0] ?? null;
        }

        const setMissingDispositions = async (disposition: 'NOT_STARTED' | 'CANCELLED') => {
          const interactiveCountRows = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT count(*)::bigint AS count FROM interactive_sessions WHERE "executionId" = ${candidate.id}::uuid
          `);
          const checkerCountRows = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT count(*)::bigint AS count FROM checker_executions WHERE "executionId" = ${candidate.id}::uuid
          `);
          const needInteractive = meta.interactiveRequired
            && (interactiveCountRows[0]?.count ?? 0n) === 0n
            && meta.interactiveDisposition === null;
          const needChecker = meta.checkerRequired
            && (checkerCountRows[0]?.count ?? 0n) === 0n
            && meta.checkerDisposition === null;
          if (!needInteractive && !needChecker) return;
          const updated = await tx.$queryRaw<Array<{ version: bigint }>>(Prisma.sql`
            UPDATE interactive_executions
            SET "interactiveDisposition" = CASE WHEN ${needInteractive} THEN ${disposition} ELSE "interactiveDisposition" END,
                "checkerDisposition" = CASE WHEN ${needChecker} THEN ${disposition} ELSE "checkerDisposition" END,
                version = version + 1
            WHERE id = ${candidate.id}::uuid
              AND version = ${parent.version}
            RETURNING version
          `);
          if (updated[0]) {
            parent = { ...parent, version: updated[0].version };
          }
        };

        const ensureSubmissionIncompleteEvaluation = async (
          incompleteCause: 'USER_CANCELLED' | 'PARENT_DEADLINE' | 'INTERRUPTED' | 'BUILD_TIMEOUT' | 'BUILD_SYSTEM_ERROR' | 'SYSTEM_FAILURE',
        ) => {
          if (meta.type !== 'PROBLEM_SUBMIT') return null;
          const existing = await tx.officialEvaluation.findUnique({
            where: { executionId: candidate.id },
            select: { id: true, state: true, verdict: true },
          });
          if (existing) return existing;
          const submission = await tx.submission.findUnique({
            where: { executionId: candidate.id },
            select: { id: true },
          });
          if (!submission) throw new Error('SUBMISSION_MISSING_FOR_PROBLEM_SUBMIT');
          const digest = sha256Digest(`official:${candidate.id}:INCOMPLETE:${incompleteCause}:${job?.currentGeneration.toString() ?? '0'}`);
          await insertOfficialEvaluationOnce(tx, {
            evaluation: {
              execution: { connect: { id: candidate.id } },
              submission: { connect: { id: submission.id } },
              state: 'INCOMPLETE',
              incompleteCause,
              policyVersion: meta.policyVersion,
              sourceBuildGeneration: job?.currentGeneration ?? null,
              requiredCount: meta.snapshotCount,
              adjudicatedCount: 0,
              acceptedCount: 0,
              metrics: {},
              metricsAvailable: false,
              digest,
            },
            projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'],
            notification: {
              eventId: `official-eval:${candidate.id}`,
              payload: { executionId: candidate.id, state: 'INCOMPLETE', incompleteCause },
            },
          });
          return { state: 'INCOMPLETE' as const, verdict: null };
        };

        const finalizeStopping = async (): Promise<'CANCELLED' | 'EXPIRED' | 'INTERRUPTED' | 'SYSTEM_ERROR' | 'WAITING'> => {
          if (job && ['PENDING', 'QUEUED', 'RETRY_WAIT', 'RUNNING'].includes(job.status)) {
            if (!currentAttempt && !job.currentAttemptId && ['PENDING', 'QUEUED', 'RETRY_WAIT'].includes(job.status)) {
              const existingAttempts = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                SELECT id::text AS id
                FROM build_attempts
                WHERE "buildJobId" = ${job.id}::uuid
                LIMIT 1
              `);
              const existingGrants = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                SELECT id::text AS id
                FROM host_launch_grants
                WHERE "buildJobId" = ${job.id}::uuid
                LIMIT 1
              `);
              if (existingAttempts.length === 0 && existingGrants.length === 0) {
                const closedJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                  UPDATE build_jobs
                  SET status = 'CANCELLED'::"BuildJobStatus",
                      "completedAt" = COALESCE("completedAt", clock_timestamp()),
                      version = version + 1
                  WHERE id = ${job.id}::uuid
                    AND "currentAttemptId" IS NULL
                    AND status IN ('PENDING'::"BuildJobStatus", 'QUEUED'::"BuildJobStatus", 'RETRY_WAIT'::"BuildJobStatus")
                  RETURNING id::text AS id
                `);
                if (closedJobs.length > 0) job = { ...job, status: 'CANCELLED' };
              }
            } else if (currentAttempt && currentAttempt.settlementStatus === 'SETTLED') {
              const activeGrants = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                SELECT id::text AS id
                FROM host_launch_grants
                WHERE "executionId" = ${candidate.id}::uuid
                  AND status IN ('ISSUED'::"HostLaunchGrantStatus", 'CONSUMED'::"HostLaunchGrantStatus", 'CANCEL_REQUESTED'::"HostLaunchGrantStatus")
                LIMIT 1
              `);
              if (activeGrants.length === 0) {
                const closedJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                  UPDATE build_jobs
                  SET status = 'CANCELLED'::"BuildJobStatus",
                      "completedAt" = COALESCE("completedAt", clock_timestamp()),
                      version = version + 1
                  WHERE id = ${job.id}::uuid
                    AND status IN ('PENDING'::"BuildJobStatus", 'QUEUED'::"BuildJobStatus", 'RETRY_WAIT'::"BuildJobStatus", 'RUNNING'::"BuildJobStatus")
                  RETURNING id::text AS id
                `);
                if (closedJobs.length > 0) {
                  await tx.$queryRaw(Prisma.sql`
                    UPDATE execution_artifacts
                    SET lifecycle = 'FAILED'::"ArtifactLifecycle",
                        "quarantineCause" = ${parent.closeCause ?? 'CANCELLED'},
                        "versionGuard" = "versionGuard" + 1
                    WHERE "buildAttemptId" = ${currentAttempt.id}::uuid
                      AND lifecycle = 'BUILDING'::"ArtifactLifecycle"
                    RETURNING id::text AS id
                  `);
                  job = { ...job, status: 'CANCELLED' };
                }
              }
            }
          }

          await setMissingDispositions('CANCELLED');

          const readinessRows = await tx.$queryRaw<Array<{ settlement: string; logicalWorkClosed: boolean }>>(Prisma.sql`
            SELECT execution_runtime_settlement(${candidate.id}::uuid)::text AS settlement,
                   execution_logical_work_closed(${candidate.id}::uuid) AS "logicalWorkClosed"
          `);
          const settlement = readinessRows[0]?.settlement;
          const logicalWorkClosed = readinessRows[0]?.logicalWorkClosed === true;
          if (!logicalWorkClosed || !settlement || settlement === 'PENDING') {
            return 'WAITING';
          }

          const terminalStatus: 'CANCELLED' | 'EXPIRED' | 'INTERRUPTED' | 'SYSTEM_ERROR' =
            parent.closeCause === 'USER_STOP'
              ? (settlement === 'SETTLED' ? 'CANCELLED' : 'INTERRUPTED')
              : parent.closeCause === 'PARENT_DEADLINE'
                ? (settlement === 'SETTLED' ? 'EXPIRED' : 'INTERRUPTED')
                : 'SYSTEM_ERROR';

          const incompleteCause = parent.closeCause === 'USER_STOP'
            ? 'USER_CANCELLED'
            : parent.closeCause === 'PARENT_DEADLINE'
              ? 'PARENT_DEADLINE'
              : terminalStatus === 'INTERRUPTED'
                ? 'INTERRUPTED'
                : job?.failureKind === 'BUILD_TIMEOUT'
                  ? 'BUILD_TIMEOUT'
                  : (job?.failureKind === 'SYSTEM_ERROR' || job?.failureKind === 'CONFIGURATION_ERROR')
                    ? 'BUILD_SYSTEM_ERROR'
                    : 'SYSTEM_FAILURE';

          const official = await ensureSubmissionIncompleteEvaluation(incompleteCause);
          const interactiveRow = await tx.interactiveSession.findUnique({ where: { executionId: candidate.id }, select: { status: true } });
          const checkerRow = await tx.checkerExecution.findUnique({ where: { executionId: candidate.id }, select: { status: true, verdict: true } });

          const finalized = await finalizeParent(tx, {
            executionId: candidate.id,
            expectedVersion: parent.version,
            expectedStatus: 'STOPPING',
            terminalStatus,
            finalResult: {
              parentStatus: terminalStatus,
              buildStatus: (job?.status as 'PENDING' | 'QUEUED' | 'RUNNING' | 'RETRY_WAIT' | 'INTERRUPTED' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | undefined) ?? null,
              buildFailureKind: (job?.failureKind as 'COMPILE_ERROR' | 'BUILD_TIMEOUT' | 'SYSTEM_ERROR' | 'CONFIGURATION_ERROR' | undefined) ?? null,
              interactiveStatus: interactiveRow?.status ?? null,
              checkerStatus: checkerRow?.status ?? null,
              checkerVerdict: checkerRow?.verdict ?? null,
              officialState: official ? official.state : null,
              officialVerdict: official ? official.verdict : null,
              submissionStatus: mapOfficialToSubmissionStatus(official),
              runtimeSettlement: settlement as 'SETTLED' | 'UNRESOLVED',
              formatVersion: 1,
              interactiveSummary: {},
              checkerSummary: {},
              safeMetrics: {},
              runtimeSettlementAt: settlement === 'SETTLED' ? new Date() : null,
            },
            eventId: `parent-finalized:${candidate.id}`,
            payload: { executionId: candidate.id, terminalStatus, closeCause: parent.closeCause },
          });
          return finalized ? terminalStatus : 'WAITING';
        };

        // 1. Deadline wins whenever the gate is still open and deadline has elapsed.
        if (parent.gateClosedAt === null && parent.deadlineElapsed) {
          const closed = await closeParentGate(tx, {
            executionId: candidate.id,
            cancellationId: `parent-deadline:${candidate.id}`,
            requestedCause: 'SYSTEM_FAILURE',
            eventId: `parent-cancel:${candidate.id}:deadline`,
          });
          parent = closed.gate;
          const outcome = await finalizeStopping();
          return outcome === 'WAITING' ? ('CLOSED_GATE' as const) : outcome;
        }

        // 2. Stopping executions drain toward CANCELLED / EXPIRED / INTERRUPTED / SYSTEM_ERROR.
        if (parent.status === 'STOPPING') {
          return finalizeStopping();
        }

        // 3. Build succeeded while gate is open: advance BUILDING -> DISPATCHING only.
        // Do NOT finalize COMPLETED here because Interactive/Checker branches are separate stages.
        if (parent.status === 'BUILDING' && job?.status === 'SUCCEEDED' && job.selectedArtifactId) {
          const artifactRows = await tx.$queryRaw<Array<{ lifecycle: string }>>(Prisma.sql`
            SELECT lifecycle::text AS lifecycle
            FROM execution_artifacts
            WHERE id = ${job.selectedArtifactId}::uuid
          `);
          if (artifactRows[0]?.lifecycle !== 'READY') return 'WAITING' as const;
          const advanced = await compareAndSetParent(tx, {
            executionId: candidate.id,
            expectedVersion: parent.version,
            expectedStatus: 'BUILDING',
            nextStatus: 'DISPATCHING',
          });
          return advanced ? ('ADVANCED_TO_DISPATCHING' as const) : ('WAITING' as const);
        }

        // 4. Severe build failure or build cancellation while gate is open closes gate with SYSTEM_FAILURE.
        if (
          parent.gateClosedAt === null
          && job
          && (
            (job.status === 'FAILED' && job.failureKind !== 'COMPILE_ERROR')
            || job.status === 'CANCELLED'
          )
        ) {
          const closed = await closeParentGate(tx, {
            executionId: candidate.id,
            cancellationId: `build-failure:${job.id}`,
            requestedCause: 'SYSTEM_FAILURE',
            eventId: `parent-cancel:${candidate.id}:build-failure:${job.id}`,
          });
          parent = closed.gate;
          const outcome = await finalizeStopping();
          return outcome === 'WAITING' ? ('CLOSED_GATE' as const) : outcome;
        }

        // 5. Compile Error (non-severe business verdict) transitions BUILDING -> FINALIZING -> COMPLETED.
        if (
          (parent.status === 'BUILDING' || parent.status === 'FINALIZING')
          && job?.status === 'FAILED'
          && job.failureKind === 'COMPILE_ERROR'
        ) {
          if (parent.status === 'BUILDING') {
            const moved = await compareAndSetParent(tx, {
              executionId: candidate.id,
              expectedVersion: parent.version,
              expectedStatus: 'BUILDING',
              nextStatus: 'FINALIZING',
            });
            if (!moved) return 'WAITING' as const;
            parent = { ...parent, status: 'FINALIZING', version: parent.version + 1n };
          }

          const readinessRows = await tx.$queryRaw<Array<{ settlement: string }>>(Prisma.sql`
            SELECT execution_runtime_settlement(${candidate.id}::uuid)::text AS settlement
          `);
          const settlement = readinessRows[0]?.settlement;
          if (!settlement || settlement === 'PENDING') return 'WAITING' as const;

          await setMissingDispositions('NOT_STARTED');

          if (settlement === 'UNRESOLVED') {
            const official = await ensureSubmissionIncompleteEvaluation('INTERRUPTED');
            const interactiveRow = await tx.interactiveSession.findUnique({ where: { executionId: candidate.id }, select: { status: true } });
            const checkerRow = await tx.checkerExecution.findUnique({ where: { executionId: candidate.id }, select: { status: true, verdict: true } });
            const finalized = await finalizeParent(tx, {
              executionId: candidate.id,
              expectedVersion: parent.version,
              expectedStatus: parent.status as ParentStatusValue,
              terminalStatus: 'INTERRUPTED',
              finalResult: {
                parentStatus: 'INTERRUPTED',
                buildStatus: 'FAILED',
                buildFailureKind: 'COMPILE_ERROR',
                interactiveStatus: interactiveRow?.status ?? null,
                checkerStatus: checkerRow?.status ?? null,
                checkerVerdict: checkerRow?.verdict ?? null,
                officialState: official ? official.state : null,
                officialVerdict: official ? official.verdict : null,
                submissionStatus: mapOfficialToSubmissionStatus(official),
                runtimeSettlement: 'UNRESOLVED',
                formatVersion: 1,
                interactiveSummary: {},
                checkerSummary: {},
                safeMetrics: {},
                runtimeSettlementAt: null,
              },
              eventId: `parent-finalized:${candidate.id}`,
              payload: { executionId: candidate.id, terminalStatus: 'INTERRUPTED', reason: 'COMPILE_ERROR_UNRESOLVED_RUNTIME' },
            });
            return finalized ? ('INTERRUPTED' as const) : ('WAITING' as const);
          }

          // Commit OfficialEvaluation(FINAL, COMPILE_ERROR) BEFORE finalizeParent closes the gate.
          let officialState: 'FINAL' | null = null;
          let officialVerdict: 'COMPILE_ERROR' | null = null;
          let submissionStatus: 'COMPILE_ERROR' | null = null;
          if (meta.type === 'PROBLEM_SUBMIT') {
            const submission = await tx.submission.findUnique({
              where: { executionId: candidate.id },
              select: { id: true },
            });
            if (!submission) throw new Error('SUBMISSION_MISSING_FOR_PROBLEM_SUBMIT');
            const digest = sha256Digest(`official:${candidate.id}:FINAL:COMPILE_ERROR:${job.currentGeneration.toString()}`);
            await insertOfficialEvaluationOnce(tx, {
              evaluation: {
                execution: { connect: { id: candidate.id } },
                submission: { connect: { id: submission.id } },
                state: 'FINAL',
                verdict: 'COMPILE_ERROR',
                policyVersion: meta.policyVersion,
                sourceBuildGeneration: job.currentGeneration,
                requiredCount: meta.snapshotCount,
                adjudicatedCount: 0,
                acceptedCount: 0,
                metrics: {},
                metricsAvailable: false,
                digest,
              },
              projectionKinds: ['BUSINESS_EFFECT', 'TASK_VIEW'],
              notification: {
                eventId: `official-eval:${candidate.id}`,
                payload: { executionId: candidate.id, state: 'FINAL', verdict: 'COMPILE_ERROR' },
              },
            });
            officialState = 'FINAL';
            officialVerdict = 'COMPILE_ERROR';
            submissionStatus = 'COMPILE_ERROR';
          }

          const interactiveRow = await tx.interactiveSession.findUnique({ where: { executionId: candidate.id }, select: { status: true } });
          const checkerRow = await tx.checkerExecution.findUnique({ where: { executionId: candidate.id }, select: { status: true, verdict: true } });
          const finalized = await finalizeParent(tx, {
            executionId: candidate.id,
            expectedVersion: parent.version,
            expectedStatus: 'FINALIZING',
            terminalStatus: 'COMPLETED',
            finalResult: {
              parentStatus: 'COMPLETED',
              buildStatus: 'FAILED',
              buildFailureKind: 'COMPILE_ERROR',
              interactiveStatus: interactiveRow?.status ?? null,
              checkerStatus: checkerRow?.status ?? null,
              checkerVerdict: checkerRow?.verdict ?? null,
              officialState,
              officialVerdict,
              submissionStatus,
              runtimeSettlement: 'SETTLED',
              formatVersion: 1,
              interactiveSummary: {},
              checkerSummary: {},
              safeMetrics: {},
              runtimeSettlementAt: new Date(),
            },
            eventId: `parent-finalized:${candidate.id}`,
            payload: { executionId: candidate.id, terminalStatus: 'COMPLETED', reason: 'COMPILE_ERROR' },
          });
          return finalized ? ('COMPLETED' as const) : ('WAITING' as const);
        }

        return 'WAITING' as const;
      });

      if (action === 'ADVANCED_TO_DISPATCHING') result.advancedToDispatching += 1;
      else if (action === 'CLOSED_GATE') result.closedForDeadlineOrFailure += 1;
      else if (action === 'COMPLETED') result.finalizedCompleted += 1;
      else if (action === 'CANCELLED') result.finalizedCancelled += 1;
      else if (action === 'EXPIRED') result.finalizedExpired += 1;
      else if (action === 'INTERRUPTED') result.finalizedInterrupted += 1;
      else if (action === 'SYSTEM_ERROR') result.finalizedSystemError += 1;
      else result.waiting += 1;
    } catch (error) {
      result.failed.push({
        executionId: candidate.id,
        code: extractErrorCode(error),
      });
    }
  }

  return result;
}
