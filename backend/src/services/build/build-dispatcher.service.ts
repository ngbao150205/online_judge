import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';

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
  failed: ReclaimExpiredLeasesFailure[];
};

const DEFAULT_BATCH_LIMIT = 50;
const MAX_BATCH_LIMIT = 500;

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
      AND ba."fencedAt" IS NULL
      AND ba."completedAt" IS NULL
    ORDER BY ba."leaseUntil" ASC
    LIMIT ${limit}
  `);

  let fenced = 0;
  let cancelCommandsEnqueued = 0;
  const failed: ReclaimExpiredLeasesFailure[] = [];

  for (const candidate of candidates) {
    try {
      const outcome = await db.$transaction(async (tx) => {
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

        if (fencedRows.length === 0) {
          return { fenced: false, enqueued: false };
        }

        let enqueued = false;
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
          enqueued = cancelResult.created;
        }

        return { fenced: true, enqueued };
      });

      if (outcome.fenced) fenced += 1;
      if (outcome.enqueued) cancelCommandsEnqueued += 1;
    } catch (error) {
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
    failed,
  };
}
