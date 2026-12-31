import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { enqueueCancelBuildCommand } from './build-dispatcher.service.js';
import {
  recordBuildSlotCleanupFailure,
  recordBuildSlotsReleased,
} from '../../monitoring/metrics.js';

type DbLike = Pick<PrismaClient, '$queryRaw' | '$transaction'>;

type ClaimedCancelEvent = {
  id: string;
  eventId: string;
  executionId: string;
  payload: unknown;
  attempts: number;
};

type LockedParentRow = {
  id: string;
  status: string;
  closeCause: string | null;
  cancellationId: string | null;
  interactiveRequired: boolean;
  checkerRequired: boolean;
  interactiveDisposition: string | null;
  checkerDisposition: string | null;
};

type LockedBuildJobRow = {
  id: string;
  status: string;
  currentAttemptId: string | null;
  currentGeneration: bigint;
};

type LockedAttemptRow = {
  id: string;
  generation: bigint;
  runtimeIdentity: string | null;
  launchGrantedAt: Date | null;
  fencedAt: Date | null;
  settlementStatus: string;
};

type ExistingEvidenceRow = {
  evidenceId: string;
  evidenceRef: string | null;
  executionId: string;
  generation: bigint;
  runtimeIdentity: string | null;
};

export interface ConsumeParentCancellationOptions {
  batchSize?: number;
  leaseSeconds?: number;
  maxBackoffSeconds?: number;
}

export interface ConsumeParentCancellationResult {
  claimed: number;
  acknowledged: number;
  buildRequestsCancelled: number;
  cancelCommandsEnqueued: number;
  buildJobsCancelled: number;
  settledNoGrant: number;
  reservationsReleased: number;
  unresolved: number;
  failed: Array<{ eventId: string; code: string }>;
}

const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_LEASE_SECONDS = 30;
const DEFAULT_MAX_BACKOFF_SECONDS = 60;

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string' && rec.code.trim() !== '') return rec.code;
    if (typeof rec.message === 'string' && rec.message.trim() !== '') return rec.message;
  }
  return 'UNKNOWN_ERROR';
}

function mapCancellationReason(closeCause: string | null): 'USER_STOP' | 'PARENT_DEADLINE' | 'RECOVERY' {
  if (closeCause === 'PARENT_DEADLINE') return 'PARENT_DEADLINE';
  if (closeCause === 'USER_STOP') return 'USER_STOP';
  return 'RECOVERY';
}

function retryBackoffSeconds(attempts: number, maxBackoffSeconds: number): number {
  const safeAttempts = Math.max(1, Math.trunc(attempts));
  return Math.min(Math.max(1, maxBackoffSeconds), 2 ** Math.min(safeAttempts - 1, 10));
}

export async function consumeParentCancellationEvents(
  db: DbLike,
  options: ConsumeParentCancellationOptions = {},
): Promise<ConsumeParentCancellationResult> {
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const maxBackoffSeconds = options.maxBackoffSeconds ?? DEFAULT_MAX_BACKOFF_SECONDS;
  if (!Number.isInteger(batchSize) || batchSize <= 0 || batchSize > 500) {
    throw new Error('CANCELLATION_BATCH_SIZE_INVALID');
  }
  const leaseToken = randomUUID();

  const claimed = await db.$queryRaw<ClaimedCancelEvent[]>(Prisma.sql`
    WITH candidates AS (
      SELECT eo.id
      FROM execution_outbox eo
      WHERE eo."eventType" = 'PARENT_CANCELLATION_REQUESTED'
        AND eo."acknowledgedAt" IS NULL
        AND eo."cancelledAt" IS NULL
        AND eo."availableAt" <= clock_timestamp()
        AND (eo."leaseUntil" IS NULL OR eo."leaseUntil" <= clock_timestamp())
      ORDER BY eo."availableAt" ASC, eo."createdAt" ASC
      LIMIT ${batchSize}
      FOR UPDATE OF eo SKIP LOCKED
    )
    UPDATE execution_outbox eo
    SET "leaseUntil" = clock_timestamp() + (${leaseSeconds} * interval '1 second'),
        "leaseToken" = ${leaseToken}::uuid,
        attempts = eo.attempts + 1
    FROM candidates
    WHERE eo.id = candidates.id
    RETURNING eo.id::text AS id,
              eo."eventId",
              eo."executionId"::text AS "executionId",
              eo.payload,
              eo.attempts
  `);

  const result: ConsumeParentCancellationResult = {
    claimed: claimed.length,
    acknowledged: 0,
    buildRequestsCancelled: 0,
    cancelCommandsEnqueued: 0,
    buildJobsCancelled: 0,
    settledNoGrant: 0,
    reservationsReleased: 0,
    unresolved: 0,
    failed: [],
  };

  for (const event of claimed) {
    try {
      const outcome = await db.$transaction(async (tx) => {
        let buildRequestsCancelled = 0;
        let cancelCommandsEnqueued = 0;
        let buildJobsCancelled = 0;
        let settledNoGrant = 0;
        let reservationsReleased = 0;
        let unresolved = 0;

        // Approved lock order: Parent -> BuildJob -> BuildAttempt -> Grant/Command/Evidence/Reservation.
        const parents = await tx.$queryRaw<LockedParentRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 status::text AS status,
                 "closeCause",
                 "cancellationId",
                 "interactiveRequired",
                 "checkerRequired",
                 "interactiveDisposition",
                 "checkerDisposition"
          FROM interactive_executions
          WHERE id = ${event.executionId}::uuid
          FOR SHARE
        `);
        const parent = parents[0];
        if (!parent) {
          throw new Error('EXECUTION_NOT_FOUND');
        }

        const cancelledOutbox = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          UPDATE execution_outbox
          SET "cancelledAt" = clock_timestamp(),
              "leaseUntil" = NULL,
              "leaseToken" = NULL,
              "lastError" = 'PARENT_GATE_CLOSED'
          WHERE "executionId" = ${event.executionId}::uuid
            AND "eventType" = 'BuildRequested'
            AND "deliveredAt" IS NULL
            AND "cancelledAt" IS NULL
          RETURNING id::text AS id
        `);
        buildRequestsCancelled += cancelledOutbox.length;

        const jobs = await tx.$queryRaw<LockedBuildJobRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 status::text AS status,
                 "currentAttemptId"::text AS "currentAttemptId",
                 "currentGeneration"
          FROM build_jobs
          WHERE "executionId" = ${event.executionId}::uuid
          FOR UPDATE
        `);
        const job = jobs[0];

        if (job) {
          let attempt: LockedAttemptRow | undefined;
          if (job.currentAttemptId) {
            const attemptRows = await tx.$queryRaw<LockedAttemptRow[]>(Prisma.sql`
              SELECT id::text AS id,
                     generation,
                     "runtimeIdentity",
                     "launchGrantedAt",
                     "fencedAt",
                     "settlementStatus"::text AS "settlementStatus"
              FROM build_attempts
              WHERE id = ${job.currentAttemptId}::uuid
                AND "buildJobId" = ${job.id}::uuid
                AND generation = ${job.currentGeneration}
              FOR UPDATE
            `);
            attempt = attemptRows[0];
          }

          // Defense in depth: transition any active grant created concurrently before gate closed.
          const activeGrants = await tx.$queryRaw<Array<{
            id: string;
            hostId: string;
            buildAttemptId: string;
            generation: bigint;
          }>>(Prisma.sql`
            UPDATE host_launch_grants
            SET status = 'CANCEL_REQUESTED'::"HostLaunchGrantStatus",
                "cancelRequestedAt" = COALESCE("cancelRequestedAt", clock_timestamp()),
                "stateVersion" = "stateVersion" + 1,
                "updatedAt" = clock_timestamp()
            WHERE "executionId" = ${event.executionId}::uuid
              AND status IN ('ISSUED'::"HostLaunchGrantStatus", 'CONSUMED'::"HostLaunchGrantStatus")
            RETURNING id::text AS id,
                      "hostId",
                      "buildAttemptId"::text AS "buildAttemptId",
                      generation
          `);

          const cancelReason = mapCancellationReason(parent.closeCause);
          const baseCancellationId = parent.cancellationId ?? `parent-cancel:${event.executionId}`;
          for (const grant of activeGrants) {
            const enq = await enqueueCancelBuildCommand(tx, {
              hostId: grant.hostId,
              executionId: event.executionId,
              buildJobId: job.id,
              buildAttemptId: grant.buildAttemptId,
              generation: grant.generation,
              grantId: grant.id,
              cancellationId: `${baseCancellationId}:${grant.id}`,
              cancellationReason: cancelReason,
            });
            if (enq.created) cancelCommandsEnqueued += 1;
          }

          if (!attempt && !job.currentAttemptId && ['PENDING', 'QUEUED', 'RETRY_WAIT'].includes(job.status)) {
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
              const cancelledJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                UPDATE build_jobs
                SET status = 'CANCELLED'::"BuildJobStatus",
                    "completedAt" = COALESCE("completedAt", clock_timestamp()),
                    version = version + 1
                WHERE id = ${job.id}::uuid
                  AND "currentAttemptId" IS NULL
                  AND status IN ('PENDING'::"BuildJobStatus", 'QUEUED'::"BuildJobStatus", 'RETRY_WAIT'::"BuildJobStatus")
                RETURNING id::text AS id
              `);
              if (cancelledJobs.length > 0) buildJobsCancelled += 1;
            }
          } else if (attempt && ['PENDING', 'QUEUED', 'RETRY_WAIT', 'RUNNING'].includes(job.status)) {
            const anyGrant = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
              SELECT id::text AS id
              FROM host_launch_grants
              WHERE "buildAttemptId" = ${attempt.id}::uuid
                AND generation = ${attempt.generation}
              LIMIT 1
            `);

            if (anyGrant.length === 0 && attempt.settlementStatus === 'PENDING') {
              const authRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                SELECT id::text AS id
                FROM host_workspace_authorizations
                WHERE "buildAttemptId" = ${attempt.id}::uuid
                  AND generation = ${attempt.generation}
                  AND decision = 'AUTHORIZED'::"HostWorkspaceAuthorizationDecision"
                LIMIT 1
              `);

              if (authRows.length > 0) {
                const marked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                  UPDATE build_attempts
                  SET "fencedAt" = CASE WHEN "launchGrantedAt" IS NOT NULL THEN COALESCE("fencedAt", clock_timestamp()) ELSE "fencedAt" END,
                      "settlementStatus" = 'UNRESOLVED'::"RuntimeSettlementStatus",
                      version = version + 1
                  WHERE id = ${attempt.id}::uuid
                    AND "settlementStatus" = 'PENDING'::"RuntimeSettlementStatus"
                  RETURNING id::text AS id
                `);
                if (marked.length > 0) unresolved += 1;
              } else {
                const hasLaunch = attempt.launchGrantedAt !== null;
                if (hasLaunch && attempt.fencedAt === null) {
                  await tx.$queryRaw(Prisma.sql`
                    UPDATE build_attempts
                    SET "fencedAt" = clock_timestamp(),
                        version = version + 1
                    WHERE id = ${attempt.id}::uuid
                      AND "fencedAt" IS NULL
                    RETURNING id::text AS id
                  `);
                }

                const existingEv = await tx.$queryRaw<ExistingEvidenceRow[]>(Prisma.sql`
                  SELECT "evidenceId",
                         "evidenceRef",
                         "executionId"::text AS "executionId",
                         generation,
                         "runtimeIdentity"
                  FROM runtime_settlement_evidence
                  WHERE "buildAttemptId" = ${attempt.id}::uuid
                    AND generation = ${attempt.generation}
                    AND settlement = 'SETTLED'::"RuntimeSettlementStatus"
                  ORDER BY "observedAt" ASC
                  LIMIT 1
                  FOR SHARE
                `);

                let evidenceRef: string;
                if (existingEv[0]) {
                  if (
                    existingEv[0].executionId !== event.executionId
                    || existingEv[0].generation !== attempt.generation
                    || existingEv[0].runtimeIdentity !== attempt.runtimeIdentity
                  ) {
                    throw new Error('SETTLEMENT_EVIDENCE_CONFLICT');
                  }
                  evidenceRef = existingEv[0].evidenceRef ?? existingEv[0].evidenceId;
                } else {
                  const evidenceId = `parent-cancel-no-grant:${attempt.id}:g${attempt.generation.toString()}`;
                  evidenceRef = `cancel:no-grant:${attempt.id}:g${attempt.generation.toString()}`;
                  const evidenceDigest = createHash('sha256')
                    .update(`${evidenceId}:${event.executionId}:${attempt.id}:${attempt.generation.toString()}:${attempt.runtimeIdentity ?? 'none'}`)
                    .digest();
                  await tx.$queryRaw(Prisma.sql`
                    INSERT INTO runtime_settlement_evidence (
                      id, "evidenceId", "executionId", generation, "runtimeIdentity",
                      "buildAttemptId", "noLaunchVerified", "fencingVerified",
                      "terminationVerified", "resourceCleanupVerified",
                      "evidenceDigest", "evidenceRef", "observedAt", settlement
                    ) VALUES (
                      ${randomUUID()}::uuid,
                      ${evidenceId},
                      ${event.executionId}::uuid,
                      ${attempt.generation},
                      ${attempt.runtimeIdentity},
                      ${attempt.id}::uuid,
                      ${!hasLaunch},
                      ${hasLaunch},
                      ${hasLaunch},
                      TRUE,
                      ${evidenceDigest},
                      ${evidenceRef},
                      clock_timestamp(),
                      'SETTLED'::"RuntimeSettlementStatus"
                    )
                    ON CONFLICT ("evidenceId") DO NOTHING
                  `);
                }

                const settledRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                  UPDATE build_attempts
                  SET "terminationVerifiedAt" = COALESCE("terminationVerifiedAt", clock_timestamp()),
                      "settlementStatus" = 'SETTLED'::"RuntimeSettlementStatus",
                      outcome = COALESCE(outcome, 'CANCELLED'),
                      "completedAt" = COALESCE("completedAt", clock_timestamp()),
                      version = version + 1
                  WHERE id = ${attempt.id}::uuid
                    AND "settlementStatus" <> 'SETTLED'::"RuntimeSettlementStatus"
                  RETURNING id::text AS id
                `);
                if (settledRows.length > 0) settledNoGrant += 1;

                const released = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                  UPDATE execution_reservations
                  SET status = 'RELEASED'::"ReservationStatus",
                      "releasedAt" = COALESCE("releasedAt", clock_timestamp()),
                      "evidenceRef" = COALESCE("evidenceRef", ${evidenceRef})
                  WHERE "buildAttemptId" = ${attempt.id}::uuid
                    AND generation = ${attempt.generation}
                    AND status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
                  RETURNING id::text AS id
                `);
                reservationsReleased += released.length;

                const cancelledJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                  UPDATE build_jobs
                  SET status = 'CANCELLED'::"BuildJobStatus",
                      "completedAt" = COALESCE("completedAt", clock_timestamp()),
                      version = version + 1
                  WHERE id = ${job.id}::uuid
                    AND status IN ('PENDING'::"BuildJobStatus", 'QUEUED'::"BuildJobStatus", 'RETRY_WAIT'::"BuildJobStatus", 'RUNNING'::"BuildJobStatus")
                  RETURNING id::text AS id
                `);
                if (cancelledJobs.length > 0) {
                  buildJobsCancelled += 1;
                  await tx.$queryRaw(Prisma.sql`
                    UPDATE execution_artifacts
                    SET lifecycle = 'FAILED'::"ArtifactLifecycle",
                        "quarantineCause" = ${parent.closeCause ?? 'CANCELLED'},
                        "versionGuard" = "versionGuard" + 1
                    WHERE "buildAttemptId" = ${attempt.id}::uuid
                      AND lifecycle = 'BUILDING'::"ArtifactLifecycle"
                    RETURNING id::text AS id
                  `);
                }
              }
            }
          }
        }

        const acked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          UPDATE execution_outbox
          SET "deliveredAt" = COALESCE("deliveredAt", clock_timestamp()),
              "acknowledgedAt" = clock_timestamp(),
              "leaseUntil" = NULL,
              "leaseToken" = NULL,
              "lastError" = NULL
          WHERE id = ${event.id}::uuid
            AND "leaseToken" = ${leaseToken}::uuid
            AND "acknowledgedAt" IS NULL
          RETURNING id::text AS id
        `);

        return {
          acknowledged: acked.length > 0,
          buildRequestsCancelled,
          cancelCommandsEnqueued,
          buildJobsCancelled,
          settledNoGrant,
          reservationsReleased,
          unresolved,
        };
      });

      if (outcome.acknowledged) result.acknowledged += 1;
      result.buildRequestsCancelled += outcome.buildRequestsCancelled;
      result.cancelCommandsEnqueued += outcome.cancelCommandsEnqueued;
      result.buildJobsCancelled += outcome.buildJobsCancelled;
      result.settledNoGrant += outcome.settledNoGrant;
      result.reservationsReleased += outcome.reservationsReleased;
      if (outcome.reservationsReleased > 0) {
        recordBuildSlotsReleased('parent_cancel', outcome.reservationsReleased);
      }
      result.unresolved += outcome.unresolved;
    } catch (error) {
      recordBuildSlotCleanupFailure('parent_cancel');
      const code = extractErrorCode(error);
      result.failed.push({ eventId: event.eventId, code });
      const backoff = retryBackoffSeconds(event.attempts, maxBackoffSeconds);
      try {
        await db.$queryRaw(Prisma.sql`
          UPDATE execution_outbox
          SET "availableAt" = clock_timestamp() + (${backoff} * interval '1 second'),
              "leaseUntil" = NULL,
              "leaseToken" = NULL,
              "lastError" = ${code.slice(0, 200)}
          WHERE id = ${event.id}::uuid
            AND "leaseToken" = ${leaseToken}::uuid
            AND "acknowledgedAt" IS NULL
        `);
      } catch {
        // Lease expiration recovers the row if backoff write fails.
      }
    }
  }

  return result;
}
