import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import {
  recordBuildSlotCleanupFailure,
  recordBuildSlotsReclaimed,
  recordBuildSlotsReleased,
  setBuildSlotCounts,
} from '../../monitoring/metrics.js';

type DbLike = Pick<PrismaClient, '$queryRaw' | '$transaction'>;

export type DispatchableBuildJob = {
  id: string;
  executionId: string;
  profile: string;
  currentAttemptId: string | null;
  currentGeneration: bigint;
  retryBudget: number;
  deadlineAt: Date;
  createdAt: Date;
};

export type ExpiredBuildLeaseCandidate = {
  buildJobId: string;
  executionId: string;
  buildAttemptId: string;
  generation: bigint;
  hostId: string | null;
  grantId: string | null;
  grantStatus: string | null;
  leaseUntil: Date;
};

type LockedAttemptRow = {
  id: string;
  runtimeIdentity: string | null;
  launchGrantedAt: Date | null;
  fencedAt: Date | null;
  completedAt: Date | null;
  settlementStatus: string;
  leaseUntil: Date | null;
  leaseExpired: boolean;
};

type ExistingEvidenceRow = {
  evidenceId: string;
  evidenceRef: string | null;
  executionId: string;
  generation: bigint;
  runtimeIdentity: string | null;
};

export type EnqueueCancelCommandInput = {
  hostId: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  generation: bigint;
  grantId: string;
  cancellationId: string;
  cancellationReason: string;
};

export type EnqueueCancelCommandResult = {
  commandId: string | null;
  created: boolean;
};

export type ReclaimExpiredLeasesOptions = {
  limit?: number;
  cancellationReason?: string;
};

export type ReclaimExpiredLeasesFailure = {
  buildAttemptId: string;
  code: string;
};

export type ReclaimExpiredLeasesResult = {
  scanned: number;
  fenced: number;
  cancelCommandsEnqueued: number;
  settledNoGrant: number;
  reservationsReleased: number;
  unresolved: number;
  failed: ReclaimExpiredLeasesFailure[];
};

const DEFAULT_BATCH_LIMIT = 50;
const MAX_BATCH_LIMIT = 500;
const LEASE_EXPIRED_NO_GRANT_FAILURE_CODE = 'BUILD_LEASE_EXPIRED_NO_GRANT';

function normalizeLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_BATCH_LIMIT;
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error('DISPATCHER_LIMIT_INVALID');
  }
  return Math.min(raw, MAX_BATCH_LIMIT);
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown };
    if (typeof record.code === 'string' && record.code.trim() !== '') return record.code;
    if (typeof record.message === 'string' && record.message.trim() !== '') return record.message;
  }
  return 'UNKNOWN_ERROR';
}

export async function listDispatchableBuildJobs(
  db: Pick<PrismaClient, '$queryRaw'>,
  options: { limit?: number; profile?: string } = {},
): Promise<DispatchableBuildJob[]> {
  const limit = normalizeLimit(options.limit);
  const profileFilter = options.profile?.trim();

  if (profileFilter) {
    return db.$queryRaw<DispatchableBuildJob[]>(Prisma.sql`
      SELECT id::text AS id,
             "executionId"::text AS "executionId",
             profile,
             "currentAttemptId"::text AS "currentAttemptId",
             "currentGeneration",
             "retryBudget",
             "deadlineAt",
             "createdAt"
      FROM build_jobs
      WHERE status = 'QUEUED'
        AND profile = ${profileFilter}
        AND ("nextEligibleAt" IS NULL OR "nextEligibleAt" <= NOW())
        AND "deadlineAt" > NOW()
      ORDER BY "createdAt" ASC
      LIMIT ${limit}
    `);
  }

  return db.$queryRaw<DispatchableBuildJob[]>(Prisma.sql`
    SELECT id::text AS id,
           "executionId"::text AS "executionId",
           profile,
           "currentAttemptId"::text AS "currentAttemptId",
           "currentGeneration",
           "retryBudget",
           "deadlineAt",
           "createdAt"
    FROM build_jobs
    WHERE status = 'QUEUED'
      AND ("nextEligibleAt" IS NULL OR "nextEligibleAt" <= NOW())
      AND "deadlineAt" > NOW()
    ORDER BY "createdAt" ASC
    LIMIT ${limit}
  `);
}

export async function enqueueCancelBuildCommand(
  db: Pick<PrismaClient, '$queryRaw'>,
  input: EnqueueCancelCommandInput,
): Promise<EnqueueCancelCommandResult> {
  const inserted = await db.$queryRaw<Array<{ commandId: string }>>(Prisma.sql`
    INSERT INTO host_agent_commands (
      "commandId",
      "hostId",
      "executionId",
      "buildJobId",
      "buildAttemptId",
      generation,
      "grantId",
      "commandType",
      "cancellationId",
      "cancellationReason",
      status,
      "deliveryCount",
      "stateVersion",
      "createdAt",
      "updatedAt"
    )
    VALUES (
      ${randomUUID()}::uuid,
      ${input.hostId},
      ${input.executionId}::uuid,
      ${input.buildJobId}::uuid,
      ${input.buildAttemptId}::uuid,
      ${input.generation},
      ${input.grantId}::uuid,
      'CANCEL_BUILD'::"HostAgentCommandType",
      ${input.cancellationId},
      ${input.cancellationReason}::"HostAgentCancellationReason",
      'AVAILABLE'::"HostAgentCommandStatus",
      0,
      0,
      clock_timestamp(),
      clock_timestamp()
    )
    ON CONFLICT ("hostId", "cancellationId") DO NOTHING
    RETURNING "commandId"::text AS "commandId"
  `);

  if (inserted.length > 0) {
    return { commandId: inserted[0]!.commandId, created: true };
  }
  return { commandId: null, created: false };
}

export async function reclaimExpiredBuildLeases(
  db: DbLike,
  options: ReclaimExpiredLeasesOptions = {},
): Promise<ReclaimExpiredLeasesResult> {
  const limit = normalizeLimit(options.limit);
  const cancellationReason = options.cancellationReason?.trim() || 'RECOVERY';

  const candidates = await db.$queryRaw<ExpiredBuildLeaseCandidate[]>(Prisma.sql`
    SELECT ba."buildJobId"::text AS "buildJobId",
           bj."executionId"::text AS "executionId",
           ba.id::text AS "buildAttemptId",
           ba.generation,
           g."hostId" AS "hostId",
           g.id::text AS "grantId",
           g.status::text AS "grantStatus",
           ba."leaseUntil"
    FROM build_attempts ba
    JOIN build_jobs bj ON bj.id = ba."buildJobId"
    LEFT JOIN LATERAL (
      SELECT id, "hostId", status
      FROM host_launch_grants
      WHERE "buildAttemptId" = ba.id
        AND generation = ba.generation
      ORDER BY "createdAt" DESC
      LIMIT 1
    ) g ON TRUE
    WHERE ba."leaseUntil" IS NOT NULL
      AND ba."leaseUntil" < NOW()
      AND (
        (ba."fencedAt" IS NULL AND ba."completedAt" IS NULL)
        OR (
          ba."fencedAt" IS NOT NULL
          AND ba."settlementStatus" = 'PENDING'::"RuntimeSettlementStatus"
          AND g.id IS NULL
          AND EXISTS (
            SELECT 1
            FROM execution_reservations er
            WHERE er."buildAttemptId" = ba.id
              AND er.generation = ba.generation
              AND er.status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
          )
        )
      )
    ORDER BY ba."leaseUntil" ASC
    LIMIT ${limit}
  `);

  let fenced = 0;
  let cancelCommandsEnqueued = 0;
  let settledNoGrant = 0;
  let reservationsReleased = 0;
  let unresolved = 0;
  const failed: ReclaimExpiredLeasesFailure[] = [];

  for (const candidate of candidates) {
    try {
      const outcome = await db.$transaction(async (tx) => {
        const empty = {
          fenced: false,
          enqueued: false,
          settledNoGrant: false,
          reservationsReleased: 0,
          unresolved: false,
        };

        // Preserve approved lock order: Parent -> BuildJob -> BuildAttempt.
        const lockedParents = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id::text AS id
          FROM interactive_executions
          WHERE id = ${candidate.executionId}::uuid
          FOR SHARE
        `);
        if (lockedParents.length === 0) return empty;

        const lockedJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id::text AS id
          FROM build_jobs
          WHERE id = ${candidate.buildJobId}::uuid
            AND "executionId" = ${candidate.executionId}::uuid
          FOR UPDATE
        `);
        if (lockedJobs.length === 0) return empty;

        const attemptRows = await tx.$queryRaw<LockedAttemptRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 "runtimeIdentity",
                 "launchGrantedAt",
                 "fencedAt",
                 "completedAt",
                 "settlementStatus"::text AS "settlementStatus",
                 "leaseUntil",
                 ("leaseUntil" IS NOT NULL AND "leaseUntil" <= clock_timestamp()) AS "leaseExpired"
          FROM build_attempts
          WHERE id = ${candidate.buildAttemptId}::uuid
            AND "buildJobId" = ${candidate.buildJobId}::uuid
            AND generation = ${candidate.generation}
          FOR UPDATE
        `);
        const attempt = attemptRows[0];
        if (!attempt) return empty;

        let didFence = false;
        if (attempt.fencedAt === null) {
          if (!attempt.leaseExpired || attempt.completedAt !== null) {
            return empty;
          }
          const fencedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE build_attempts
            SET "fencedAt" = clock_timestamp(),
                version = version + 1
            WHERE id = ${candidate.buildAttemptId}::uuid
              AND generation = ${candidate.generation}
              AND "leaseUntil" IS NOT NULL
              AND "leaseUntil" <= clock_timestamp()
              AND "fencedAt" IS NULL
              AND "completedAt" IS NULL
            RETURNING id::text AS id
          `);
          if (fencedRows.length === 0) return empty;
          didFence = true;
        } else if (attempt.settlementStatus !== 'PENDING') {
          return empty;
        }

        const transitionedGrants = await tx.$queryRaw<Array<{ id: string; hostId: string }>>(Prisma.sql`
          UPDATE host_launch_grants
          SET status = 'CANCEL_REQUESTED'::"HostLaunchGrantStatus",
              "cancelRequestedAt" = COALESCE("cancelRequestedAt", clock_timestamp()),
              "stateVersion" = "stateVersion" + 1,
              "updatedAt" = clock_timestamp()
          WHERE "buildAttemptId" = ${candidate.buildAttemptId}::uuid
            AND generation = ${candidate.generation}
            AND status IN ('ISSUED'::"HostLaunchGrantStatus", 'CONSUMED'::"HostLaunchGrantStatus")
          RETURNING id::text AS id, "hostId"
        `);

        if (transitionedGrants.length > 0) {
          const grant = transitionedGrants[0]!;
          const cancelResult = await enqueueCancelBuildCommand(tx, {
            hostId: grant.hostId,
            executionId: candidate.executionId,
            buildJobId: candidate.buildJobId,
            buildAttemptId: candidate.buildAttemptId,
            generation: candidate.generation,
            grantId: grant.id,
            cancellationId: `lease-expired:${candidate.buildAttemptId}:g${candidate.generation.toString()}`,
            cancellationReason,
          });
          return {
            fenced: didFence,
            enqueued: cancelResult.created,
            settledNoGrant: false,
            reservationsReleased: 0,
            unresolved: false,
          };
        }

        const existingGrants = await tx.$queryRaw<Array<{ id: string; status: string }>>(Prisma.sql`
          SELECT id::text AS id, status::text AS status
          FROM host_launch_grants
          WHERE "buildAttemptId" = ${candidate.buildAttemptId}::uuid
            AND generation = ${candidate.generation}
          LIMIT 1
        `);
        if (existingGrants.length > 0) {
          return {
            fenced: didFence,
            enqueued: false,
            settledNoGrant: false,
            reservationsReleased: 0,
            unresolved: false,
          };
        }

        if (attempt.settlementStatus !== 'PENDING') {
          return {
            fenced: didFence,
            enqueued: false,
            settledNoGrant: false,
            reservationsReleased: 0,
            unresolved: false,
          };
        }

        // Fail closed when a workspace authorization succeeded without a launch grant:
        // host-agent may hold a subvolume/qgroup and host_agent_commands requires grantId.
        const authorizedWorkspaces = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id::text AS id
          FROM host_workspace_authorizations
          WHERE "buildAttemptId" = ${candidate.buildAttemptId}::uuid
            AND generation = ${candidate.generation}
            AND decision = 'AUTHORIZED'::"HostWorkspaceAuthorizationDecision"
          LIMIT 1
        `);
        if (authorizedWorkspaces.length > 0) {
          const markedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE build_attempts
            SET "settlementStatus" = 'UNRESOLVED'::"RuntimeSettlementStatus",
                version = version + 1
            WHERE id = ${candidate.buildAttemptId}::uuid
              AND generation = ${candidate.generation}
              AND "settlementStatus" = 'PENDING'::"RuntimeSettlementStatus"
            RETURNING id::text AS id
          `);
          return {
            fenced: didFence,
            enqueued: false,
            settledNoGrant: false,
            reservationsReleased: 0,
            unresolved: markedRows.length > 0,
          };
        }

        // Serialized under Parent -> BuildJob -> BuildAttempt with fencedAt set:
        // no launch grant and no AUTHORIZED workspace exist or can be created for this generation.
        const existingEvidenceRows = await tx.$queryRaw<ExistingEvidenceRow[]>(Prisma.sql`
          SELECT "evidenceId",
                 "evidenceRef",
                 "executionId"::text AS "executionId",
                 generation,
                 "runtimeIdentity"
          FROM runtime_settlement_evidence
          WHERE "buildAttemptId" = ${candidate.buildAttemptId}::uuid
            AND generation = ${candidate.generation}
            AND settlement = 'SETTLED'::"RuntimeSettlementStatus"
          ORDER BY "observedAt" ASC
          LIMIT 1
          FOR SHARE
        `);

        let evidenceRef: string;
        const existingEvidence = existingEvidenceRows[0];
        if (existingEvidence) {
          if (
            existingEvidence.executionId !== candidate.executionId
            || existingEvidence.generation !== candidate.generation
            || existingEvidence.runtimeIdentity !== attempt.runtimeIdentity
          ) {
            throw new Error('SETTLEMENT_EVIDENCE_CONFLICT');
          }
          evidenceRef = existingEvidence.evidenceRef ?? existingEvidence.evidenceId;
        } else {
          const hasLaunch = attempt.launchGrantedAt !== null;
          const evidenceId = `lease-expired-no-grant:${candidate.buildAttemptId}:g${candidate.generation.toString()}`;
          evidenceRef = `reclaim:no-grant:${candidate.buildAttemptId}:g${candidate.generation.toString()}`;
          const evidenceDigest = createHash('sha256')
            .update(`${evidenceId}:${candidate.executionId}:${candidate.buildAttemptId}:${candidate.generation.toString()}:${attempt.runtimeIdentity ?? 'none'}`)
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
              ${candidate.executionId}::uuid,
              ${candidate.generation},
              ${attempt.runtimeIdentity},
              ${candidate.buildAttemptId}::uuid,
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
              outcome = COALESCE(outcome, 'SYSTEM_ERROR'),
              "completedAt" = COALESCE("completedAt", clock_timestamp()),
              version = version + 1
          WHERE id = ${candidate.buildAttemptId}::uuid
            AND generation = ${candidate.generation}
            AND "settlementStatus" <> 'SETTLED'::"RuntimeSettlementStatus"
          RETURNING id::text AS id
        `);

        const releasedRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          UPDATE execution_reservations
          SET status = 'RELEASED'::"ReservationStatus",
              "releasedAt" = COALESCE("releasedAt", clock_timestamp()),
              "evidenceRef" = COALESCE("evidenceRef", ${evidenceRef})
          WHERE "buildAttemptId" = ${candidate.buildAttemptId}::uuid
            AND generation = ${candidate.generation}
            AND status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
          RETURNING id::text AS id
        `);

        const closedJobs = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          UPDATE build_jobs
          SET status = 'FAILED'::"BuildJobStatus",
              "failureKind" = 'SYSTEM_ERROR'::"BuildFailureKind",
              "failureCode" = ${LEASE_EXPIRED_NO_GRANT_FAILURE_CODE},
              "completedAt" = COALESCE("completedAt", clock_timestamp()),
              version = version + 1
          WHERE id = ${candidate.buildJobId}::uuid
            AND "currentAttemptId" = ${candidate.buildAttemptId}::uuid
            AND "currentGeneration" = ${candidate.generation}
            AND status IN ('QUEUED'::"BuildJobStatus", 'RUNNING'::"BuildJobStatus")
            AND "retryBudget" = 0
          RETURNING id::text AS id
        `);

        if (closedJobs.length > 0) {
          await tx.$queryRaw(Prisma.sql`
            UPDATE execution_artifacts
            SET lifecycle = 'FAILED'::"ArtifactLifecycle",
                "quarantineCause" = ${LEASE_EXPIRED_NO_GRANT_FAILURE_CODE},
                "versionGuard" = "versionGuard" + 1
            WHERE "buildAttemptId" = ${candidate.buildAttemptId}::uuid
              AND lifecycle = 'BUILDING'::"ArtifactLifecycle"
            RETURNING id::text AS id
          `);
        }

        return {
          fenced: didFence,
          enqueued: false,
          settledNoGrant: settledRows.length > 0,
          reservationsReleased: releasedRows.length,
          unresolved: false,
        };
      });

      if (outcome.fenced) fenced += 1;
      if (outcome.enqueued) cancelCommandsEnqueued += 1;
      if (outcome.settledNoGrant) settledNoGrant += 1;
      reservationsReleased += outcome.reservationsReleased;
      if (outcome.reservationsReleased > 0) {
        recordBuildSlotsReclaimed(outcome.reservationsReleased);
        recordBuildSlotsReleased('reclaim', outcome.reservationsReleased);
      }
      if (outcome.unresolved) unresolved += 1;
    } catch (error) {
      recordBuildSlotCleanupFailure('reclaim');
      failed.push({
        buildAttemptId: candidate.buildAttemptId,
        code: extractErrorCode(error),
      });
    }
  }

  return {
    scanned: candidates.length,
    fenced,
    cancelCommandsEnqueued,
    settledNoGrant,
    reservationsReleased,
    unresolved,
    failed,
  };
}

/** Refresh BUILD-pool reservation slot gauges from durable database state. */
export async function refreshBuildSlotGauges(
  db: DbLike,
): Promise<{ reserved: number; claimed: number } | null> {
  try {
    const rows = await db.$queryRaw<Array<{ status: string; count: bigint | number }>>(Prisma.sql`
      SELECT status::text AS status, count(*)::bigint AS count
      FROM execution_reservations
      WHERE pool = 'BUILD'::"WorkerPool"
        AND status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
      GROUP BY status
    `);
    let reserved = 0;
    let claimed = 0;
    for (const row of rows) {
      const n = Number(row.count);
      if (row.status === 'RESERVED') reserved = n;
      if (row.status === 'CLAIMED') claimed = n;
    }
    setBuildSlotCounts({ reserved, claimed });
    return { reserved, claimed };
  } catch {
    recordBuildSlotCleanupFailure('refresh');
    return null;
  }
}
