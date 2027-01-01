import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { buildLanguages, findRegisteredBuildProfile } from './language-profile-registry.js';
import {
  BuildCommandPermanentError,
  MAX_BUILD_COMMAND_BYTES,
  type BuildCommandEnvelope,
  type BuildCommandSender,
} from './build-command-queue.service.js';

export type OutboxPublisherDbLike = Pick<PrismaClient, '$queryRaw' | '$executeRaw' | '$transaction'>;

export interface PublishBuildRequestsOptions {
  batchSize?: number;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  maxBackoffSeconds?: number;
  maxCommandBytes?: number;
  warnAfterAttempts?: number;
  signal?: AbortSignal;
  randomFn?: () => number;
  logger?: Pick<Console, 'warn'>;
}

export interface PublishBuildRequestsResult {
  scanned: number;
  claimed: number;
  published: number;
  cancelled: number;
  deferred: number;
  retried: number;
  aborted: number;
  fenceLost: number;
}

export interface OutboxCandidateRow {
  id: string;
  eventId: string;
  eventType: string;
  eventVersion: number;
  executionId: string;
  aggregateId: string;
  payload: unknown;
  attempts: number;
  dbNow: Date;
  parentStatus: string;
  parentGateClosedAt: Date | null;
  parentDeadlineAt: Date;
  parentLanguage: string;
  parentTargetProfile: string;
  parentSourceDigestHex: string;
  jobId: string | null;
  jobStatus: string | null;
  jobProfile: string | null;
  jobCurrentAttemptId: string | null;
  jobCurrentGeneration: bigint | null;
  jobNextEligibleAt: Date | null;
  jobDeadlineAt: Date | null;
  attemptId: string | null;
  attemptGeneration: bigint | null;
  attemptOutcome: string | null;
  attemptFencedAt: Date | null;
  attemptSettlementStatus: string | null;
  attemptHasClaim: boolean | null;
  artifactId: string | null;
  artifactExecutionId: string | null;
  artifactVersion: number | null;
  artifactObjectKey: string | null;
  artifactManifestKey: string | null;
  artifactLifecycle: string | null;
}

export type CandidateEvaluation =
  | { kind: 'publish'; envelope: BuildCommandEnvelope }
  | { kind: 'cancel'; reason: string }
  | { kind: 'defer'; availableAt: Date };

type ClaimedOutboxItem = {
  id: string;
  eventId: string;
  executionId: string;
  buildAttemptId: string;
  leaseToken: string;
  attempts: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const POSITIVE_INT_STR_RE = /^[1-9][0-9]*$/;
const NO_CTRL_RE = /^[^\r\n\0]+$/;
const MAX_BIGINT = 9_223_372_036_854_775_807n;

const DEFAULT_BATCH_SIZE = 10;
const MAX_BATCH_SIZE = 50;
const DEFAULT_LEASE_SECONDS = 30;
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BACKOFF_SECONDS = 60;
const DEFAULT_WARN_AFTER_ATTEMPTS = 5;

const buildRequestedPayloadSchema = z.object({
  schemaVersion: z.literal(1),
  eventId: z.string().min(1).max(200).regex(NO_CTRL_RE),
  eventType: z.literal('BuildRequested'),
  executionId: z.string().regex(UUID_RE),
  buildJobId: z.string().regex(UUID_RE),
  buildAttemptId: z.string().regex(UUID_RE),
  fencingGeneration: z.string().regex(POSITIVE_INT_STR_RE),
  sourceRef: z.string().min(1).max(256).regex(NO_CTRL_RE),
  sourceDigest: z.string().regex(SHA256_HEX_RE),
  language: z.enum(buildLanguages),
  targetPlatform: z.enum(['linux/amd64', 'linux/arm64']),
  toolchainProfile: z.string().min(1).max(128).regex(NO_CTRL_RE),
  limits: z.record(z.string(), z.unknown()),
  deadlineAt: z.string().min(1).max(64).regex(NO_CTRL_RE),
  artifactId: z.string().regex(UUID_RE),
  artifactVersion: z.number().int().positive().max(2_147_483_647),
  objectKey: z.string().min(1).max(512).regex(NO_CTRL_RE),
  manifestKey: z.string().min(1).max(512).regex(NO_CTRL_RE),
});

function normalizePositiveInt(value: number | undefined, fallback: number, max: number, code: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) throw new Error(code);
  return Math.min(value, max);
}

export function computeOutboxBackoffSeconds(
  attempts: number,
  maxBackoffSeconds: number,
  randomFn: () => number = Math.random,
): number {
  const safeAttempts = Math.max(1, Math.trunc(attempts));
  const safeMax = Math.max(1, maxBackoffSeconds);
  const base = Math.min(safeMax, 2 ** Math.min(safeAttempts - 1, 10));
  const sample = randomFn();
  const clamped = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
  const jitter = clamped * Math.min(1, base * 0.25);
  return Math.min(safeMax, base + jitter);
}

export function evaluateOutboxCandidate(
  row: OutboxCandidateRow,
  maxCommandBytes = MAX_BUILD_COMMAND_BYTES,
): CandidateEvaluation {
  if (row.eventType !== 'BuildRequested') {
    return { kind: 'cancel', reason: 'UNEXPECTED_EVENT_TYPE' };
  }
  if (row.eventVersion !== 1) {
    return { kind: 'cancel', reason: 'UNSUPPORTED_EVENT_VERSION' };
  }

  const parsed = buildRequestedPayloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    return { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' };
  }

  const payload = parsed.data;
  const profile = findRegisteredBuildProfile(payload.language, payload.targetPlatform);
  if (!profile || profile.imageProfile !== payload.toolchainProfile) {
    return { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' };
  }
  const executionId = payload.executionId.toLowerCase();
  const buildJobId = payload.buildJobId.toLowerCase();
  const buildAttemptId = payload.buildAttemptId.toLowerCase();
  const artifactId = payload.artifactId.toLowerCase();
  const generation = BigInt(payload.fencingGeneration);

  if (generation > MAX_BIGINT) {
    return { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' };
  }
  if (!Number.isFinite(Date.parse(payload.deadlineAt))) {
    return { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' };
  }
  if (
    payload.eventId !== row.eventId
    || executionId !== row.executionId.toLowerCase()
    || buildJobId !== row.aggregateId.toLowerCase()
    || payload.sourceRef !== `interactive-execution:${executionId}`
  ) {
    return { kind: 'cancel', reason: 'INVALID_OUTBOX_PAYLOAD' };
  }

  const nowMs = row.dbNow.getTime();
  if (row.parentGateClosedAt !== null) {
    return { kind: 'cancel', reason: 'PARENT_GATE_CLOSED' };
  }
  if (!['CREATED', 'BUILDING'].includes(row.parentStatus)) {
    return { kind: 'cancel', reason: 'PARENT_NOT_ELIGIBLE' };
  }
  if (row.parentDeadlineAt.getTime() <= nowMs) {
    return { kind: 'cancel', reason: 'PARENT_DEADLINE_EXPIRED' };
  }

  if (!row.jobId) {
    return { kind: 'cancel', reason: 'BUILD_JOB_MISSING' };
  }
  if (row.jobId.toLowerCase() !== buildJobId) {
    return { kind: 'cancel', reason: 'PAYLOAD_DB_MISMATCH' };
  }
  if (row.jobStatus !== 'QUEUED') {
    return { kind: 'cancel', reason: 'BUILD_JOB_NOT_QUEUED' };
  }
  if (!row.jobDeadlineAt || row.jobDeadlineAt.getTime() <= nowMs) {
    return { kind: 'cancel', reason: 'BUILD_DEADLINE_EXPIRED' };
  }

  if (!row.attemptId) {
    return { kind: 'cancel', reason: 'ATTEMPT_MISSING' };
  }
  if (
    row.attemptId.toLowerCase() !== buildAttemptId
    || !row.jobCurrentAttemptId
    || row.jobCurrentAttemptId.toLowerCase() !== buildAttemptId
  ) {
    return { kind: 'cancel', reason: 'ATTEMPT_SUPERSEDED' };
  }
  if (
    row.attemptGeneration === null
    || row.jobCurrentGeneration === null
    || row.attemptGeneration !== generation
    || row.jobCurrentGeneration !== generation
  ) {
    return { kind: 'cancel', reason: 'ATTEMPT_SUPERSEDED' };
  }
  if (row.attemptFencedAt !== null) {
    return { kind: 'cancel', reason: 'ATTEMPT_FENCED' };
  }
  if (row.attemptOutcome !== null) {
    return { kind: 'cancel', reason: 'ATTEMPT_ALREADY_COMPLETED' };
  }
  if (row.attemptHasClaim === true) {
    return { kind: 'cancel', reason: 'ATTEMPT_ALREADY_CLAIMED' };
  }
  if (row.attemptSettlementStatus !== 'PENDING') {
    return { kind: 'cancel', reason: 'ATTEMPT_SETTLEMENT_NOT_PENDING' };
  }

  if (!row.artifactId) {
    return { kind: 'cancel', reason: 'ARTIFACT_MISSING' };
  }
  if (
    !row.artifactExecutionId
    || row.artifactExecutionId.toLowerCase() !== row.executionId.toLowerCase()
    || row.artifactId.toLowerCase() !== artifactId
    || row.artifactVersion !== payload.artifactVersion
    || row.artifactObjectKey !== payload.objectKey
    || row.artifactManifestKey !== payload.manifestKey
  ) {
    return { kind: 'cancel', reason: 'PAYLOAD_DB_MISMATCH' };
  }
  if (row.artifactLifecycle !== 'BUILDING') {
    return { kind: 'cancel', reason: 'ARTIFACT_NOT_BUILDING' };
  }

  const normalizedDigest = payload.sourceDigest.toLowerCase();
  if (
    normalizedDigest !== row.parentSourceDigestHex.toLowerCase()
    || payload.language !== row.parentLanguage
    || payload.toolchainProfile !== row.parentTargetProfile
    || payload.toolchainProfile !== row.jobProfile
  ) {
    return { kind: 'cancel', reason: 'PAYLOAD_DB_MISMATCH' };
  }

  if (row.jobNextEligibleAt && row.jobNextEligibleAt.getTime() > nowMs) {
    return { kind: 'defer', availableAt: row.jobNextEligibleAt };
  }

  const envelope: BuildCommandEnvelope = {
    schemaVersion: 1,
    eventId: payload.eventId,
    eventType: 'BuildRequested',
    idempotencyKey: payload.eventId,
    executionId,
    buildJobId,
    buildAttemptId,
    fencingGeneration: payload.fencingGeneration,
    sourceRef: payload.sourceRef,
    sourceDigest: normalizedDigest,
    language: payload.language,
    targetPlatform: payload.targetPlatform,
    toolchainProfile: payload.toolchainProfile,
    limits: payload.limits,
    deadlineAt: payload.deadlineAt,
    artifactId,
    artifactVersion: payload.artifactVersion,
    objectKey: payload.objectKey,
    manifestKey: payload.manifestKey,
    artifactKey: payload.objectKey,
  };

  if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') > maxCommandBytes) {
    return { kind: 'cancel', reason: 'OUTBOX_PAYLOAD_TOO_LARGE' };
  }

  return { kind: 'publish', envelope };
}

function candidateSelectSql(whereClause: Prisma.Sql, suffixSql: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT
      eo.id::text AS id,
      eo."eventId",
      eo."eventType",
      eo."eventVersion",
      eo."executionId"::text AS "executionId",
      eo."aggregateId",
      eo.payload,
      eo.attempts,
      clock_timestamp() AS "dbNow",
      ie.status::text AS "parentStatus",
      ie."gateClosedAt" AS "parentGateClosedAt",
      ie."deadlineAt" AS "parentDeadlineAt",
      ie.language AS "parentLanguage",
      ie."targetProfile" AS "parentTargetProfile",
      encode(ie."sourceDigest", 'hex') AS "parentSourceDigestHex",
      bj.id::text AS "jobId",
      bj.status::text AS "jobStatus",
      bj.profile AS "jobProfile",
      bj."currentAttemptId"::text AS "jobCurrentAttemptId",
      bj."currentGeneration" AS "jobCurrentGeneration",
      bj."nextEligibleAt" AS "jobNextEligibleAt",
      bj."deadlineAt" AS "jobDeadlineAt",
      ba.id::text AS "attemptId",
      ba.generation AS "attemptGeneration",
      ba.outcome AS "attemptOutcome",
      ba."fencedAt" AS "attemptFencedAt",
      ba."settlementStatus"::text AS "attemptSettlementStatus",
      (ba."claimIdempotencyDigest" IS NOT NULL) AS "attemptHasClaim",
      ea.id::text AS "artifactId",
      ea."executionId"::text AS "artifactExecutionId",
      ea.version AS "artifactVersion",
      ea."objectKey" AS "artifactObjectKey",
      ea."manifestKey" AS "artifactManifestKey",
      ea.lifecycle::text AS "artifactLifecycle"
    FROM execution_outbox eo
    JOIN interactive_executions ie ON ie.id = eo."executionId"
    LEFT JOIN build_jobs bj ON bj."executionId" = ie.id
    LEFT JOIN build_attempts ba ON ba.id = bj."currentAttemptId"
    LEFT JOIN execution_artifacts ea ON ea."buildAttemptId" = ba.id
    WHERE ${whereClause}
    ${suffixSql}
  `;
}

function logWarn(logger: Pick<Console, 'warn'>, payload: Record<string, unknown>): void {
  logger.warn(JSON.stringify({ level: 'warn', ...payload }));
}

async function releaseLeaseAfterAbort(
  db: OutboxPublisherDbLike,
  item: ClaimedOutboxItem,
  lastError: string | null,
): Promise<number> {
  return db.$executeRaw(Prisma.sql`
    UPDATE execution_outbox
    SET "leaseToken" = NULL,
        "leaseUntil" = NULL,
        "lastError" = ${lastError},
        attempts = GREATEST(attempts - 1, 0)
    WHERE id = ${item.id}::uuid
      AND "leaseToken" = ${item.leaseToken}::uuid
      AND "deliveredAt" IS NULL
      AND "cancelledAt" IS NULL
      AND "leaseUntil" > clock_timestamp()
  `);
}

async function cancelFenced(
  db: OutboxPublisherDbLike,
  item: ClaimedOutboxItem,
  reason: string,
): Promise<number> {
  return db.$executeRaw(Prisma.sql`
    UPDATE execution_outbox
    SET "cancelledAt" = clock_timestamp(),
        "leaseToken" = NULL,
        "leaseUntil" = NULL,
        "lastError" = ${reason}
    WHERE id = ${item.id}::uuid
      AND "leaseToken" = ${item.leaseToken}::uuid
      AND "deliveredAt" IS NULL
      AND "cancelledAt" IS NULL
      AND "leaseUntil" > clock_timestamp()
  `);
}

export async function publishPendingBuildRequests(
  db: OutboxPublisherDbLike,
  sender: BuildCommandSender,
  options: PublishBuildRequestsOptions = {},
): Promise<PublishBuildRequestsResult> {
  const batchSize = normalizePositiveInt(options.batchSize, DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE, 'OUTBOX_BATCH_SIZE_INVALID');
  const leaseSeconds = normalizePositiveInt(options.leaseSeconds, DEFAULT_LEASE_SECONDS, 300, 'OUTBOX_LEASE_SECONDS_INVALID');
  const sendTimeoutMs = normalizePositiveInt(options.sendTimeoutMs, DEFAULT_SEND_TIMEOUT_MS, 30_000, 'OUTBOX_SEND_TIMEOUT_INVALID');
  const maxBackoffSeconds = normalizePositiveInt(options.maxBackoffSeconds, DEFAULT_MAX_BACKOFF_SECONDS, 300, 'OUTBOX_MAX_BACKOFF_INVALID');
  const maxCommandBytes = normalizePositiveInt(options.maxCommandBytes, MAX_BUILD_COMMAND_BYTES, MAX_BUILD_COMMAND_BYTES, 'OUTBOX_MAX_BYTES_INVALID');
  const warnAfterAttempts = normalizePositiveInt(options.warnAfterAttempts, DEFAULT_WARN_AFTER_ATTEMPTS, 1000, 'OUTBOX_WARN_THRESHOLD_INVALID');
  const signal = options.signal;
  const randomFn = options.randomFn ?? Math.random;
  const logger = options.logger ?? console;

  const result: PublishBuildRequestsResult = {
    scanned: 0,
    claimed: 0,
    published: 0,
    cancelled: 0,
    deferred: 0,
    retried: 0,
    aborted: 0,
    fenceLost: 0,
  };

  if (signal?.aborted) {
    return result;
  }

  // Phase 1: short claim TX using FOR UPDATE OF eo SKIP LOCKED (no network I/O, no locks on Parent/Job/Attempt).
  const claimed = await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<OutboxCandidateRow[]>(
      candidateSelectSql(
        Prisma.sql`
          eo."eventType" = 'BuildRequested'
          AND eo."deliveredAt" IS NULL
          AND eo."cancelledAt" IS NULL
          AND eo."availableAt" <= clock_timestamp()
          AND (eo."leaseUntil" IS NULL OR eo."leaseUntil" < clock_timestamp())
        `,
        Prisma.sql`
          ORDER BY eo."availableAt" ASC, eo."createdAt" ASC, eo.id ASC
          LIMIT ${batchSize}
          FOR UPDATE OF eo SKIP LOCKED
        `,
      ),
    );

    result.scanned = rows.length;
    const toPublish: ClaimedOutboxItem[] = [];

    for (const row of rows) {
      const evaluation = evaluateOutboxCandidate(row, maxCommandBytes);
      if (evaluation.kind === 'cancel') {
        const updated = await tx.$executeRaw(Prisma.sql`
          UPDATE execution_outbox
          SET "cancelledAt" = clock_timestamp(),
              "leaseToken" = NULL,
              "leaseUntil" = NULL,
              "lastError" = ${evaluation.reason}
          WHERE id = ${row.id}::uuid
            AND "deliveredAt" IS NULL
            AND "cancelledAt" IS NULL
        `);
        if (updated === 1) result.cancelled += 1;
        continue;
      }

      if (evaluation.kind === 'defer') {
        const updated = await tx.$executeRaw(Prisma.sql`
          UPDATE execution_outbox
          SET "availableAt" = ${evaluation.availableAt},
              "leaseToken" = NULL,
              "leaseUntil" = NULL
          WHERE id = ${row.id}::uuid
            AND "deliveredAt" IS NULL
            AND "cancelledAt" IS NULL
        `);
        if (updated === 1) result.deferred += 1;
        continue;
      }

      const leaseToken = randomUUID();
      const leased = await tx.$queryRaw<Array<{ attempts: number; leaseUntil: Date }>>(Prisma.sql`
        UPDATE execution_outbox
        SET "leaseToken" = ${leaseToken}::uuid,
            "leaseUntil" = clock_timestamp() + (${leaseSeconds}::double precision * interval '1 second'),
            attempts = attempts + 1
        WHERE id = ${row.id}::uuid
          AND "deliveredAt" IS NULL
          AND "cancelledAt" IS NULL
        RETURNING attempts, "leaseUntil"
      `);
      if (leased[0]) {
        toPublish.push({
          id: row.id,
          eventId: evaluation.envelope.eventId,
          executionId: evaluation.envelope.executionId,
          buildAttemptId: evaluation.envelope.buildAttemptId,
          leaseToken,
          attempts: leased[0].attempts,
        });
      }
    }

    return toPublish;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

  result.claimed = claimed.length;

  // Phases 2-4: recheck eligibility, send to Standard SQS outside TX, then finalize with leaseToken + clock_timestamp() fence.
  for (let i = 0; i < claimed.length; i += 1) {
    const item = claimed[i]!;

    if (signal?.aborted) {
      for (let j = i; j < claimed.length; j += 1) {
        const pendingItem = claimed[j]!;
        const updated = await releaseLeaseAfterAbort(db, pendingItem, null);
        if (updated === 1) result.aborted += 1;
        else result.fenceLost += 1;
      }
      break;
    }

    // Phase 2: lightweight lock-free recheck immediately before network send.
    const freshRows = await db.$queryRaw<OutboxCandidateRow[]>(
      candidateSelectSql(
        Prisma.sql`
          eo.id = ${item.id}::uuid
          AND eo."leaseToken" = ${item.leaseToken}::uuid
          AND eo."deliveredAt" IS NULL
          AND eo."cancelledAt" IS NULL
          AND eo."leaseUntil" > clock_timestamp()
        `,
        Prisma.sql`LIMIT 1`,
      ),
    );
    const fresh = freshRows[0];
    if (!fresh) {
      result.fenceLost += 1;
      logWarn(logger, {
        event: 'build_outbox_delivery_fence_lost',
        phase: 'pre_send_recheck',
        outboxId: item.id,
        eventId: item.eventId,
        executionId: item.executionId,
        buildAttemptId: item.buildAttemptId,
      });
      continue;
    }

    const freshEval = evaluateOutboxCandidate(fresh, maxCommandBytes);
    if (freshEval.kind === 'cancel') {
      const updated = await cancelFenced(db, item, freshEval.reason);
      if (updated === 1) result.cancelled += 1;
      else result.fenceLost += 1;
      continue;
    }
    if (freshEval.kind === 'defer') {
      const updated = await db.$executeRaw(Prisma.sql`
        UPDATE execution_outbox
        SET "availableAt" = ${freshEval.availableAt},
            "leaseToken" = NULL,
            "leaseUntil" = NULL,
            attempts = GREATEST(attempts - 1, 0)
        WHERE id = ${item.id}::uuid
          AND "leaseToken" = ${item.leaseToken}::uuid
          AND "deliveredAt" IS NULL
          AND "cancelledAt" IS NULL
          AND "leaseUntil" > clock_timestamp()
      `);
      if (updated === 1) result.deferred += 1;
      else result.fenceLost += 1;
      continue;
    }

    if (signal?.aborted) {
      for (let j = i; j < claimed.length; j += 1) {
        const pendingItem = claimed[j]!;
        const updated = await releaseLeaseAfterAbort(db, pendingItem, null);
        if (updated === 1) result.aborted += 1;
        else result.fenceLost += 1;
      }
      break;
    }

    // Phase 3: send to SQS Build Command queue (at-least-once).
    try {
      await sender.send(freshEval.envelope, {
        timeoutMs: sendTimeoutMs,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      // Phase 4 (error path): never pass the aborted shutdown signal into DB cleanup.
      if (error instanceof BuildCommandPermanentError) {
        const updated = await cancelFenced(db, item, error.code);
        if (updated === 1) result.cancelled += 1;
        else result.fenceLost += 1;
        continue;
      }

      if (signal?.aborted) {
        const updated = await releaseLeaseAfterAbort(db, item, 'PUBLISH_ABORTED');
        if (updated === 1) result.aborted += 1;
        else result.fenceLost += 1;
        for (let j = i + 1; j < claimed.length; j += 1) {
          const remaining = claimed[j]!;
          const rel = await releaseLeaseAfterAbort(db, remaining, null);
          if (rel === 1) result.aborted += 1;
          else result.fenceLost += 1;
        }
        break;
      }

      const backoffSeconds = computeOutboxBackoffSeconds(item.attempts, maxBackoffSeconds, randomFn);
      const updated = await db.$executeRaw(Prisma.sql`
        UPDATE execution_outbox
        SET "leaseToken" = NULL,
            "leaseUntil" = NULL,
            "lastError" = 'SQS_SEND_FAILED',
            "availableAt" = clock_timestamp() + (${backoffSeconds}::double precision * interval '1 second')
        WHERE id = ${item.id}::uuid
          AND "leaseToken" = ${item.leaseToken}::uuid
          AND "deliveredAt" IS NULL
          AND "cancelledAt" IS NULL
          AND "leaseUntil" > clock_timestamp()
      `);
      if (updated === 1) {
        result.retried += 1;
        if (item.attempts >= warnAfterAttempts) {
          logWarn(logger, {
            event: 'build_outbox_publish_retry_threshold',
            outboxId: item.id,
            eventId: item.eventId,
            executionId: item.executionId,
            buildAttemptId: item.buildAttemptId,
            attempts: item.attempts,
            backoffSeconds,
            errorCode: 'SQS_SEND_FAILED',
          });
        }
      } else {
        result.fenceLost += 1;
        logWarn(logger, {
          event: 'build_outbox_delivery_fence_lost',
          phase: 'mark_retry',
          outboxId: item.id,
          eventId: item.eventId,
          executionId: item.executionId,
          buildAttemptId: item.buildAttemptId,
        });
      }
      continue;
    }

    // Phase 4 (success path): mark deliveredAt only; keep acknowledgedAt NULL.
    const updated = await db.$executeRaw(Prisma.sql`
      UPDATE execution_outbox
      SET "deliveredAt" = clock_timestamp(),
          "leaseToken" = NULL,
          "leaseUntil" = NULL,
          "lastError" = NULL
      WHERE id = ${item.id}::uuid
        AND "leaseToken" = ${item.leaseToken}::uuid
        AND "deliveredAt" IS NULL
        AND "cancelledAt" IS NULL
        AND "leaseUntil" > clock_timestamp()
    `);
    if (updated === 1) {
      result.published += 1;
    } else {
      result.fenceLost += 1;
      logWarn(logger, {
        event: 'build_outbox_delivery_fence_lost',
        phase: 'mark_delivered',
        outboxId: item.id,
        eventId: item.eventId,
        executionId: item.executionId,
        buildAttemptId: item.buildAttemptId,
      });
    }
  }

  return result;
}
