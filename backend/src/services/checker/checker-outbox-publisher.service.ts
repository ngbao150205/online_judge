import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  CheckerCommandPermanentError,
  MAX_CHECKER_COMMAND_BYTES,
  serializeCheckerCommandEnvelope,
  type CheckerCommandSender,
  type CheckerTaskCommandEnvelope,
} from './checker-command-queue.service.js';

export type CheckerOutboxDbLike = Pick<PrismaClient, '$queryRaw' | '$executeRaw' | '$transaction'>;

export interface PublishCheckerRequestsOptions {
  batchSize?: number;
  leaseSeconds?: number;
  sendTimeoutMs?: number;
  maxBackoffSeconds?: number;
  maxCommandBytes?: number;
  signal?: AbortSignal;
  randomFn?: () => number;
}

export interface PublishCheckerRequestsResult {
  scanned: number;
  claimed: number;
  published: number;
  cancelled: number;
  retried: number;
  aborted: number;
  fenceLost: number;
}

export interface CheckerOutboxCandidateRow {
  id: string;
  eventId: string;
  eventType: string;
  eventVersion: number;
  executionId: string;
  aggregateId: string;
  payload: unknown;
  attempts: number;
  parentStatus: string | null;
  parentGateClosedAt: Date | null;
  parentDeadlineAt: Date | null;
  checkerTaskStatus: string | null;
  checkerTaskAttemptId: string | null;
  checkerTaskCurrentGeneration: bigint | null;
  attemptGeneration: bigint | null;
  reservationStatus: string | null;
  reservationExpiresAt: Date | null;
  now: Date;
}

const uuidSchema = z.string().uuid();
const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const hexDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
const generationSchema = z.string().regex(/^[1-9][0-9]*$/);

const checkerEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  eventId: z.string().min(1).max(256),
  eventType: z.literal('CheckerTaskRequested'),
  idempotencyKey: z.string().min(1).max(256),
  executionId: uuidSchema,
  checkerExecutionId: uuidSchema,
  checkerTaskId: uuidSchema,
  checkerTaskAttemptId: uuidSchema,
  reservationId: uuidSchema,
  fencingGeneration: generationSchema,
  snapshotId: uuidSchema,
  ordinal: z.number().int().min(0),
  shardId: z.number().int().min(0),
  profile: z.string().min(1).max(128),
  artifactId: uuidSchema,
  artifactVersion: z.number().int().min(1),
  objectKey: z.string().min(1).max(512),
  manifestKey: z.string().min(1).max(512),
  language: z.string().min(1).max(64),
  platform: z.enum(['linux/amd64', 'linux/arm64']),
  abiProfile: z.string().min(1).max(128),
  toolchainDigest: digestSchema,
  runtimeDigest: digestSchema,
  testcaseDigest: hexDigestSchema,
  limits: z.record(z.string(), z.unknown()),
  policyVersion: z.string().min(1).max(64),
  deadlineAt: z.string().datetime({ offset: true }),
}).strict();

export type CheckerOutboxEvaluation =
  | { kind: 'publish'; envelope: CheckerTaskCommandEnvelope }
  | { kind: 'cancel'; reason: string };

function normalizePositiveInt(raw: number | undefined, fallback: number, max: number, code: string): number {
  if (raw === undefined) return fallback;
  if (!Number.isInteger(raw) || raw <= 0 || raw > max) throw new Error(code);
  return raw;
}

export function computeCheckerOutboxBackoffSeconds(
  attempts: number,
  maxBackoffSeconds = 60,
  randomFn: () => number = Math.random,
): number {
  const safeAttempts = Math.max(1, attempts);
  const exp = Math.min(maxBackoffSeconds, Math.pow(2, Math.min(safeAttempts, 10)));
  const jitterFactor = 0.75 + randomFn() * 0.25;
  return Math.max(1, Math.min(maxBackoffSeconds, Math.ceil(exp * jitterFactor)));
}

export function evaluateCheckerOutboxCandidate(
  row: CheckerOutboxCandidateRow,
  maxCommandBytes = MAX_CHECKER_COMMAND_BYTES,
): CheckerOutboxEvaluation {
  if (row.eventType !== 'CheckerTaskRequested' || row.eventVersion !== 1) {
    return { kind: 'cancel', reason: 'UNSUPPORTED_CHECKER_EVENT' };
  }
  const parsed = checkerEnvelopeSchema.safeParse(row.payload);
  if (!parsed.success) {
    return { kind: 'cancel', reason: 'CHECKER_OUTBOX_PAYLOAD_INVALID' };
  }
  const envelope = parsed.data;
  if (
    envelope.eventId !== row.eventId
    || envelope.executionId !== row.executionId
    || envelope.checkerTaskAttemptId !== row.aggregateId
  ) {
    return { kind: 'cancel', reason: 'CHECKER_OUTBOX_IDENTITY_MISMATCH' };
  }
  try {
    serializeCheckerCommandEnvelope(envelope, maxCommandBytes);
  } catch (error) {
    if (error instanceof CheckerCommandPermanentError) {
      return { kind: 'cancel', reason: error.code };
    }
    throw error;
  }

  if (row.parentStatus === null) return { kind: 'cancel', reason: 'PARENT_MISSING' };
  if (row.parentGateClosedAt !== null) return { kind: 'cancel', reason: 'PARENT_GATE_CLOSED' };
  if (row.parentStatus !== 'RUNNING') return { kind: 'cancel', reason: 'PARENT_NOT_RUNNING' };
  if (row.parentDeadlineAt !== null && row.parentDeadlineAt.getTime() <= row.now.getTime()) {
    return { kind: 'cancel', reason: 'PARENT_DEADLINE_ELAPSED' };
  }
  if (row.checkerTaskStatus !== 'QUEUED') return { kind: 'cancel', reason: 'CHECKER_TASK_NOT_QUEUED' };
  if (row.checkerTaskAttemptId !== envelope.checkerTaskAttemptId) {
    return { kind: 'cancel', reason: 'CHECKER_ATTEMPT_SUPERSEDED' };
  }
  if (
    row.checkerTaskCurrentGeneration === null
    || row.attemptGeneration === null
    || row.checkerTaskCurrentGeneration.toString() !== envelope.fencingGeneration
    || row.attemptGeneration.toString() !== envelope.fencingGeneration
  ) {
    return { kind: 'cancel', reason: 'CHECKER_GENERATION_MISMATCH' };
  }
  if (row.reservationStatus !== 'RESERVED') {
    return { kind: 'cancel', reason: 'CHECKER_RESERVATION_NOT_RESERVED' };
  }
  if (row.reservationExpiresAt !== null && row.reservationExpiresAt.getTime() <= row.now.getTime()) {
    return { kind: 'cancel', reason: 'CHECKER_RESERVATION_EXPIRED' };
  }
  return { kind: 'publish', envelope };
}

type ClaimedItem = {
  id: string;
  leaseToken: string;
  attempts: number;
  envelope: CheckerTaskCommandEnvelope;
};

export async function publishPendingCheckerRequests(
  db: CheckerOutboxDbLike,
  sender: CheckerCommandSender,
  options: PublishCheckerRequestsOptions = {},
): Promise<PublishCheckerRequestsResult> {
  const batchSize = normalizePositiveInt(options.batchSize, 10, 50, 'CHECKER_OUTBOX_BATCH_SIZE_INVALID');
  const leaseSeconds = normalizePositiveInt(options.leaseSeconds, 30, 300, 'CHECKER_OUTBOX_LEASE_SECONDS_INVALID');
  const sendTimeoutMs = normalizePositiveInt(options.sendTimeoutMs, 10_000, 30_000, 'CHECKER_OUTBOX_SEND_TIMEOUT_INVALID');
  const maxBackoffSeconds = normalizePositiveInt(options.maxBackoffSeconds, 60, 300, 'CHECKER_OUTBOX_MAX_BACKOFF_INVALID');
  const maxCommandBytes = normalizePositiveInt(options.maxCommandBytes, MAX_CHECKER_COMMAND_BYTES, MAX_CHECKER_COMMAND_BYTES, 'CHECKER_OUTBOX_MAX_BYTES_INVALID');
  const randomFn = options.randomFn ?? Math.random;
  const signal = options.signal;

  const result: PublishCheckerRequestsResult = {
    scanned: 0,
    claimed: 0,
    published: 0,
    cancelled: 0,
    retried: 0,
    aborted: 0,
    fenceLost: 0,
  };
  if (signal?.aborted) return result;

  // Phase 1: short claim TX using FOR UPDATE OF eo SKIP LOCKED (no network I/O).
  const claimed = await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<CheckerOutboxCandidateRow[]>(Prisma.sql`
      SELECT eo.id::text AS id,
             eo."eventId",
             eo."eventType",
             eo."eventVersion",
             eo."executionId"::text AS "executionId",
             eo."aggregateId",
             eo.payload,
             eo.attempts,
             ie.status::text AS "parentStatus",
             ie."gateClosedAt" AS "parentGateClosedAt",
             ie."deadlineAt" AS "parentDeadlineAt",
             ct.status::text AS "checkerTaskStatus",
             ct."currentAttemptId"::text AS "checkerTaskAttemptId",
             ct."currentGeneration" AS "checkerTaskCurrentGeneration",
             cta.generation AS "attemptGeneration",
             er.status::text AS "reservationStatus",
             er."dispatchExpiresAt" AS "reservationExpiresAt",
             clock_timestamp() AS now
      FROM execution_outbox eo
      LEFT JOIN interactive_executions ie ON ie.id = eo."executionId"
      LEFT JOIN checker_task_attempts cta
        ON cta.id = CASE
          WHEN eo."aggregateId" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN eo."aggregateId"::uuid
          ELSE NULL
        END
      LEFT JOIN checker_tasks ct ON ct.id = cta."taskId"
      LEFT JOIN execution_reservations er ON er.id = cta."currentReservationId"
      WHERE eo."eventType" = 'CheckerTaskRequested'
        AND eo."deliveredAt" IS NULL
        AND eo."cancelledAt" IS NULL
        AND eo."availableAt" <= clock_timestamp()
        AND (eo."leaseUntil" IS NULL OR eo."leaseUntil" < clock_timestamp())
      ORDER BY eo."availableAt" ASC, eo."createdAt" ASC, eo.id ASC
      LIMIT ${batchSize}
      FOR UPDATE OF eo SKIP LOCKED
    `);

    result.scanned = rows.length;
    const toPublish: ClaimedItem[] = [];

    for (const row of rows) {
      const evaluation = evaluateCheckerOutboxCandidate(row, maxCommandBytes);
      if (evaluation.kind === 'cancel') {
        const updated = await tx.$executeRaw(Prisma.sql`
          UPDATE execution_outbox
          SET "cancelledAt" = clock_timestamp(),
              "leaseUntil" = NULL,
              "leaseToken" = NULL,
              "lastError" = ${evaluation.reason}
          WHERE id = ${row.id}::uuid
            AND "deliveredAt" IS NULL
            AND "cancelledAt" IS NULL
        `);
        if (updated === 1) result.cancelled += 1;
        else result.fenceLost += 1;
        continue;
      }

      const leaseToken = randomUUID();
      const updated = await tx.$executeRaw(Prisma.sql`
        UPDATE execution_outbox
        SET "leaseToken" = ${leaseToken}::uuid,
            "leaseUntil" = clock_timestamp() + (${leaseSeconds} * INTERVAL '1 second'),
            attempts = attempts + 1
        WHERE id = ${row.id}::uuid
          AND "deliveredAt" IS NULL
          AND "cancelledAt" IS NULL
          AND ("leaseUntil" IS NULL OR "leaseUntil" < clock_timestamp())
      `);

      if (updated === 1) {
        toPublish.push({
          id: row.id,
          leaseToken,
          attempts: row.attempts + 1,
          envelope: evaluation.envelope,
        });
      } else {
        result.fenceLost += 1;
      }
    }

    result.claimed = toPublish.length;
    return toPublish;
  });

  // Phase 2 & 3: send outside DB TX and finalize by leaseToken CAS.
  for (const item of claimed) {
    if (signal?.aborted) {
      result.aborted += 1;
      continue;
    }
    try {
      await sender.send(item.envelope, {
        ...(signal ? { signal } : {}),
        timeoutMs: sendTimeoutMs,
      });
      const updated = await db.$executeRaw(Prisma.sql`
        UPDATE execution_outbox
        SET "deliveredAt" = clock_timestamp(),
            "leaseUntil" = NULL,
            "leaseToken" = NULL,
            "lastError" = NULL
        WHERE id = ${item.id}::uuid
          AND "leaseToken" = ${item.leaseToken}::uuid
          AND "deliveredAt" IS NULL
          AND "cancelledAt" IS NULL
      `);
      if (updated === 1) result.published += 1;
      else result.fenceLost += 1;
    } catch (error) {
      if (error instanceof CheckerCommandPermanentError) {
        const updated = await db.$executeRaw(Prisma.sql`
          UPDATE execution_outbox
          SET "cancelledAt" = clock_timestamp(),
              "leaseUntil" = NULL,
              "leaseToken" = NULL,
              "lastError" = ${error.code}
          WHERE id = ${item.id}::uuid
            AND "leaseToken" = ${item.leaseToken}::uuid
            AND "deliveredAt" IS NULL
            AND "cancelledAt" IS NULL
        `);
        if (updated === 1) result.cancelled += 1;
        else result.fenceLost += 1;
      } else {
        const backoff = computeCheckerOutboxBackoffSeconds(item.attempts, maxBackoffSeconds, randomFn);
        const message = error instanceof Error ? error.message.slice(0, 200) : 'CHECKER_SQS_SEND_FAILED';
        const updated = await db.$executeRaw(Prisma.sql`
          UPDATE execution_outbox
          SET "leaseUntil" = NULL,
              "leaseToken" = NULL,
              "availableAt" = clock_timestamp() + (${backoff} * INTERVAL '1 second'),
              "lastError" = ${message}
          WHERE id = ${item.id}::uuid
            AND "leaseToken" = ${item.leaseToken}::uuid
            AND "deliveredAt" IS NULL
            AND "cancelledAt" IS NULL
        `);
        if (updated === 1) result.retried += 1;
        else result.fenceLost += 1;
      }
    }
  }

  return result;
}
