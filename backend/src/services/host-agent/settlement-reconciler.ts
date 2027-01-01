import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { HostAgentSettings } from './registration.service.js';
import { settleHostAgentCommand } from './command.service.js';
import { recordBuildSlotsReleased } from '../../monitoring/metrics.js';

export type ReportedCommandCandidate = {
  commandId: string;
  hostId: string;
  hasEvidenceDigest: boolean;
  hasEvidenceReference: boolean;
};

export type ReconcileSettlementsOptions = {
  limit?: number;
  resolveEvidenceId?: (candidate: ReportedCommandCandidate) => string | undefined;
};

export type ReconcileSettlementFailure = {
  commandId: string;
  hostId: string;
  code: string;
};

export type ReconcileSettlementsResult = {
  scanned: number;
  settled: number;
  replayed: number;
  failed: ReconcileSettlementFailure[];
};

type CommandRefRow = {
  commandId: string;
  hostId: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  generation: bigint;
  grantId: string;
  commandType: string;
  status: string;
  evidenceDigest: Uint8Array | null;
  evidenceReference: string | null;
  stateVersion: bigint;
};

type AttemptLockRow = {
  id: string;
  buildJobId: string;
  generation: bigint;
  runtimeIdentity: string | null;
  launchGrantedAt: Date | null;
  fencedAt: Date | null;
  terminationVerifiedAt: Date | null;
};

type CommandLockRow = CommandRefRow & {
  cancellationReason: string;
  resourceCleanupVerified: boolean | null;
};

type ExistingEvidenceRow = {
  evidenceId: string;
  executionId: string;
  generation: bigint;
  runtimeIdentity: string | null;
  evidenceDigest: Uint8Array;
  resourceCleanupVerified: boolean;
};

const DEFAULT_RECONCILE_LIMIT = 50;
const MAX_RECONCILE_LIMIT = 500;

function normalizeLimit(raw: number | undefined): number {
  if (raw === undefined) return DEFAULT_RECONCILE_LIMIT;
  if (!Number.isInteger(raw) || raw <= 0) {
    throw new Error('RECONCILE_LIMIT_INVALID');
  }
  return Math.min(raw, MAX_RECONCILE_LIMIT);
}

function makeCodedError(code: string): Error {
  const err = new Error(code) as Error & { code: string };
  err.code = code;
  return err;
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown };
    if (typeof record.code === 'string' && record.code.trim() !== '') {
      return record.code;
    }
    if (typeof record.message === 'string' && record.message.trim() !== '') {
      return record.message;
    }
  }
  return 'UNKNOWN_ERROR';
}

async function settleReportedCancelCommandAtomically(
  candidate: ReportedCommandCandidate,
  settings: HostAgentSettings,
): Promise<{ idempotentReplay: boolean }> {
  let releasedSlots = 0;
  const outcome = await settings.db.$transaction(async (tx) => {
    releasedSlots = 0;
    // Non-locking lookup of parent IDs first so locks follow global order:
    // BuildJob -> BuildAttempt -> HostLaunchGrant -> HostAgentCommand.
    const refRows = await tx.$queryRaw<Array<{
      executionId: string;
      buildJobId: string;
      buildAttemptId: string;
      grantId: string;
    }>>(Prisma.sql`
      SELECT "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId",
             "buildAttemptId"::text AS "buildAttemptId",
             "grantId"::text AS "grantId"
      FROM host_agent_commands
      WHERE "commandId" = ${candidate.commandId}::uuid
        AND "hostId" = ${candidate.hostId}
    `);
    const ref = refRows[0];
    if (!ref) throw makeCodedError('COMMAND_NOT_FOUND');

    const nowRows = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`
      SELECT clock_timestamp() AS now
    `);
    const now = nowRows[0]?.now ?? new Date();

    const jobRows = await tx.$queryRaw<Array<{
      id: string;
      executionId: string;
      status: string;
      currentAttemptId: string | null;
      currentGeneration: bigint;
      retryBudget: number;
    }>>(Prisma.sql`
      SELECT id::text AS id,
             "executionId"::text AS "executionId",
             status::text AS status,
             "currentAttemptId"::text AS "currentAttemptId",
             "currentGeneration",
             "retryBudget"
      FROM build_jobs
      WHERE id = ${ref.buildJobId}::uuid
      FOR UPDATE
    `);
    const job = jobRows[0];
    if (!job || job.executionId !== ref.executionId) {
      throw makeCodedError('BUILD_JOB_IDENTITY_MISMATCH');
    }

    const attemptRows = await tx.$queryRaw<AttemptLockRow[]>(Prisma.sql`
      SELECT id::text AS id,
             "buildJobId"::text AS "buildJobId",
             generation,
             "runtimeIdentity",
             "launchGrantedAt",
             "fencedAt",
             "terminationVerifiedAt"
      FROM build_attempts
      WHERE id = ${ref.buildAttemptId}::uuid
      FOR UPDATE
    `);
    const attempt = attemptRows[0];
    if (!attempt || attempt.buildJobId !== ref.buildJobId) {
      throw makeCodedError('BUILD_ATTEMPT_IDENTITY_MISMATCH');
    }

    const grantRows = await tx.$queryRaw<Array<{
      id: string;
      status: string;
      settlementEvidenceId: string | null;
    }>>(Prisma.sql`
      SELECT id::text AS id, status::text AS status, "settlementEvidenceId"
      FROM host_launch_grants
      WHERE id = ${ref.grantId}::uuid
      FOR UPDATE
    `);
    const grant = grantRows[0];
    if (!grant) throw makeCodedError('GRANT_NOT_FOUND');

    const cmdRows = await tx.$queryRaw<CommandLockRow[]>(Prisma.sql`
      SELECT "commandId"::text AS "commandId",
             "hostId",
             "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId",
             "buildAttemptId"::text AS "buildAttemptId",
             generation,
             "grantId"::text AS "grantId",
             "commandType"::text AS "commandType",
             "cancellationReason"::text AS "cancellationReason",
             status::text AS status,
             "evidenceDigest",
             "evidenceReference",
             "resourceCleanupVerified",
             "stateVersion"
      FROM host_agent_commands
      WHERE "commandId" = ${candidate.commandId}::uuid
        AND "hostId" = ${candidate.hostId}
      FOR UPDATE
    `);
    const cmd = cmdRows[0];
    if (!cmd) throw makeCodedError('COMMAND_NOT_FOUND');

    if (cmd.status === 'SETTLED') {
      return { idempotentReplay: true };
    }
    if (cmd.status !== 'SETTLEMENT_REPORTED') {
      throw makeCodedError('COMMAND_NOT_SETTLEMENT_REPORTED');
    }
    if (
      cmd.executionId !== ref.executionId ||
      cmd.buildJobId !== ref.buildJobId ||
      cmd.buildAttemptId !== ref.buildAttemptId ||
      cmd.grantId !== ref.grantId ||
      cmd.generation !== attempt.generation
    ) {
      throw makeCodedError('COMMAND_IDENTITY_MISMATCH');
    }
    if (cmd.commandType !== 'CANCEL_BUILD') {
      throw makeCodedError('UNSUPPORTED_COMMAND_TYPE');
    }
    if (grant.status !== 'CANCEL_REQUESTED' && grant.status !== 'SETTLED') {
      throw makeCodedError('GRANT_NOT_CANCEL_REQUESTED');
    }

    const evDigest = cmd.evidenceDigest ? Buffer.from(cmd.evidenceDigest) : null;
    const evRef = cmd.evidenceReference?.trim() || null;
    if (!evDigest || evDigest.length !== 32 || !evRef) {
      throw makeCodedError('SETTLEMENT_EVIDENCE_INCOMPLETE');
    }
    if (cmd.resourceCleanupVerified !== true) {
      throw makeCodedError('SETTLEMENT_CLEANUP_NOT_VERIFIED');
    }

    let evidenceId = grant.settlementEvidenceId;
    if (grant.status === 'CANCEL_REQUESTED' || !evidenceId) {
      const existingRows = await tx.$queryRaw<ExistingEvidenceRow[]>(Prisma.sql`
        SELECT "evidenceId",
               "executionId"::text AS "executionId",
               generation,
               "runtimeIdentity",
               "evidenceDigest",
               "resourceCleanupVerified"
        FROM runtime_settlement_evidence
        WHERE "buildAttemptId" = ${attempt.id}::uuid
          AND generation = ${attempt.generation}
          AND settlement = 'SETTLED'
        ORDER BY "observedAt" ASC
        LIMIT 1
        FOR SHARE
      `);
      const existing = existingRows[0];
      if (existing) {
        if (
          existing.executionId !== cmd.executionId ||
          existing.generation !== attempt.generation ||
          existing.runtimeIdentity !== attempt.runtimeIdentity
        ) {
          throw makeCodedError('SETTLEMENT_EVIDENCE_CONFLICT');
        }
        if (!existing.resourceCleanupVerified) {
          throw makeCodedError('SETTLEMENT_CLEANUP_NOT_VERIFIED');
        }
        evidenceId = existing.evidenceId;
      } else {
        const hasLaunch = attempt.launchGrantedAt !== null;
        if (!hasLaunch && evRef.startsWith('run:')) {
          throw makeCodedError('SETTLEMENT_ATTEMPT_NOT_CLAIMED');
        }
        if (hasLaunch && (!attempt.fencedAt || !attempt.terminationVerifiedAt)) {
          await tx.$executeRaw(Prisma.sql`
            UPDATE build_attempts
            SET "fencedAt" = COALESCE("fencedAt", ${now}),
                "terminationVerifiedAt" = COALESCE("terminationVerifiedAt", ${now}),
                version = version + 1
            WHERE id = ${attempt.id}::uuid
          `);
        }
        evidenceId = cmd.commandId;
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO runtime_settlement_evidence (
            id, "evidenceId", "executionId", generation, "runtimeIdentity",
            "buildAttemptId", "noLaunchVerified", "fencingVerified",
            "terminationVerified", "resourceCleanupVerified",
            "evidenceDigest", "evidenceRef", "observedAt", settlement
          ) VALUES (
            ${randomUUID()}::uuid,
            ${evidenceId},
            ${cmd.executionId}::uuid,
            ${attempt.generation},
            ${attempt.runtimeIdentity},
            ${attempt.id}::uuid,
            ${!hasLaunch},
            ${hasLaunch},
            ${hasLaunch},
            ${cmd.resourceCleanupVerified},
            ${evDigest},
            ${evRef},
            ${now},
            'SETTLED'::"RuntimeSettlementStatus"
          )
          ON CONFLICT ("evidenceId") DO NOTHING
        `);
      }
    }

    await tx.$executeRaw(Prisma.sql`
      UPDATE host_agent_commands
      SET status = 'SETTLED',
          "settledAt" = ${now},
          "stateVersion" = "stateVersion" + 1,
          "updatedAt" = ${now}
      WHERE "commandId" = ${cmd.commandId}::uuid
    `);

    if (grant.status === 'CANCEL_REQUESTED') {
      await tx.$executeRaw(Prisma.sql`
        UPDATE host_launch_grants
        SET status = 'SETTLED',
            "settledAt" = ${now},
            "settlementEvidenceId" = COALESCE("settlementEvidenceId", ${evidenceId}),
            "settlementEvidenceDigest" = COALESCE("settlementEvidenceDigest", ${evDigest}),
            "settlementEvidenceReference" = COALESCE("settlementEvidenceReference", ${evRef}),
            "stateVersion" = "stateVersion" + 1,
            "updatedAt" = ${now}
        WHERE id = ${grant.id}::uuid
      `);
    }

    const isCancellation =
      cmd.cancellationReason === 'USER_STOP' || cmd.cancellationReason === 'PARENT_DEADLINE';
    const attemptOutcome = isCancellation ? 'CANCELLED' : 'SYSTEM_ERROR';
    const failureCode = `BUILD_CANCELLED_${cmd.cancellationReason}`;

    await tx.$executeRaw(Prisma.sql`
      UPDATE build_attempts
      SET "fencedAt" = CASE WHEN "launchGrantedAt" IS NOT NULL THEN COALESCE("fencedAt", ${now}) ELSE "fencedAt" END,
          "terminationVerifiedAt" = COALESCE("terminationVerifiedAt", ${now}),
          "settlementStatus" = 'SETTLED'::"RuntimeSettlementStatus",
          outcome = COALESCE(outcome, ${attemptOutcome}),
          "completedAt" = COALESCE("completedAt", ${now}),
          version = version + 1
      WHERE id = ${attempt.id}::uuid
        AND "settlementStatus" <> 'SETTLED'::"RuntimeSettlementStatus"
    `);

    releasedSlots = await tx.$executeRaw(Prisma.sql`
      UPDATE execution_reservations
      SET status = 'RELEASED'::"ReservationStatus",
          "releasedAt" = COALESCE("releasedAt", ${now}),
          "evidenceRef" = COALESCE("evidenceRef", ${evRef})
      WHERE "buildAttemptId" = ${attempt.id}::uuid
        AND status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
    `);

    const closedJobs = isCancellation
      ? await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          UPDATE build_jobs
          SET status = 'CANCELLED'::"BuildJobStatus",
              "completedAt" = COALESCE("completedAt", ${now}),
              version = version + 1
          WHERE id = ${job.id}::uuid
            AND "currentAttemptId" = ${attempt.id}::uuid
            AND "currentGeneration" = ${attempt.generation}
            AND status IN ('PENDING'::"BuildJobStatus", 'QUEUED'::"BuildJobStatus", 'RETRY_WAIT'::"BuildJobStatus", 'RUNNING'::"BuildJobStatus")
          RETURNING id::text AS id
        `)
      : await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          UPDATE build_jobs
          SET status = 'FAILED'::"BuildJobStatus",
              "failureKind" = 'SYSTEM_ERROR'::"BuildFailureKind",
              "failureCode" = ${failureCode},
              "completedAt" = COALESCE("completedAt", ${now}),
              version = version + 1
          WHERE id = ${job.id}::uuid
            AND "currentAttemptId" = ${attempt.id}::uuid
            AND "currentGeneration" = ${attempt.generation}
            AND status IN ('QUEUED'::"BuildJobStatus", 'RUNNING'::"BuildJobStatus")
            AND "retryBudget" = 0
          RETURNING id::text AS id
        `);

    if (closedJobs.length > 0 || job.status === 'CANCELLED' || job.status === 'FAILED') {
      const quarantineCause = isCancellation ? cmd.cancellationReason : failureCode;
      await tx.$executeRaw(Prisma.sql`
        UPDATE execution_artifacts
        SET lifecycle = 'FAILED'::"ArtifactLifecycle",
            "quarantineCause" = ${quarantineCause},
            "versionGuard" = "versionGuard" + 1
        WHERE "buildAttemptId" = ${attempt.id}::uuid
          AND lifecycle = 'BUILDING'::"ArtifactLifecycle"
      `);
    }

    return { idempotentReplay: false };
  });
  if (releasedSlots > 0) recordBuildSlotsReleased('settle', releasedSlots);
  return outcome;
}

export async function reconcileReportedHostAgentSettlements(
  settings: HostAgentSettings,
  options: ReconcileSettlementsOptions = {},
): Promise<ReconcileSettlementsResult> {
  const limit = normalizeLimit(options.limit);

  const candidates = await settings.db.$queryRaw<ReportedCommandCandidate[]>(Prisma.sql`
    SELECT "commandId"::text AS "commandId",
           "hostId",
           ("evidenceDigest" IS NOT NULL) AS "hasEvidenceDigest",
           ("evidenceReference" IS NOT NULL AND btrim("evidenceReference") <> '') AS "hasEvidenceReference"
    FROM host_agent_commands
    WHERE status = 'SETTLEMENT_REPORTED'
    ORDER BY "settlementReportedAt" ASC NULLS LAST, "commandCursor" ASC
    LIMIT ${limit}
  `);

  let settled = 0;
  let replayed = 0;
  const failed: ReconcileSettlementFailure[] = [];

  for (const candidate of candidates) {
    try {
      const outcome = options.resolveEvidenceId
        ? await settleHostAgentCommand(
          {
            commandId: candidate.commandId,
            hostId: candidate.hostId,
            settlementEvidenceId: options.resolveEvidenceId(candidate),
          },
          settings,
        )
        : await settleReportedCancelCommandAtomically(candidate, settings);

      if (outcome.idempotentReplay) {
        replayed += 1;
      } else {
        settled += 1;
      }
    } catch (error) {
      failed.push({
        commandId: candidate.commandId,
        hostId: candidate.hostId,
        code: extractErrorCode(error),
      });
    }
  }

  return {
    scanned: candidates.length,
    settled,
    replayed,
    failed,
  };
}
