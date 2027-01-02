import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import {
  compareAndSetParent,
  enqueueExecutionOutbox,
  lockParentGate,
} from '../../persistence/execution-persistence.js';
import type { CheckerTaskCommandEnvelope } from './checker-command-queue.service.js';

export type CheckerOrchestratorDbLike = Pick<PrismaClient, '$queryRaw' | '$transaction'>;

export interface CheckerShardBucket {
  shardId: number;
  requiredCount: number;
}

export interface MaterializeCheckerExecutionsOptions {
  limit?: number;
  shardCount?: number;
  checkerProfile?: string;
}

export interface MaterializeCheckerExecutionsResult {
  scanned: number;
  materialized: number;
  advancedAlreadyMaterialized: number;
  markedNotStartedZeroSnapshots: number;
  waiting: number;
  failed: Array<{ executionId: string; code: string }>;
}

export interface ScheduleCheckerTasksOptions {
  limit?: number;
  dispatchTtlSeconds?: number;
  now?: () => Date;
}

export interface ScheduleCheckerTasksResult {
  scanned: number;
  scheduled: number;
  skipped: number;
  failed: Array<{ taskId: string; code: string }>;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const DEFAULT_SHARD_COUNT = 4;
const MAX_SHARD_COUNT = 64;
const DEFAULT_DISPATCH_TTL_SECONDS = 60;

function normalizePositiveInt(
  raw: number | undefined,
  fallback: number,
  max: number,
  errorCode: string,
): number {
  if (raw === undefined) return fallback;
  if (!Number.isInteger(raw) || raw <= 0 || raw > max) throw new Error(errorCode);
  return raw;
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    if (typeof rec.code === 'string' && rec.code.trim() !== '') return rec.code;
    if (typeof rec.message === 'string' && rec.message.trim() !== '') return rec.message;
  }
  return 'UNKNOWN_ERROR';
}

export function buildCheckerShardPlan(
  ordinals: number[],
  configuredShardCount: number,
): { shardCount: number; buckets: CheckerShardBucket[]; shardForOrdinal: Map<number, number> } {
  if (ordinals.length === 0) {
    throw new Error('CHECKER_SHARD_PLAN_EMPTY');
  }
  if (!Number.isInteger(configuredShardCount) || configuredShardCount <= 0 || configuredShardCount > MAX_SHARD_COUNT) {
    throw new Error('CHECKER_SHARD_COUNT_INVALID');
  }
  const shardCount = Math.min(configuredShardCount, ordinals.length);
  const counts = new Array<number>(shardCount).fill(0);
  const shardForOrdinal = new Map<number, number>();
  for (const ordinal of ordinals) {
    if (!Number.isInteger(ordinal) || ordinal < 0) {
      throw new Error('CHECKER_SNAPSHOT_ORDINAL_INVALID');
    }
    const shardId = ordinal % shardCount;
    counts[shardId] = (counts[shardId] ?? 0) + 1;
    shardForOrdinal.set(ordinal, shardId);
  }
  const buckets: CheckerShardBucket[] = [];
  for (let shardId = 0; shardId < shardCount; shardId += 1) {
    buckets.push({ shardId, requiredCount: counts[shardId] ?? 0 });
  }
  return { shardCount, buckets, shardForOrdinal };
}

function normalizePositiveLimitField(
  source: Record<string, unknown>,
  key: string,
  fallback: number,
): number {
  const value = source[key];
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.trunc(value);
  }
  return fallback;
}

export function extractCheckerResourceVector(rawLimits: unknown): Record<string, unknown> {
  const obj = rawLimits && typeof rawLimits === 'object' && !Array.isArray(rawLimits)
    ? (rawLimits as Record<string, unknown>)
    : {};
  return {
    timeLimitMs: normalizePositiveLimitField(obj, 'timeLimitMs', 2000),
    memoryLimitMiB: normalizePositiveLimitField(obj, 'memoryLimitMiB', 256),
    outputLimitBytes: normalizePositiveLimitField(obj, 'outputLimitBytes', 1_048_576),
    cpuQuotaMilli: 1000,
    pidsLimit: 64,
  };
}

type MaterializeCandidateRow = { id: string };

type ExecutionMetaRow = {
  userId: string;
  targetProfile: string;
  policyVersion: string;
  checkerRequired: boolean;
  checkerDisposition: string | null;
  snapshotRevision: number;
  snapshotCount: number;
  snapshotSealedAt: Date | null;
  limits: unknown;
};

type BuildJobRow = {
  id: string;
  status: string;
  selectedArtifactId: string | null;
};

type ArtifactRow = {
  id: string;
  executionId: string;
  version: number;
  objectKey: string;
  manifestKey: string;
  language: string;
  platform: string;
  abiProfile: string;
  toolchainDigest: string;
  runtimeDigest: string;
  lifecycle: string;
};

type SnapshotRow = {
  id: string;
  ordinal: number;
  digest: Buffer | Uint8Array;
};

type ExistingCheckerExecutionRow = {
  id: string;
  artifactId: string;
  status: string;
  requiredCount: number;
  profile: string;
};

/**
 * D3-06: Materialize CheckerExecution + CheckerCounterShards + CheckerTasks
 * when Parent is DISPATCHING with BuildJob SUCCEEDED and Artifact READY,
 * then advance Parent DISPATCHING -> RUNNING atomically.
 */
export async function materializeCheckerExecutions(
  db: CheckerOrchestratorDbLike,
  options: MaterializeCheckerExecutionsOptions = {},
): Promise<MaterializeCheckerExecutionsResult> {
  const limit = normalizePositiveInt(options.limit, DEFAULT_LIMIT, MAX_LIMIT, 'CHECKER_MATERIALIZE_LIMIT_INVALID');
  const configuredShardCount = normalizePositiveInt(
    options.shardCount,
    DEFAULT_SHARD_COUNT,
    MAX_SHARD_COUNT,
    'CHECKER_SHARD_COUNT_INVALID',
  );
  const overrideProfile = options.checkerProfile?.trim() || undefined;

  const candidates = await db.$queryRaw<MaterializeCandidateRow[]>(Prisma.sql`
    SELECT ie.id::text AS id
    FROM interactive_executions ie
    JOIN build_jobs bj ON bj."executionId" = ie.id
    WHERE ie.status = 'DISPATCHING'::"ParentStatus"
      AND ie."gateClosedAt" IS NULL
      AND ie."deadlineAt" > NOW()
      AND ie."checkerRequired" = TRUE
      AND ie."checkerDisposition" IS NULL
      AND bj.status = 'SUCCEEDED'::"BuildJobStatus"
      AND bj."selectedArtifactId" IS NOT NULL
    ORDER BY ie."deadlineAt" ASC, ie."createdAt" ASC, ie.id ASC
    LIMIT ${limit}
  `);

  const result: MaterializeCheckerExecutionsResult = {
    scanned: candidates.length,
    materialized: 0,
    advancedAlreadyMaterialized: 0,
    markedNotStartedZeroSnapshots: 0,
    waiting: 0,
    failed: [],
  };

  for (const candidate of candidates) {
    try {
      const outcome = await db.$transaction(async (tx) => {
        // Lock order: Parent -> BuildJob -> CheckerExecution.
        const parent = await lockParentGate(tx, candidate.id, 'UPDATE');
        if (parent.status !== 'DISPATCHING' || parent.gateClosedAt !== null || parent.deadlineElapsed) {
          return 'WAITING' as const;
        }

        const metaRows = await tx.$queryRaw<ExecutionMetaRow[]>(Prisma.sql`
          SELECT "userId"::text AS "userId",
                 "targetProfile",
                 "policyVersion",
                 "checkerRequired",
                 "checkerDisposition",
                 "snapshotRevision",
                 "snapshotCount",
                 "snapshotSealedAt",
                 limits
          FROM interactive_executions
          WHERE id = ${candidate.id}::uuid
        `);
        const meta = metaRows[0];
        if (!meta || !meta.checkerRequired || meta.checkerDisposition !== null) {
          return 'WAITING' as const;
        }

        const jobRows = await tx.$queryRaw<BuildJobRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 status::text AS status,
                 "selectedArtifactId"::text AS "selectedArtifactId"
          FROM build_jobs
          WHERE "executionId" = ${candidate.id}::uuid
          FOR UPDATE
        `);
        const job = jobRows[0];
        if (!job || job.status !== 'SUCCEEDED' || !job.selectedArtifactId) {
          return 'WAITING' as const;
        }

        const artifactRows = await tx.$queryRaw<ArtifactRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 "executionId"::text AS "executionId",
                 version,
                 "objectKey",
                 "manifestKey",
                 language,
                 platform,
                 "abiProfile",
                 "toolchainDigest",
                 "runtimeDigest",
                 lifecycle::text AS lifecycle
          FROM execution_artifacts
          WHERE id = ${job.selectedArtifactId}::uuid
        `);
        const artifact = artifactRows[0];
        if (!artifact || artifact.executionId !== candidate.id || artifact.lifecycle !== 'READY') {
          return 'WAITING' as const;
        }

        // Zero-snapshot execution (e.g. PROBLEM_TRIAL without testcases):
        // never create an empty CheckerExecution (violates execution_logical_work_closed).
        if (meta.snapshotCount === 0) {
          const existingCount = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT count(*)::bigint AS count
            FROM checker_executions
            WHERE "executionId" = ${candidate.id}::uuid
          `);
          if ((existingCount[0]?.count ?? 0n) > 0n) {
            throw new Error('CHECKER_EXECUTION_EXISTS_FOR_ZERO_SNAPSHOT');
          }
          const updated = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            UPDATE interactive_executions
            SET "checkerDisposition" = 'NOT_STARTED',
                version = version + 1
            WHERE id = ${candidate.id}::uuid
              AND version = ${parent.version}
              AND "checkerDisposition" IS NULL
            RETURNING id::text AS id
          `);
          return updated.length === 1 ? ('NOT_STARTED_ZERO' as const) : ('WAITING' as const);
        }

        if (meta.snapshotSealedAt === null) {
          return 'WAITING' as const;
        }

        const snapshots = await tx.$queryRaw<SnapshotRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 ordinal,
                 digest
          FROM execution_testcase_snapshots
          WHERE "executionId" = ${candidate.id}::uuid
          ORDER BY ordinal ASC
        `);
        if (snapshots.length !== meta.snapshotCount) {
          throw new Error('CHECKER_SNAPSHOT_COUNT_MISMATCH');
        }

        const existingRows = await tx.$queryRaw<ExistingCheckerExecutionRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 "artifactId"::text AS "artifactId",
                 status::text AS status,
                 "requiredCount",
                 profile
          FROM checker_executions
          WHERE "executionId" = ${candidate.id}::uuid
          FOR UPDATE
        `);
        const existing = existingRows[0];

        if (existing) {
          if (existing.artifactId !== artifact.id || existing.requiredCount !== meta.snapshotCount) {
            throw new Error('CHECKER_EXECUTION_IDENTITY_MISMATCH');
          }
          const taskCountRows = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
            SELECT count(*)::bigint AS count
            FROM checker_tasks
            WHERE "checkerExecutionId" = ${existing.id}::uuid
          `);
          if (Number(taskCountRows[0]?.count ?? 0n) !== meta.snapshotCount) {
            throw new Error('CHECKER_TASK_COUNT_MISMATCH');
          }
          const advanced = await compareAndSetParent(tx, {
            executionId: candidate.id,
            expectedVersion: parent.version,
            expectedStatus: 'DISPATCHING',
            nextStatus: 'RUNNING',
          });
          return advanced ? ('ADVANCED_EXISTING' as const) : ('WAITING' as const);
        }

        const profile = overrideProfile ?? meta.targetProfile;
        const plan = buildCheckerShardPlan(
          snapshots.map(s => s.ordinal),
          configuredShardCount,
        );

        const createdExec = await tx.checkerExecution.create({
          data: {
            execution: { connect: { id: candidate.id } },
            artifact: { connect: { id: artifact.id } },
            status: 'PENDING',
            snapshotRevision: meta.snapshotRevision,
            profile,
            policyVersion: meta.policyVersion,
            requiredCount: snapshots.length,
            shardCount: plan.shardCount,
          },
          select: { id: true },
        });

        await tx.checkerCounterShard.createMany({
          data: plan.buckets.map(bucket => ({
            checkerExecutionId: createdExec.id,
            shardId: bucket.shardId,
            requiredCount: bucket.requiredCount,
          })),
        });

        const eligibleAt = (
          await tx.$queryRaw<Array<{ now: Date }>>(
            Prisma.sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`,
          )
        )[0]!.now;
        await tx.checkerTask.createMany({
          data: snapshots.map(snapshot => ({
            checkerExecutionId: createdExec.id,
            snapshotId: snapshot.id,
            profile,
            ordinal: snapshot.ordinal,
            shardId: plan.shardForOrdinal.get(snapshot.ordinal)!,
            status: 'PENDING',
            nextEligibleAt: eligibleAt,
            retryBudget: 0,
            retryPolicy: { maxAttempts: 1 },
            workShare: 1n,
          })),
        });

        const advanced = await compareAndSetParent(tx, {
          executionId: candidate.id,
          expectedVersion: parent.version,
          expectedStatus: 'DISPATCHING',
          nextStatus: 'RUNNING',
        });
        if (!advanced) {
          throw new Error('PARENT_DISPATCHING_TO_RUNNING_CAS_FAILED');
        }
        return 'MATERIALIZED' as const;
      });

      if (outcome === 'MATERIALIZED') result.materialized += 1;
      else if (outcome === 'ADVANCED_EXISTING') result.advancedAlreadyMaterialized += 1;
      else if (outcome === 'NOT_STARTED_ZERO') result.markedNotStartedZeroSnapshots += 1;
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

type ScheduleCandidateRow = {
  taskId: string;
  checkerExecutionId: string;
  executionId: string;
};

type LockedTaskRow = {
  id: string;
  checkerExecutionId: string;
  snapshotId: string;
  profile: string;
  ordinal: number;
  shardId: number;
  status: string;
  currentAttemptId: string | null;
  currentGeneration: bigint;
};

/**
 * D3-07: Allocate CheckerTaskAttempt(PENDING) + ExecutionReservation(RESERVED)
 * and enqueue CheckerTaskRequested into ExecutionOutbox without leaking testcase bodies.
 */
export async function schedulePendingCheckerTasks(
  db: CheckerOrchestratorDbLike,
  options: ScheduleCheckerTasksOptions = {},
): Promise<ScheduleCheckerTasksResult> {
  const limit = normalizePositiveInt(options.limit, DEFAULT_LIMIT, MAX_LIMIT, 'CHECKER_SCHEDULE_LIMIT_INVALID');
  const dispatchTtlSeconds = normalizePositiveInt(
    options.dispatchTtlSeconds,
    DEFAULT_DISPATCH_TTL_SECONDS,
    600,
    'CHECKER_DISPATCH_TTL_INVALID',
  );

  const candidates = await db.$queryRaw<ScheduleCandidateRow[]>(Prisma.sql`
    SELECT t.id::text AS "taskId",
           t."checkerExecutionId"::text AS "checkerExecutionId",
           ce."executionId"::text AS "executionId"
    FROM checker_tasks t
    JOIN checker_executions ce ON ce.id = t."checkerExecutionId"
    JOIN interactive_executions ie ON ie.id = ce."executionId"
    WHERE t.status = 'PENDING'::"CheckerTaskStatus"
      AND t."currentAttemptId" IS NULL
      AND ie.status = 'RUNNING'::"ParentStatus"
      AND ie."gateClosedAt" IS NULL
      AND ie."deadlineAt" > NOW()
    ORDER BY ie."deadlineAt" ASC, t."createdAt" ASC, t.ordinal ASC, t.id ASC
    LIMIT ${limit}
  `);

  const result: ScheduleCheckerTasksResult = {
    scanned: candidates.length,
    scheduled: 0,
    skipped: 0,
    failed: [],
  };

  for (const candidate of candidates) {
    try {
      const outcome = await db.$transaction(async (tx) => {
        // Lock order: Parent -> CheckerExecution -> CheckerTask.
        const parent = await lockParentGate(tx, candidate.executionId, 'UPDATE');
        if (parent.status !== 'RUNNING' || parent.gateClosedAt !== null || parent.deadlineElapsed) {
          return 'SKIPPED' as const;
        }

        const metaRows = await tx.$queryRaw<Array<{
          userId: string;
          policyVersion: string;
          limits: unknown;
          deadlineAt: Date;
        }>>(Prisma.sql`
          SELECT "userId"::text AS "userId",
                 "policyVersion",
                 limits,
                 "deadlineAt"
          FROM interactive_executions
          WHERE id = ${candidate.executionId}::uuid
        `);
        const meta = metaRows[0];
        if (!meta) return 'SKIPPED' as const;

        const execRows = await tx.$queryRaw<ExistingCheckerExecutionRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 "artifactId"::text AS "artifactId",
                 status::text AS status,
                 "requiredCount",
                 profile
          FROM checker_executions
          WHERE id = ${candidate.checkerExecutionId}::uuid
            AND "executionId" = ${candidate.executionId}::uuid
          FOR UPDATE
        `);
        const checkerExec = execRows[0];
        if (!checkerExec || !['PENDING', 'QUEUED', 'RUNNING'].includes(checkerExec.status)) {
          return 'SKIPPED' as const;
        }

        const taskRows = await tx.$queryRaw<LockedTaskRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 "checkerExecutionId"::text AS "checkerExecutionId",
                 "snapshotId"::text AS "snapshotId",
                 profile,
                 ordinal,
                 "shardId",
                 status::text AS status,
                 "currentAttemptId"::text AS "currentAttemptId",
                 "currentGeneration"
          FROM checker_tasks
          WHERE id = ${candidate.taskId}::uuid
            AND "checkerExecutionId" = ${checkerExec.id}::uuid
          FOR UPDATE
        `);
        const task = taskRows[0];
        if (!task || task.status !== 'PENDING' || task.currentAttemptId !== null) {
          return 'SKIPPED' as const;
        }

        const unsettledRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id::text AS id
          FROM checker_task_attempts
          WHERE "taskId" = ${task.id}::uuid
            AND "settlementStatus" <> 'SETTLED'::"RuntimeSettlementStatus"
          LIMIT 1
        `);
        if (unsettledRows.length > 0) {
          return 'SKIPPED' as const;
        }

        const artifactRows = await tx.$queryRaw<ArtifactRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 "executionId"::text AS "executionId",
                 version,
                 "objectKey",
                 "manifestKey",
                 language,
                 platform,
                 "abiProfile",
                 "toolchainDigest",
                 "runtimeDigest",
                 lifecycle::text AS lifecycle
          FROM execution_artifacts
          WHERE id = ${checkerExec.artifactId}::uuid
        `);
        const artifact = artifactRows[0];
        if (!artifact || artifact.executionId !== candidate.executionId || artifact.lifecycle !== 'READY') {
          return 'SKIPPED' as const;
        }

        const snapshotRows = await tx.$queryRaw<SnapshotRow[]>(Prisma.sql`
          SELECT id::text AS id,
                 ordinal,
                 digest
          FROM execution_testcase_snapshots
          WHERE id = ${task.snapshotId}::uuid
            AND "executionId" = ${candidate.executionId}::uuid
        `);
        const snapshot = snapshotRows[0];
        if (!snapshot) {
          throw new Error('CHECKER_TASK_SNAPSHOT_MISSING');
        }

        const now = options.now
          ? options.now()
          : (await tx.$queryRaw<Array<{ now: Date }>>(
              Prisma.sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`,
            ))[0]!.now;
        if (meta.deadlineAt.getTime() <= now.getTime()) {
          return 'SKIPPED' as const;
        }
        const dispatchExpiresAt = new Date(
          Math.min(now.getTime() + dispatchTtlSeconds * 1000, meta.deadlineAt.getTime()),
        );
        const nextGeneration = task.currentGeneration + 1n;
        const resourceVector = extractCheckerResourceVector(meta.limits);

        const attempt = await tx.checkerTaskAttempt.create({
          data: {
            task: { connect: { id: task.id } },
            generation: nextGeneration,
            settlementStatus: 'PENDING',
          },
          select: { id: true },
        });

        const reservation = await tx.executionReservation.create({
          data: {
            execution: { connect: { id: candidate.executionId } },
            user: { connect: { id: meta.userId } },
            checkerTaskAttempt: { connect: { id: attempt.id } },
            pool: 'CHECKER',
            profile: task.profile,
            generation: nextGeneration,
            resourceVector: resourceVector as Prisma.InputJsonValue,
            status: 'RESERVED',
            dispatchExpiresAt,
            drrCost: 1n,
          },
          select: { id: true },
        });

        await tx.checkerTaskAttempt.update({
          where: { id: attempt.id },
          data: { currentReservationId: reservation.id },
        });

        await tx.checkerTask.update({
          where: { id: task.id },
          data: {
            status: 'QUEUED',
            currentAttemptId: attempt.id,
            currentGeneration: nextGeneration,
            nextEligibleAt: now,
            version: { increment: 1 },
          },
        });

        if (checkerExec.status === 'PENDING') {
          await tx.checkerExecution.update({
            where: { id: checkerExec.id },
            data: { status: 'QUEUED' },
          });
        }

        const eventId = `checker-task-requested:${task.id}:g${nextGeneration.toString()}`;
        const envelope: CheckerTaskCommandEnvelope = {
          schemaVersion: 1,
          eventId,
          eventType: 'CheckerTaskRequested',
          idempotencyKey: `checker:${task.id}:g${nextGeneration.toString()}`,
          executionId: candidate.executionId,
          checkerExecutionId: checkerExec.id,
          checkerTaskId: task.id,
          checkerTaskAttemptId: attempt.id,
          reservationId: reservation.id,
          fencingGeneration: nextGeneration.toString(),
          snapshotId: snapshot.id,
          ordinal: task.ordinal,
          shardId: task.shardId,
          profile: task.profile,
          artifactId: artifact.id,
          artifactVersion: artifact.version,
          objectKey: artifact.objectKey,
          manifestKey: artifact.manifestKey,
          language: artifact.language,
          platform: artifact.platform,
          abiProfile: artifact.abiProfile,
          toolchainDigest: artifact.toolchainDigest,
          runtimeDigest: artifact.runtimeDigest,
          testcaseDigest: Buffer.from(snapshot.digest).toString('hex'),
          limits: resourceVector,
          policyVersion: meta.policyVersion,
          deadlineAt: meta.deadlineAt.toISOString(),
        };

        await enqueueExecutionOutbox(tx, {
          eventId,
          eventType: 'CheckerTaskRequested',
          eventVersion: 1,
          executionId: candidate.executionId,
          aggregateId: attempt.id,
          payload: envelope as unknown as Prisma.InputJsonValue,
          availableAt: now,
        });

        return 'SCHEDULED' as const;
      });

      if (outcome === 'SCHEDULED') result.scheduled += 1;
      else result.skipped += 1;
    } catch (error) {
      result.failed.push({
        taskId: candidate.taskId,
        code: extractErrorCode(error),
      });
    }
  }

  return result;
}
