import { createHash, createHmac, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';
import { status } from '@grpc/grpc-js';
import prisma from '../../config/db.js';
import { authenticatedCertificate, canonicalWorkerUri, certificateFingerprint, certificateWorkerUri } from '../../grpc/worker-auth.js';
import type { ArtifactStorageService } from './artifact-storage.service.js';
import { findRegisteredBuildProfileByName } from './language-profile-registry.js';
import type { ConnectionMetadata } from '../../grpc/worker-types.js';
import {
  assertCurrentBuildAttempt,
  ExecutionPersistenceError,
  lockBuildAttempt,
  lockBuildJob,
  lockBuildReservation,
  lockParentGate,
  requestReplayDisposition,
  type BuildAttemptLock,
  type BuildJobLock,
  type BuildReservationLock,
  type ParentGate,
} from '../../persistence/execution-persistence.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_GRPC_MESSAGE_BYTES = 1024 * 1024;

export class BuildRpcError extends Error {
  constructor(message: string, readonly grpcCode: number, readonly safeCode: string) { super(message); }
}

type Db = typeof prisma;
export type BuildResourceLimits = {
  timeLimitMs: number;
  memoryLimitMiB: number;
  outputLimitBytes: number;
};
export const DEFAULT_BUILD_RESOURCE_LIMITS: Readonly<BuildResourceLimits> = {
  timeLimitMs: 60_000,
  memoryLimitMiB: 512,
  outputLimitBytes: 1_048_576,
};
export function resolveBuildLimits(input?: BuildResourceLimits): BuildResourceLimits {
  const resolved = input ?? DEFAULT_BUILD_RESOURCE_LIMITS;
  if (
    !Number.isInteger(resolved.timeLimitMs) || resolved.timeLimitMs <= 0 ||
    !Number.isInteger(resolved.memoryLimitMiB) || resolved.memoryLimitMiB <= 0 ||
    !Number.isInteger(resolved.outputLimitBytes) || resolved.outputLimitBytes <= 0
  ) {
    fail(status.FAILED_PRECONDITION, 'BUILD_LIMITS_INVALID');
  }
  return {
    timeLimitMs: resolved.timeLimitMs,
    memoryLimitMiB: resolved.memoryLimitMiB,
    outputLimitBytes: resolved.outputLimitBytes,
  };
}
export type BuildControlSettings = {
  enabled: boolean;
  accepting?: () => boolean;
  trustDomain: string;
  backendInstanceId: string;
  leaseSeconds: number;
  tokenHmacKey?: string;
  tokenKeyVersion: string;
  maxSourceBytes: number;
  buildLimits?: BuildResourceLimits;
  artifactStorage?: ArtifactStorageService;
  db?: Db;
};
type Conn = ConnectionMetadata;
type WorkerRow = {
  workerId: string; stableHostIdentity: string; pool: string; profile: string; certificateIdentity: string;
  certificateKeyRef: string; certificateFingerprint: string | null; bootId: string | null;
  ownerBackendId: string | null; connectionEpoch: bigint; ownerLeaseUntil: Date | null;
  capabilities: unknown; resourceCapacity: unknown; observedCapacity: unknown; observedHealthy: boolean | null;
  status: string; draining: boolean;
};
type ParentRow = ParentGate & {
  type: string; sourceCode: string; sourceDigest: Uint8Array;
  language: string; limits: unknown; targetProfile: string; policyVersion: string;
};
type JobRow = BuildJobLock;
type AttemptRow = BuildAttemptLock;
type ReservationRow = BuildReservationLock;

const fail = (code: number, safeCode: string, message = safeCode): never => { throw new BuildRpcError(message, code, safeCode); };
const digest = (data: Uint8Array | string): Buffer => createHash('sha256').update(data).digest();
const sameBytes = (left: Uint8Array | null, right: Uint8Array): boolean => Boolean(left && left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right)));

function record(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value || value.length > max || /[\r\n\0]/.test(value)) return fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  return value;
}

function uuid(value: unknown, name: string): string {
  const parsed = text(value, name, 36);
  if (!UUID.test(parsed)) fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  return parsed.toLowerCase();
}

function integer(value: unknown, name: string, minimum = 0n): bigint {
  try {
    const parsed = BigInt(value as string | number | bigint);
    if (parsed < minimum || parsed > 9_223_372_036_854_775_807n) throw new Error();
    return parsed;
  } catch { return fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`); }
}

function connection(value: unknown): Conn {
  const row = record(value, 'connection');
  return {
    workerId: text(row.workerId, 'worker_id', 128),
    bootId: text(row.bootId, 'boot_id', 128),
    connectionEpoch: integer(row.connectionEpoch, 'connection_epoch', 1n),
    backendInstanceId: text(row.backendInstanceId, 'backend_instance_id', 128),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new BuildRpcError('Immutable configuration is invalid', status.FAILED_PRECONDITION, 'BUILD_CONFIG_INVALID');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  throw new BuildRpcError('Immutable configuration is invalid', status.FAILED_PRECONDITION, 'BUILD_CONFIG_INVALID');
}

function correlationId(value: unknown): string {
  const id = text(value, 'request_id', 128);
  if (!/^[A-Za-z0-9._:-]+$/.test(id)) fail(status.INVALID_ARGUMENT, 'INVALID_REQUEST_ID');
  return id;
}

function hmacToken(settings: BuildControlSettings, attempt: AttemptRow, idempotencyDigest: Uint8Array): string {
  if (!settings.tokenHmacKey || Buffer.byteLength(settings.tokenHmacKey, 'utf8') < 32) {
    return fail(status.FAILED_PRECONDITION, 'BUILD_TOKEN_KEY_UNAVAILABLE');
  }
  const key = settings.tokenHmacKey;
  const payload = [
    'judge-build-lease-token', settings.tokenKeyVersion, attempt.id, attempt.buildJobId,
    attempt.generation.toString(), attempt.workerId, attempt.workerBootId, attempt.leaseId,
    Buffer.from(idempotencyDigest).toString('hex'),
  ].join('\0');
  const mac = createHmac('sha256', key).update(payload).digest('base64url');
  return `${settings.tokenKeyVersion}.${mac}`;
}

function assertToken(settings: BuildControlSettings, attempt: AttemptRow, supplied: unknown): string {
  if (!attempt.claimIdempotencyDigest || !attempt.leaseTokenDigest || !attempt.leaseTokenKeyVersion || !attempt.leaseId) {
    return fail(status.FAILED_PRECONDITION, 'BUILD_LEASE_NOT_CLAIMED');
  }
  if (attempt.leaseTokenKeyVersion !== settings.tokenKeyVersion) fail(status.FAILED_PRECONDITION, 'BUILD_TOKEN_KEY_VERSION_UNAVAILABLE');
  const token = text(supplied, 'lease_token', 256);
  const claimIdempotencyDigest = attempt.claimIdempotencyDigest;
  const leaseTokenDigest = attempt.leaseTokenDigest;
  const expected = hmacToken(settings, attempt, claimIdempotencyDigest);
  if (!sameBytes(digest(token), Buffer.from(leaseTokenDigest)) || !sameBytes(digest(expected), Buffer.from(leaseTokenDigest))) {
    fail(status.PERMISSION_DENIED, 'BUILD_LEASE_TOKEN_INVALID');
  }
  return token;
}

/** Pure lease/attempt gate shared by Build RPCs and future in-transaction control operations. */
export function validateBuildLeaseSnapshot(
  settings: BuildControlSettings,
  parent: ParentRow,
  job: JobRow,
  attempt: AttemptRow,
  input: { generation: bigint; workerId: string; workerBootId: string; leaseId: string; token: unknown; now: Date },
): void {
  if (parent.gateClosedAt || parent.deadlineAt <= input.now || !['CREATED', 'BUILDING'].includes(parent.status)) {
    fail(status.FAILED_PRECONDITION, 'PARENT_GATE_CLOSED');
  }
  if (job.deadlineAt <= input.now) fail(status.FAILED_PRECONDITION, 'BUILD_DEADLINE_ELAPSED');
  try {
    assertCurrentBuildAttempt(parent, job, attempt, input.generation);
  } catch {
    fail(status.FAILED_PRECONDITION, 'BUILD_GENERATION_STALE');
  }
  if (attempt.workerId !== input.workerId || attempt.workerBootId !== input.workerBootId || attempt.leaseId !== input.leaseId) {
    fail(status.PERMISSION_DENIED, 'BUILD_CLAIMANT_MISMATCH');
  }
  if (attempt.fencedAt || attempt.settlementStatus !== 'PENDING' || job.status !== 'RUNNING') {
    fail(status.FAILED_PRECONDITION, 'BUILD_ATTEMPT_FENCED');
  }
  if (!attempt.leaseUntil || attempt.leaseUntil <= input.now) fail(status.FAILED_PRECONDITION, 'BUILD_LEASE_EXPIRED');
  assertToken(settings, attempt, input.token);
}

async function authWorker(
  tx: Prisma.TransactionClient,
  peer: X509Certificate,
  conn: Conn,
  settings: BuildControlSettings,
): Promise<WorkerRow> {
  const expectedSan = canonicalWorkerUri(settings.trustDomain, conn.workerId, 'BUILD');
  if (certificateWorkerUri(peer) !== expectedSan) fail(status.PERMISSION_DENIED, 'WORKER_IDENTITY_MISMATCH');
  if (conn.backendInstanceId !== settings.backendInstanceId) fail(status.FAILED_PRECONDITION, 'STALE_BACKEND_OWNER');
  const rows = await tx.$queryRaw<WorkerRow[]>(Prisma.sql`
    SELECT "workerId", "stableHostIdentity", "pool"::text AS "pool", "profile", "certificateIdentity",
      "certificateKeyRef", "certificateFingerprint", "bootId", "ownerBackendId", "connectionEpoch",
      "ownerLeaseUntil", "capabilities", "resourceCapacity", "observedCapacity", "observedHealthy",
      "status"::text AS "status", "draining"
    FROM "worker_registrations" WHERE "workerId" = ${conn.workerId} FOR UPDATE
  `);
  const worker = rows[0];
  if (!worker) fail(status.NOT_FOUND, 'WORKER_NOT_PROVISIONED');
  if (worker.pool !== 'BUILD' || worker.status === 'DISABLED' || !worker.certificateFingerprint
    || worker.certificateIdentity !== expectedSan
    || worker.certificateFingerprint !== certificateFingerprint(peer)) fail(status.PERMISSION_DENIED, 'WORKER_CERTIFICATE_NOT_AUTHORIZED');
  if (worker.bootId !== conn.bootId || worker.ownerBackendId !== settings.backendInstanceId
    || worker.connectionEpoch !== conn.connectionEpoch) fail(status.FAILED_PRECONDITION, 'STALE_WORKER_CONNECTION');
  if (worker.status !== 'ACTIVE' || worker.draining || worker.observedHealthy === false) {
    fail(status.FAILED_PRECONDITION, 'WORKER_NOT_ACCEPTING_BUILD');
  }
  const clock = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
  if (!worker.ownerLeaseUntil || worker.ownerLeaseUntil <= clock[0]!.now) fail(status.FAILED_PRECONDITION, 'WORKER_OWNER_LEASE_EXPIRED');
  return worker;
}

function capabilities(value: unknown): string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : [];
}

function resourceObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function requiredBuildCapability(language: string, profile: string): string {
  const registered = findRegisteredBuildProfileByName(language, profile);
  if (registered) return registered.capability;
  return fail(status.FAILED_PRECONDITION, 'BUILD_TOOLCHAIN_PROFILE_UNSUPPORTED');
}

function idempotencyDigest(key: string): Buffer {
  return digest(key);
}

function claimPayloadDigest(input: { executionId: string; buildJobId: string; attemptId: string; generation: bigint; workerId: string; bootId: string; idempotencyDigest: Uint8Array; targetProfile: string }): Buffer {
  return digest(canonicalJson({
    executionId: input.executionId, buildJobId: input.buildJobId, attemptId: input.attemptId,
    generation: input.generation.toString(), workerId: input.workerId, bootId: input.bootId,
    idempotencyDigest: Buffer.from(input.idempotencyDigest).toString('hex'), targetProfile: input.targetProfile,
  }));
}

function claimResponse(disposition: 'CLAIMED' | 'ALREADY_CLAIMED', attempt: AttemptRow, leaseUntil: Date, token: string) {
  return {
    disposition, leaseId: attempt.leaseId!, leaseToken: token, leaseUntilUnixMs: String(leaseUntil.getTime()),
    fencingGeneration: attempt.generation.toString(), runtimeIdentity: attempt.runtimeIdentity!, safeErrorCode: '',
  };
}

function businessDisposition(disposition: 'STALE' | 'GATE_CLOSED' | 'NO_CAPACITY' | 'CONFLICT', safeErrorCode: string) {
  return { disposition, leaseId: '', leaseToken: '', leaseUntilUnixMs: '0', fencingGeneration: '0', runtimeIdentity: '', safeErrorCode };
}

export async function claimBuildAttempt(
  raw: unknown,
  call: Parameters<typeof authenticatedCertificate>[0],
  settings: BuildControlSettings,
) {
  if (!settings.enabled) fail(status.FAILED_PRECONDITION, 'BUILD_CLAIM_DISABLED');
  if (settings.accepting && !settings.accepting()) fail(status.UNAVAILABLE, 'BACKEND_DRAINING');
  const request = record(raw, 'request');
  const conn = connection(request.connection);
  const attemptRef = record(request.attempt, 'attempt');
  const executionId = uuid(attemptRef.executionId, 'execution_id');
  const buildJobId = uuid(attemptRef.buildJobId, 'build_job_id');
  const attemptId = uuid(attemptRef.attemptId, 'attempt_id');
  const generation = integer(attemptRef.fencingGeneration, 'fencing_generation', 1n);
  const requestId = correlationId(request.requestId);
  const idemKey = text(request.idempotencyKey, 'idempotency_key', 200);
  const targetProfile = text(request.targetProfile, 'target_profile', 128);
  const peer = authenticatedCertificate(call);
  const db = settings.db ?? prisma;

  try {
    return await db.$transaction(async tx => {
      const worker = await authWorker(tx, peer, conn, settings);
      const { parent, job, attempt } = await loadClaimRows(tx, { executionId, buildJobId, attemptId });
      const nowRows = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
      const now = nowRows[0]!.now;
      if (parent.gateClosedAt || parent.deadlineAt <= now || !['CREATED', 'BUILDING'].includes(parent.status)) {
        return businessDisposition('GATE_CLOSED', 'PARENT_GATE_CLOSED');
      }
      if (job.currentAttemptId !== attempt.id || job.currentGeneration !== attempt.generation || generation !== attempt.generation) {
        return businessDisposition('STALE', 'BUILD_GENERATION_STALE');
      }
      if (job.deadlineAt <= now) return businessDisposition('GATE_CLOSED', 'BUILD_DEADLINE_ELAPSED');

      const idemDigest = idempotencyDigest(idemKey);
      const payloadDigest = claimPayloadDigest({ executionId, buildJobId, attemptId, generation, workerId: conn.workerId,
        bootId: conn.bootId, idempotencyDigest: idemDigest, targetProfile });
      if (attempt.claimIdempotencyDigest) {
        if (attempt.workerId !== conn.workerId || attempt.workerBootId !== conn.bootId) {
          // A Standard SQS redelivery can reach another authenticated Worker.
          // Verify the original owner's durable claim digest, not the new caller's
          // identity-bound digest. Never give a foreign Worker the existing token.
          const ownerWorkerId = attempt.workerId;
          const ownerBootId = attempt.workerBootId;
          if (!ownerWorkerId || !ownerBootId || !attempt.claimDigest) {
            return fail(status.INTERNAL, 'BUILD_CLAIM_STATE_INCONSISTENT');
          }
          const originalOwnerDigest = claimPayloadDigest({
            executionId, buildJobId, attemptId, generation,
            workerId: ownerWorkerId, bootId: ownerBootId,
            idempotencyDigest: idemDigest, targetProfile,
          });
          if (!sameBytes(attempt.claimIdempotencyDigest, idemDigest)
            || !sameBytes(attempt.claimDigest, originalOwnerDigest)) {
            return businessDisposition('CONFLICT', 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT');
          }
          if (job.profile !== targetProfile || parent.targetProfile !== targetProfile || worker.profile !== targetProfile) {
            return businessDisposition('CONFLICT', 'BUILD_PROFILE_MISMATCH');
          }
          if (job.status !== 'RUNNING' || attempt.settlementStatus !== 'PENDING'
            || attempt.fencedAt || !attempt.leaseUntil || attempt.leaseUntil <= now) {
            return businessDisposition('CONFLICT', 'BUILD_CLAIM_NOT_REATTACHABLE');
          }
          try {
            if (!attempt.currentReservationId) throw new ExecutionPersistenceError('BUILD_RESERVATION_NOT_FOUND');
            await lockBuildReservation(tx, parent, job, attempt, {
              reservationId: attempt.currentReservationId, workerId: ownerWorkerId,
              profile: job.profile, allowedStatuses: ['CLAIMED'],
            });
          } catch (error) {
            if (!(error instanceof ExecutionPersistenceError)) throw error;
            fail(status.INTERNAL, 'BUILD_RESERVATION_INCONSISTENT');
          }
          // Durable duplicate disposition; existing consumer ACKs only this
          // specific conflict code. Recovery remains with Backend/Host Agent.
          return businessDisposition('CONFLICT', 'BUILD_ATTEMPT_ALREADY_CLAIMED');
        }
        if (sameBytes(attempt.claimIdempotencyDigest, idemDigest) && !sameBytes(attempt.claimDigest, payloadDigest)) {
          return businessDisposition('CONFLICT', 'IDEMPOTENCY_KEY_PAYLOAD_CONFLICT');
        }
        if (attempt.settlementStatus !== 'PENDING' || attempt.fencedAt || !attempt.leaseUntil || attempt.leaseUntil <= now) {
          return businessDisposition('CONFLICT', 'BUILD_CLAIM_NOT_REATTACHABLE');
        }
        try {
          if (!attempt.currentReservationId) throw new ExecutionPersistenceError('BUILD_RESERVATION_NOT_FOUND');
          await lockBuildReservation(tx, parent, job, attempt, {
            reservationId: attempt.currentReservationId, workerId: conn.workerId,
            profile: job.profile, allowedStatuses: ['CLAIMED'],
          });
        } catch (error) {
          if (!(error instanceof ExecutionPersistenceError)) throw error;
          fail(status.INTERNAL, 'BUILD_RESERVATION_INCONSISTENT');
        }
        const token = hmacToken(settings, attempt, attempt.claimIdempotencyDigest);
        if (!sameBytes(digest(token), Buffer.from(attempt.leaseTokenDigest!))) fail(status.FAILED_PRECONDITION, 'BUILD_TOKEN_REPLAY_INTEGRITY_FAILURE');
        const disposition = sameBytes(attempt.claimIdempotencyDigest, idemDigest) ? 'CLAIMED' : 'ALREADY_CLAIMED';
        return claimResponse(disposition, attempt, attempt.leaseUntil, token);
      }

      if (job.profile !== targetProfile || parent.targetProfile !== targetProfile || worker.profile !== targetProfile) {
        return businessDisposition('CONFLICT', 'BUILD_PROFILE_MISMATCH');
      }

      if (attempt.claimRequestId || attempt.claimDigest || attempt.leaseId || attempt.leaseTokenDigest
        || attempt.workerId || attempt.workerBootId || attempt.runtimeIdentity || attempt.launchGrantedAt) {
        fail(status.INTERNAL, 'BUILD_CLAIM_STATE_INCONSISTENT');
      }
      if (job.status !== 'QUEUED' || attempt.settlementStatus !== 'PENDING' || attempt.outcome || attempt.fencedAt
        || job.nextEligibleAt && job.nextEligibleAt > now) return businessDisposition('CONFLICT', 'BUILD_ATTEMPT_NOT_ELIGIBLE');
      if (!Number.isSafeInteger(job.retryBudget) || job.retryBudget < 0) fail(status.FAILED_PRECONDITION, 'BUILD_RETRY_POLICY_INVALID');
      const retryPolicy = resourceObject(job.retryPolicy);
      const maxAttempts = retryPolicy.maxAttempts;
      if (typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1
        || generation > BigInt(maxAttempts) || generation > BigInt(job.retryBudget + 1)) {
        return businessDisposition('CONFLICT', 'BUILD_RETRY_BUDGET_EXHAUSTED');
      }
      const requiredCapabilities = [requiredBuildCapability(parent.language, targetProfile)];
      const policyCapabilities = retryPolicy.requiredCapabilities;
      if (Array.isArray(policyCapabilities)) {
        if (policyCapabilities.some(capability => typeof capability !== 'string')) fail(status.FAILED_PRECONDITION, 'BUILD_RETRY_POLICY_INVALID');
        requiredCapabilities.push(...policyCapabilities as string[]);
      }
      const availableCapabilities = capabilities(worker.capabilities);
      if (requiredCapabilities.some(capability => !availableCapabilities.includes(capability))) {
        return businessDisposition('CONFLICT', 'BUILD_CAPABILITY_MISMATCH');
      }
      const provisionedCapacity = resourceObject(worker.resourceCapacity);
      const maxSlots = provisionedCapacity.maxSlots;
      if (typeof maxSlots !== 'number' || !Number.isSafeInteger(maxSlots) || maxSlots < 1) {
        return businessDisposition('NO_CAPACITY', 'BUILD_CAPACITY_NOT_PROVISIONED');
      }
      const liveCounts = await tx.$queryRaw<Array<{ count: bigint }>>(Prisma.sql`
        SELECT count(*)::bigint AS count FROM "execution_reservations"
        WHERE "workerId" = ${conn.workerId} AND pool = 'BUILD'::"WorkerPool" AND status IN ('RESERVED','CLAIMED')
      `);
      const durableSlots = Number(liveCounts[0]!.count);
      if (durableSlots >= maxSlots) return businessDisposition('NO_CAPACITY', 'BUILD_WORKER_AT_CAPACITY');

      let reservationId: string;
      let reserved: ReservationRow | null;
      try {
        reserved = await lockBuildReservation(tx, parent, job, attempt, {
          workerId: conn.workerId, profile: targetProfile, allowedStatuses: ['RESERVED'], allowMissing: true,
        });
      } catch (error) {
        if (!(error instanceof ExecutionPersistenceError)) throw error;
        return businessDisposition('CONFLICT', 'BUILD_RESERVATION_CONFLICT');
      }
      if (reserved) {
        reservationId = reserved.id;
        const updatedReservation = await tx.$executeRaw(Prisma.sql`
          UPDATE "execution_reservations" SET "workerId" = ${conn.workerId}, status = 'CLAIMED',
            "claimedAt" = clock_timestamp()
          WHERE id = ${reservationId}::uuid AND status = 'RESERVED' AND "releasedAt" IS NULL
            AND ("workerId" IS NULL OR "workerId" = ${conn.workerId})
        `);
        if (updatedReservation !== 1) fail(status.ABORTED, 'BUILD_RESERVATION_RACE');
      } else {
        reservationId = randomUUID();
        await tx.executionReservation.create({ data: {
          id: reservationId, executionId, userId: parent.userId, pool: 'BUILD', profile: targetProfile,
          workerId: conn.workerId, buildAttemptId: attempt.id, generation: attempt.generation,
          resourceVector: { maxSlots: 1 }, status: 'CLAIMED', claimedAt: now,
        } });
      }

      const leaseId = randomUUID();
      const runtimeIdentity = `build:${attempt.id}:${attempt.generation.toString()}`;
      const tokenAttempt: AttemptRow = { ...attempt, workerId: conn.workerId, workerBootId: conn.bootId, leaseId };
      const token = hmacToken(settings, tokenAttempt, idemDigest);
      const tokenDigest = digest(token);
      const updatedAttempt = await tx.$executeRaw(Prisma.sql`
        UPDATE "build_attempts" SET "workerId" = ${conn.workerId}, "workerBootId" = ${conn.bootId},
          "runtimeIdentity" = ${runtimeIdentity}, "claimRequestId" = ${requestId}, "claimDigest" = ${payloadDigest},
          "claimIdempotencyDigest" = ${idemDigest}, "leaseId" = ${leaseId}, "leaseTokenDigest" = ${tokenDigest},
          "leaseTokenKeyVersion" = ${settings.tokenKeyVersion}, "leaseUntil" = clock_timestamp() + (${settings.leaseSeconds} * interval '1 second'),
          "launchGrantedAt" = clock_timestamp(), "currentReservationId" = ${reservationId}::uuid,
          version = version + 1
        WHERE id = ${attempt.id}::uuid AND version = ${attempt.version} AND "settlementStatus" = 'PENDING'
          AND "claimIdempotencyDigest" IS NULL AND "fencedAt" IS NULL
      `);
      if (updatedAttempt !== 1) fail(status.ABORTED, 'BUILD_ATTEMPT_CLAIM_RACE');
      const updatedJob = await tx.$executeRaw(Prisma.sql`
        UPDATE "build_jobs" SET status = 'RUNNING', "startedAt" = COALESCE("startedAt", clock_timestamp()), version = version + 1
        WHERE id = ${job.id}::uuid AND version = ${job.version} AND status = 'QUEUED'
          AND "currentAttemptId" = ${attempt.id}::uuid AND "currentGeneration" = ${attempt.generation}
      `);
      if (updatedJob !== 1) fail(status.ABORTED, 'BUILD_JOB_CLAIM_RACE');
      const savedRows = await tx.$queryRaw<AttemptRow[]>(Prisma.sql`
        SELECT id, "buildJobId", generation, outcome, "workerId", "workerBootId", "runtimeIdentity", "claimRequestId",
          "claimDigest", "claimIdempotencyDigest", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion",
          "renewalSequence", "renewalDigest", "leaseUntil", "launchGrantedAt", "fencedAt",
          "settlementStatus"::text AS "settlementStatus", "currentReservationId", version, "startedAt"
        FROM "build_attempts" WHERE id = ${attempt.id}::uuid
      `);
      const saved = savedRows[0]!;
      const leaseUntil = saved.leaseUntil;
      if (!leaseUntil) return fail(status.INTERNAL, 'BUILD_CLAIM_LEASE_MISSING');
      return claimResponse('CLAIMED', saved, leaseUntil, token);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  } catch (error) {
    if (error instanceof BuildRpcError) throw error;
    console.error(JSON.stringify({ level: 'error', event: 'build_claim_failed', requestId, code: 'BUILD_CLAIM_TRANSACTION_FAILED' }));
    fail(status.INTERNAL, 'BUILD_CLAIM_TRANSACTION_FAILED');
  }
}

async function loadClaimRows(tx: Prisma.TransactionClient, input: { executionId: string; buildJobId: string; attemptId: string }) {
  // Parent is always the first execution lock. The subsequent helper calls enforce
  // Parent → BuildJob → BuildAttempt and validate each edge before returning rows.
  try {
    const parentGate = await lockParentGate(tx, input.executionId, 'UPDATE');
    const parentDetails = await tx.$queryRaw<Array<Pick<ParentRow,
      'type' | 'sourceCode' | 'sourceDigest' | 'language' | 'limits' | 'targetProfile' | 'policyVersion'>>>(Prisma.sql`
        SELECT type::text AS type, "sourceCode", "sourceDigest", language, limits, "targetProfile", "policyVersion"
        FROM "interactive_executions" WHERE id = ${input.executionId}::uuid`);
    const job = await lockBuildJob(tx, parentGate, input.buildJobId, 'UPDATE');
    const attempt = await lockBuildAttempt(tx, parentGate, job, input.attemptId, 'UPDATE');
    if (!parentDetails[0]) fail(status.NOT_FOUND, 'EXECUTION_NOT_FOUND');
    const parent: ParentRow = { ...parentGate, ...parentDetails[0] };
    return { parent, job, attempt };
  } catch (error) {
    if (error instanceof ExecutionPersistenceError) {
      if (error.code === 'EXECUTION_NOT_FOUND') fail(status.NOT_FOUND, 'EXECUTION_NOT_FOUND');
      if (error.code === 'BUILD_JOB_NOT_FOUND' || error.code === 'BUILD_JOB_IDENTITY_MISMATCH') {
        fail(status.NOT_FOUND, 'BUILD_JOB_NOT_FOUND');
      }
      if (error.code === 'BUILD_ATTEMPT_NOT_FOUND' || error.code === 'BUILD_ATTEMPT_IDENTITY_MISMATCH') {
        fail(status.NOT_FOUND, 'BUILD_ATTEMPT_NOT_FOUND');
      }
    }
    throw error;
  }
}

/** Shared lease checks over the already locked rows; transport auth stays at the RPC boundary. */
async function validateLockedBuildLease(
  tx: Prisma.TransactionClient,
  settings: BuildControlSettings,
  rows: { parent: ParentRow; job: JobRow; attempt: AttemptRow },
  input: {
    generation: bigint; workerId: string; workerBootId: string; leaseId: string; token: unknown;
  },
) {
  const { parent, job, attempt } = rows;
  const clock = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
  const now = clock[0]!.now;
  validateBuildLeaseSnapshot(settings, parent, job, attempt, { ...input, now });
  if (!attempt.currentReservationId) fail(status.INTERNAL, 'BUILD_RESERVATION_INCONSISTENT');
  let reservation: ReservationRow | null;
  try {
    reservation = await lockBuildReservation(tx, parent, job, attempt, {
      reservationId: attempt.currentReservationId!,
      workerId: input.workerId,
      profile: job.profile,
      allowedStatuses: ['CLAIMED'],
    });
  } catch {
    return fail(status.INTERNAL, 'BUILD_RESERVATION_INCONSISTENT');
  }
  if (!reservation) return fail(status.INTERNAL, 'BUILD_RESERVATION_INCONSISTENT');
  return { parent, job, attempt, reservation };
}

/** Reusable transaction primitive for future Host Agent authority operations. */
export async function validateBuildLeaseInTransaction(
  tx: Prisma.TransactionClient,
  settings: BuildControlSettings,
  input: {
    executionId: string; buildJobId: string; attemptId: string; generation: bigint;
    workerId: string; workerBootId: string; leaseId: string; token: unknown;
  },
) {
  const rows = await loadClaimRows(tx, input);
  return validateLockedBuildLease(tx, settings, rows, input);
}

export async function renewBuildLease(raw: unknown, call: Parameters<typeof authenticatedCertificate>[0], settings: BuildControlSettings) {
  if (!settings.enabled) fail(status.FAILED_PRECONDITION, 'BUILD_CLAIM_DISABLED');
  if (settings.accepting && !settings.accepting()) fail(status.UNAVAILABLE, 'BACKEND_DRAINING');
  const request = record(raw, 'request');
  const conn = connection(request.connection);
  const ref = record(request.attempt, 'attempt');
  const executionId = uuid(ref.executionId, 'execution_id');
  const buildJobId = uuid(ref.buildJobId, 'build_job_id');
  const attemptId = uuid(ref.attemptId, 'attempt_id');
  const generation = integer(ref.fencingGeneration, 'fencing_generation', 1n);
  const requestId = correlationId(request.requestId);
  const leaseId = text(request.leaseId, 'lease_id', 128);
  const renewalSequence = integer(request.renewalSequence, 'renewal_sequence', 1n);
  const peer = authenticatedCertificate(call);
  const db = settings.db ?? prisma;
  try {
    return await db.$transaction(async tx => {
      await authWorker(tx, peer, conn, settings);
      const rows = await loadClaimRows(tx, { executionId, buildJobId, attemptId });
      const { parent, job, attempt } = await validateLockedBuildLease(tx, settings, rows, {
        workerId: conn.workerId, workerBootId: conn.bootId, generation, leaseId, token: request.leaseToken,
      });
      const requestDigest = digest(canonicalJson({ attemptId, generation: generation.toString(), leaseId, renewalSequence: renewalSequence.toString(), requestId }));
      if (renewalSequence < attempt.renewalSequence) {
        return { disposition: 'STALE', leaseUntilUnixMs: '0', fencingGeneration: attempt.generation.toString() };
      }
      if (renewalSequence === attempt.renewalSequence) {
        if (!sameBytes(attempt.renewalDigest, requestDigest)) {
          return { disposition: 'CONFLICT', leaseUntilUnixMs: '0', fencingGeneration: attempt.generation.toString() };
        }
        return { disposition: 'CLAIMED', leaseUntilUnixMs: String(attempt.leaseUntil!.getTime()), fencingGeneration: attempt.generation.toString() };
      }
      const updated = await tx.$queryRaw<Array<{ leaseUntil: Date }>>(Prisma.sql`
        UPDATE "build_attempts" SET "renewalSequence" = ${renewalSequence}, "renewalDigest" = ${requestDigest},
          "leaseUntil" = clock_timestamp() + (${settings.leaseSeconds} * interval '1 second'), version = version + 1
        WHERE id = ${attempt.id}::uuid AND version = ${attempt.version} AND "renewalSequence" = ${attempt.renewalSequence}
          AND "leaseId" = ${leaseId} AND "fencedAt" IS NULL AND "settlementStatus" = 'PENDING'
        RETURNING "leaseUntil"
      `);
      if (!updated[0]) fail(status.ABORTED, 'BUILD_LEASE_RENEWAL_RACE');
      return { disposition: 'CLAIMED', leaseUntilUnixMs: String(updated[0].leaseUntil.getTime()), fencingGeneration: attempt.generation.toString() };
    });
  } catch (error) {
    if (error instanceof BuildRpcError) throw error;
    console.error(JSON.stringify({ level: 'error', event: 'build_lease_renewal_failed', requestId, code: 'BUILD_LEASE_RENEWAL_TRANSACTION_FAILED' }));
    fail(status.INTERNAL, 'BUILD_LEASE_RENEWAL_TRANSACTION_FAILED');
  }
}

export async function fetchBuildInput(raw: unknown, call: Parameters<typeof authenticatedCertificate>[0], settings: BuildControlSettings) {
  if (!settings.enabled) fail(status.FAILED_PRECONDITION, 'BUILD_CLAIM_DISABLED');
  if (settings.accepting && !settings.accepting()) fail(status.UNAVAILABLE, 'BACKEND_DRAINING');
  const request = record(raw, 'request');
  const conn = connection(request.connection);
  const ref = record(request.attempt, 'attempt');
  const executionId = uuid(ref.executionId, 'execution_id');
  const buildJobId = uuid(ref.buildJobId, 'build_job_id');
  const attemptId = uuid(ref.attemptId, 'attempt_id');
  const generation = integer(ref.fencingGeneration, 'fencing_generation', 1n);
  const requestId = correlationId(request.requestId);
  const leaseId = text(request.leaseId, 'lease_id', 128);
  const sourceRef = text(request.sourceRef, 'source_ref', 256);
  if (sourceRef !== `interactive-execution:${executionId}`) fail(status.PERMISSION_DENIED, 'BUILD_SOURCE_REF_MISMATCH');
  const peer = authenticatedCertificate(call);
  const db = settings.db ?? prisma;
  try {
    return await db.$transaction(async tx => {
      await authWorker(tx, peer, conn, settings);
      const rows = await loadClaimRows(tx, { executionId, buildJobId, attemptId });
      const { parent, job, attempt } = await validateLockedBuildLease(tx, settings, rows, {
        workerId: conn.workerId, workerBootId: conn.bootId, generation, leaseId, token: request.leaseToken,
      });
      const profile = findRegisteredBuildProfileByName(parent.language, parent.targetProfile);
      if (job.profile !== parent.targetProfile || !profile) {
        return fail(status.FAILED_PRECONDITION, 'BUILD_SNAPSHOT_INCONSISTENT');
      }
      const artifactRows = await tx.$queryRaw<Array<{
        id: string; executionId: string; buildAttemptId: string; version: number; objectKey: string; manifestKey: string;
        language: string; platform: string; abiProfile: string; toolchainDigest: string; runtimeDigest: string;
      }>>(Prisma.sql`
        SELECT id, "executionId", "buildAttemptId", version, "objectKey", "manifestKey", language, platform,
          "abiProfile", "toolchainDigest", "runtimeDigest"
        FROM "execution_artifacts" WHERE "buildAttemptId" = ${attempt.id}::uuid AND "executionId" = ${executionId}::uuid
      `);
      const artifact = artifactRows[0];
      if (!artifact || artifact.language !== parent.language) fail(status.FAILED_PRECONDITION, 'BUILD_ARTIFACT_SNAPSHOT_MISSING');
      if (artifact.platform !== profile.platform || artifact.abiProfile !== profile.abiProfile ||
        ((profile.artifactType === 'node_bundle' || profile.artifactType === 'jvm_jar' || profile.language === 'go') &&
          (!/^sha256:[a-f0-9]{64}$/.test(artifact.toolchainDigest) || artifact.runtimeDigest !== artifact.toolchainDigest))) {
        fail(status.FAILED_PRECONDITION, 'BUILD_SNAPSHOT_INCONSISTENT');
      }
      const sourceBytes = Buffer.from(parent.sourceCode, 'utf8');
      if (sourceBytes.length > settings.maxSourceBytes || sourceBytes.length + 4096 > MAX_GRPC_MESSAGE_BYTES) {
        fail(status.RESOURCE_EXHAUSTED, 'BUILD_INPUT_TOO_LARGE');
      }
      const expectedDigest = Buffer.from(parent.sourceDigest);
      if (expectedDigest.length !== 32 || !sameBytes(digest(sourceBytes), expectedDigest)) fail(status.FAILED_PRECONDITION, 'BUILD_SOURCE_DIGEST_MISMATCH');
      const config = {
        schemaVersion: 1, executionId, buildJobId, buildAttemptId: attempt.id,
        fencingGeneration: attempt.generation.toString(), language: parent.language,
        targetProfile: parent.targetProfile, policyVersion: parent.policyVersion,
        limits: resolveBuildLimits(settings.buildLimits), deadlineAt: job.deadlineAt.toISOString(),
        retryPolicy: job.retryPolicy,
        artifact: {
          artifactId: artifact.id, version: artifact.version, objectKey: artifact.objectKey,
          manifestKey: artifact.manifestKey, platform: artifact.platform, abiProfile: artifact.abiProfile,
          toolchainDigest: artifact.toolchainDigest, runtimeDigest: artifact.runtimeDigest,
        },
      };
      const configBytes = Buffer.from(canonicalJson(config), 'utf8');
      const artifactUpload = settings.artifactStorage?.isEnabled()
        ? await settings.artifactStorage.createUploadTargets({
            objectKey: artifact.objectKey,
            manifestKey: artifact.manifestKey,
          })
        : undefined;
      const uploadWire = artifactUpload
        ? {
            bucket: artifactUpload.bucket,
            objectKey: artifactUpload.objectKey,
            manifestKey: artifactUpload.manifestKey,
            objectPutUrl: artifactUpload.objectPutUrl,
            manifestPutUrl: artifactUpload.manifestPutUrl,
            expiresAt: artifactUpload.expiresAt,
            maxArtifactBytes: String(artifactUpload.maxArtifactBytes),
            conditionalWrite: artifactUpload.conditionalWrite,
          }
        : undefined;
      const uploadBytes = uploadWire ? Buffer.byteLength(JSON.stringify(uploadWire), 'utf8') : 0;
      if (sourceBytes.length + configBytes.length + uploadBytes + 1024 > MAX_GRPC_MESSAGE_BYTES) {
        fail(status.RESOURCE_EXHAUSTED, 'BUILD_INPUT_RESPONSE_TOO_LARGE');
      }
      return {
        source: sourceBytes,
        expectedSha256: expectedDigest,
        language: parent.language,
        immutableConfig: configBytes,
        ...(uploadWire ? { artifactUpload: uploadWire } : {}),
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  } catch (error) {
    if (error instanceof BuildRpcError) throw error;
    console.error(JSON.stringify({ level: 'error', event: 'build_input_fetch_failed', requestId, code: 'BUILD_INPUT_FETCH_TRANSACTION_FAILED' }));
    fail(status.INTERNAL, 'BUILD_INPUT_FETCH_TRANSACTION_FAILED');
  }
}

type BuildResultKind = 'SUCCEEDED' | 'COMPILE_ERROR' | 'TIMEOUT' | 'SYSTEM_ERROR' | 'CONFIGURATION_ERROR';
type FailureKindDb = 'COMPILE_ERROR' | 'BUILD_TIMEOUT' | 'SYSTEM_ERROR' | 'CONFIGURATION_ERROR';

type ArtifactLockRow = {
  id: string;
  executionId: string;
  buildAttemptId: string;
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

type AttemptOutcomeRow = {
  outcomeEventId: string | null;
  outcomeDigest: Uint8Array | null;
};

function optionalCode(value: unknown, name: string, max = 128): string {
  if (value === undefined || value === null || value === '') return '';
  const str = text(value, name, max);
  if (!/^[A-Za-z0-9._:-]+$/.test(str)) fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  return str;
}

function optionalPlainText(value: unknown, name: string, max: number): string {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || value.length > max || /\0/.test(value)) {
    return fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  }
  return value;
}

function optionalString(value: unknown, name: string, max = 256): string {
  if (value === undefined || value === null || value === '') return '';
  return text(value, name, max);
}

function sha256Bytes(value: unknown, name: string): Buffer {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    return fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  }
  const buf = Buffer.from(value);
  if (buf.length !== 32) return fail(status.INVALID_ARGUMENT, `INVALID_${name.toUpperCase()}`);
  return buf;
}

function parseBuildResultStatus(raw: unknown): BuildResultKind {
  switch (raw) {
    case 'BUILD_RESULT_SUCCEEDED':
    case 1:
      return 'SUCCEEDED';
    case 'BUILD_RESULT_COMPILE_ERROR':
    case 2:
      return 'COMPILE_ERROR';
    case 'BUILD_RESULT_TIMEOUT':
    case 3:
      return 'TIMEOUT';
    case 'BUILD_RESULT_SYSTEM_ERROR':
    case 4:
      return 'SYSTEM_ERROR';
    case 'BUILD_RESULT_CONFIGURATION_ERROR':
    case 5:
      return 'CONFIGURATION_ERROR';
    default:
      return fail(status.INVALID_ARGUMENT, 'INVALID_BUILD_RESULT_STATUS');
  }
}

function failureMappingForStatus(reported: Exclude<BuildResultKind, 'SUCCEEDED'>, rawCode: string): {
  attemptOutcome: string;
  failureKind: FailureKindDb;
  failureCode: string;
} {
  switch (reported) {
    case 'COMPILE_ERROR':
      return { attemptOutcome: 'COMPILE_ERROR', failureKind: 'COMPILE_ERROR', failureCode: rawCode || 'COMPILE_ERROR' };
    case 'TIMEOUT':
      return { attemptOutcome: 'BUILD_TIMEOUT', failureKind: 'BUILD_TIMEOUT', failureCode: rawCode || 'BUILD_TIMEOUT' };
    case 'CONFIGURATION_ERROR':
      return { attemptOutcome: 'CONFIGURATION_ERROR', failureKind: 'CONFIGURATION_ERROR', failureCode: rawCode || 'CONFIGURATION_ERROR' };
    case 'SYSTEM_ERROR':
      return { attemptOutcome: 'SYSTEM_ERROR', failureKind: 'SYSTEM_ERROR', failureCode: rawCode || 'SYSTEM_ERROR' };
  }
}

function isLeaseBusinessRejection(safeCode: string): boolean {
  return safeCode.includes('STALE')
    || safeCode.includes('GENERATION')
    || safeCode.includes('GATE_CLOSED')
    || safeCode.includes('DEADLINE')
    || safeCode.includes('FENCED')
    || safeCode.includes('EXPIRED')
    || safeCode.includes('STATE');
}

function replayDispositionForAttempt(
  outcomeRow: AttemptOutcomeRow,
  eventId: string,
  outcomeDigest: Buffer,
  artifactLifecycle: string,
  jobStatus: string,
): { disposition: 'DUPLICATE' | 'REJECTED'; artifactLifecycle: string; buildJobStatus: string; safeErrorCode: string } | null {
  if (outcomeRow.outcomeEventId === null) return null;
  if (outcomeRow.outcomeEventId === eventId && sameBytes(outcomeRow.outcomeDigest, outcomeDigest)) {
    return { disposition: 'DUPLICATE', artifactLifecycle, buildJobStatus: jobStatus, safeErrorCode: '' };
  }
  return {
    disposition: 'REJECTED',
    artifactLifecycle,
    buildJobStatus: jobStatus,
    safeErrorCode: outcomeRow.outcomeEventId === eventId ? 'BUILD_OUTCOME_EVENT_CONFLICT' : 'BUILD_ATTEMPT_ALREADY_REPORTED',
  };
}

function assertArtifactBinding(
  artifact: ArtifactLockRow,
  reportedStatus: BuildResultKind,
  input: { artifactId: string; artifactVersion: number; objectKey: string; manifestKey: string },
): void {
  const mustMatch = reportedStatus === 'SUCCEEDED';
  if (mustMatch || input.artifactId !== '') {
    if (input.artifactId.toLowerCase() !== artifact.id.toLowerCase()) fail(status.PERMISSION_DENIED, 'BUILD_ARTIFACT_ID_MISMATCH');
  }
  if (mustMatch || input.artifactVersion !== 0) {
    if (input.artifactVersion !== artifact.version) fail(status.PERMISSION_DENIED, 'BUILD_ARTIFACT_VERSION_MISMATCH');
  }
  if (mustMatch || input.objectKey !== '') {
    if (input.objectKey !== artifact.objectKey) fail(status.PERMISSION_DENIED, 'BUILD_ARTIFACT_KEY_MISMATCH');
  }
  if (mustMatch || input.manifestKey !== '') {
    if (input.manifestKey !== artifact.manifestKey) fail(status.PERMISSION_DENIED, 'BUILD_ARTIFACT_MANIFEST_KEY_MISMATCH');
  }
}

export async function reportBuildResult(
  raw: unknown,
  call: Parameters<typeof authenticatedCertificate>[0],
  settings: BuildControlSettings,
) {
  if (!settings.enabled) fail(status.FAILED_PRECONDITION, 'BUILD_CLAIM_DISABLED');
  if (settings.accepting && !settings.accepting()) fail(status.UNAVAILABLE, 'BACKEND_DRAINING');

  const request = record(raw, 'request');
  const conn = connection(request.connection);
  const ref = record(request.attempt, 'attempt');
  const executionId = uuid(ref.executionId, 'execution_id');
  const buildJobId = uuid(ref.buildJobId, 'build_job_id');
  const attemptId = uuid(ref.attemptId, 'attempt_id');
  const generation = integer(ref.fencingGeneration, 'fencing_generation', 1n);
  const requestId = correlationId(request.requestId);
  const eventId = correlationId(request.eventId);
  const leaseId = text(request.leaseId, 'lease_id', 128);
  const reportedStatus = parseBuildResultStatus(request.status);
  const reportedFailureCode = optionalCode(request.failureCode, 'failure_code', 128);
  if (reportedFailureCode === 'BUILD_SCRATCH_QUOTA_EXCEEDED' && reportedStatus !== 'SYSTEM_ERROR') {
    fail(status.INVALID_ARGUMENT, 'BUILD_RESOURCE_FAILURE_STATUS_MISMATCH');
  }
  optionalPlainText(request.diagnostics, 'diagnostics', 16384);
  const retryableHint = request.retryableHint === true;
  const reportedArtifactId = optionalString(request.artifactId, 'artifact_id', 36);
  const reportedArtifactVersionBig = request.artifactVersion === undefined || request.artifactVersion === null || request.artifactVersion === 0
    ? 0n
    : integer(request.artifactVersion, 'artifact_version', 0n);
  if (reportedArtifactVersionBig > 2_147_483_647n) fail(status.INVALID_ARGUMENT, 'INVALID_ARTIFACT_VERSION');
  const reportedArtifactVersion = Number(reportedArtifactVersionBig);
  const reportedObjectKey = optionalString(request.objectKey, 'object_key', 512);
  const reportedManifestKey = optionalString(request.manifestKey, 'manifest_key', 512);
  const hostRunId = optionalString(request.hostRunId, 'host_run_id', 128);
  const hostResultDigest = optionalString(request.hostResultDigest, 'host_result_digest', 256);
  const hostArtifactDisposition = optionalCode(request.hostArtifactDisposition, 'host_artifact_disposition', 64);

  let reportedSha256: Buffer | undefined;
  let reportedSizeBytes: bigint | undefined;
  if (reportedStatus === 'SUCCEEDED') {
    reportedSha256 = sha256Bytes(request.artifactSha256, 'artifact_sha256');
    reportedSizeBytes = integer(request.artifactSizeBytes, 'artifact_size_bytes', 1n);
    if (reportedSizeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
      fail(status.INVALID_ARGUMENT, 'INVALID_ARTIFACT_SIZE_BYTES');
    }
  } else if (request.artifactSizeBytes !== undefined && request.artifactSizeBytes !== null && String(request.artifactSizeBytes) !== '0') {
    reportedSizeBytes = integer(request.artifactSizeBytes, 'artifact_size_bytes', 0n);
  }

  const outcomeDigest = digest(canonicalJson({
    executionId,
    buildJobId,
    attemptId,
    generation: generation.toString(),
    eventId,
    status: reportedStatus,
    failureCode: reportedFailureCode,
    retryableHint,
    artifactId: reportedArtifactId.toLowerCase(),
    artifactVersion: reportedArtifactVersion,
    objectKey: reportedObjectKey,
    manifestKey: reportedManifestKey,
    artifactSha256Hex: reportedSha256 ? reportedSha256.toString('hex') : '',
    artifactSizeBytes: reportedSizeBytes !== undefined ? reportedSizeBytes.toString() : '',
    hostRunId,
    hostResultDigest,
    hostArtifactDisposition,
  }));

  const peer = authenticatedCertificate(call);
  const db = settings.db ?? prisma;

  const preflight = await db.$transaction(async tx => {
    await authWorker(tx, peer, conn, settings);
    const rows = await loadClaimRows(tx, { executionId, buildJobId, attemptId });
    const { parent, job, attempt } = rows;
    if (parent.id !== executionId || job.id !== buildJobId || job.executionId !== executionId
      || attempt.id !== attemptId || attempt.buildJobId !== buildJobId || attempt.generation !== generation) {
      fail(status.FAILED_PRECONDITION, 'STALE_BUILD_ATTEMPT');
    }
    if (attempt.workerId !== conn.workerId || attempt.workerBootId !== conn.bootId || attempt.leaseId !== leaseId) {
      fail(status.PERMISSION_DENIED, 'BUILD_LEASE_IDENTITY_MISMATCH');
    }
    assertToken(settings, attempt, request.leaseToken);

    const outcomeRows = await tx.$queryRaw<AttemptOutcomeRow[]>(Prisma.sql`
      SELECT "outcomeEventId", "outcomeDigest"
      FROM "build_attempts"
      WHERE id = ${attempt.id}::uuid
    `);
    const outcomeRow = outcomeRows[0];
    if (!outcomeRow) fail(status.NOT_FOUND, 'BUILD_ATTEMPT_NOT_FOUND');

    const artifactRows = await tx.$queryRaw<ArtifactLockRow[]>(Prisma.sql`
      SELECT id::text AS id, "executionId"::text AS "executionId", "buildAttemptId"::text AS "buildAttemptId",
             version, "objectKey", "manifestKey", language, platform, "abiProfile",
             "toolchainDigest", "runtimeDigest", lifecycle::text AS lifecycle
      FROM "execution_artifacts"
      WHERE "buildAttemptId" = ${attempt.id}::uuid
        AND "executionId" = ${executionId}::uuid
      FOR SHARE
    `);
    const artifact = artifactRows[0];
    if (!artifact) fail(status.FAILED_PRECONDITION, 'BUILD_ARTIFACT_SNAPSHOT_MISSING');

    const replay = replayDispositionForAttempt(outcomeRow, eventId, outcomeDigest, artifact.lifecycle, job.status);
    if (replay) return { mode: 'DONE' as const, response: replay };

    try {
      await validateLockedBuildLease(tx, settings, rows, {
        workerId: conn.workerId, workerBootId: conn.bootId, generation, leaseId, token: request.leaseToken,
      });
    } catch (error) {
      if (error instanceof BuildRpcError && isLeaseBusinessRejection(error.safeCode)) {
        return {
          mode: 'DONE' as const,
          response: {
            disposition: error.safeCode.includes('STALE') || error.safeCode.includes('GENERATION') ? 'STALE_EPOCH' : 'REJECTED',
            artifactLifecycle: artifact.lifecycle,
            buildJobStatus: job.status,
            safeErrorCode: error.safeCode,
          },
        };
      }
      throw error;
    }

    if (reportedStatus === 'SUCCEEDED' && !await tx.hostLaunchGrant.findFirst({
      where: { buildAttemptId: attemptId, generation, status: 'CONSUMED' }, select: { id: true },
    })) fail(status.FAILED_PRECONDITION, 'BUILD_SUCCESS_REQUIRES_CONSUMED_GRANT');

    assertArtifactBinding(artifact, reportedStatus, {
      artifactId: reportedArtifactId,
      artifactVersion: reportedArtifactVersion,
      objectKey: reportedObjectKey,
      manifestKey: reportedManifestKey,
    });

    if (artifact.lifecycle !== 'BUILDING') {
      return {
        mode: 'DONE' as const,
        response: {
          disposition: 'REJECTED' as const,
          artifactLifecycle: artifact.lifecycle,
          buildJobStatus: job.status,
          safeErrorCode: 'BUILD_ARTIFACT_NOT_BUILDING',
        },
      };
    }

    return {
      mode: 'PROCEED' as const,
      expectedArtifact: {
        executionId,
        buildJobId,
        buildAttemptId: artifact.buildAttemptId,
        fencingGeneration: generation.toString(),
        artifactId: artifact.id,
        artifactVersion: artifact.version,
        objectKey: artifact.objectKey,
        manifestKey: artifact.manifestKey,
        language: artifact.language,
        platform: artifact.platform,
        abiProfile: artifact.abiProfile,
        toolchainDigest: artifact.toolchainDigest,
        runtimeDigest: artifact.runtimeDigest,
        ...(reportedSha256 ? { reportedChecksumHex: reportedSha256.toString('hex') } : {}),
        ...(reportedSizeBytes !== undefined ? { reportedSizeBytes: Number(reportedSizeBytes) } : {}),
        expectedCompletionEventId: eventId,
      },
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

  if (preflight.mode === 'DONE') return preflight.response;

  let verification: Awaited<ReturnType<ArtifactStorageService['verifyUploadedArtifact']>> | undefined;
  if (reportedStatus === 'SUCCEEDED') {
    const artifactStorage = settings.artifactStorage;
    if (!artifactStorage || !artifactStorage.isEnabled()) {
      return fail(status.FAILED_PRECONDITION, 'ARTIFACT_STORAGE_DISABLED');
    }
    try {
      verification = await artifactStorage.verifyUploadedArtifact(preflight.expectedArtifact);
    } catch {
      console.error(JSON.stringify({ level: 'error', event: 'artifact_verify_unavailable', requestId, attemptId }));
      fail(status.UNAVAILABLE, 'ARTIFACT_STORAGE_UNAVAILABLE');
    }
  }

  try {
    const committed = await db.$transaction(async tx => {
      await authWorker(tx, peer, conn, settings);
      const rows = await loadClaimRows(tx, { executionId, buildJobId, attemptId });
      const { parent, job, attempt } = rows;
      if (parent.id !== executionId || job.id !== buildJobId || job.executionId !== executionId
        || attempt.id !== attemptId || attempt.buildJobId !== buildJobId || attempt.generation !== generation) {
        return { disposition: 'STALE_EPOCH' as const, artifactLifecycle: '', buildJobStatus: job.status, safeErrorCode: 'STALE_BUILD_ATTEMPT' };
      }
      if (attempt.workerId !== conn.workerId || attempt.workerBootId !== conn.bootId || attempt.leaseId !== leaseId) {
        fail(status.PERMISSION_DENIED, 'BUILD_LEASE_IDENTITY_MISMATCH');
      }
      assertToken(settings, attempt, request.leaseToken);

      const outcomeRows = await tx.$queryRaw<AttemptOutcomeRow[]>(Prisma.sql`
        SELECT "outcomeEventId", "outcomeDigest"
        FROM "build_attempts"
        WHERE id = ${attempt.id}::uuid
      `);
      const outcomeRow = outcomeRows[0];
      if (!outcomeRow) fail(status.NOT_FOUND, 'BUILD_ATTEMPT_NOT_FOUND');

      const artifactRows = await tx.$queryRaw<ArtifactLockRow[]>(Prisma.sql`
        SELECT id::text AS id, "executionId"::text AS "executionId", "buildAttemptId"::text AS "buildAttemptId",
               version, "objectKey", "manifestKey", language, platform, "abiProfile",
               "toolchainDigest", "runtimeDigest", lifecycle::text AS lifecycle
        FROM "execution_artifacts"
        WHERE "buildAttemptId" = ${attempt.id}::uuid
          AND "executionId" = ${executionId}::uuid
        FOR UPDATE
      `);
      const artifact = artifactRows[0];
      if (!artifact) fail(status.FAILED_PRECONDITION, 'BUILD_ARTIFACT_SNAPSHOT_MISSING');

      const replay = replayDispositionForAttempt(outcomeRow, eventId, outcomeDigest, artifact.lifecycle, job.status);
      if (replay) return replay;

      try {
        await validateLockedBuildLease(tx, settings, rows, {
          workerId: conn.workerId, workerBootId: conn.bootId, generation, leaseId, token: request.leaseToken,
        });
      } catch (error) {
        if (error instanceof BuildRpcError && isLeaseBusinessRejection(error.safeCode)) {
          return {
            disposition: error.safeCode.includes('STALE') || error.safeCode.includes('GENERATION') ? 'STALE_EPOCH' as const : 'REJECTED' as const,
            artifactLifecycle: artifact.lifecycle,
            buildJobStatus: job.status,
            safeErrorCode: error.safeCode,
          };
        }
        throw error;
      }

      if (artifact.lifecycle !== 'BUILDING') {
        return {
          disposition: 'REJECTED' as const,
          artifactLifecycle: artifact.lifecycle,
          buildJobStatus: job.status,
          safeErrorCode: 'BUILD_ARTIFACT_NOT_BUILDING',
        };
      }

      const clock = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
      const now = clock[0]!.now;

      if (reportedStatus === 'SUCCEEDED' && verification?.ok) {
        const updatedArtifacts = await tx.$executeRaw(Prisma.sql`
          UPDATE "execution_artifacts"
          SET lifecycle = 'READY'::"ArtifactLifecycle",
              "sizeBytes" = ${BigInt(verification.sizeBytes)},
              "checksumSha256" = ${verification.checksumSha256},
              "readyAt" = ${now},
              "quarantineCause" = NULL,
              "versionGuard" = "versionGuard" + 1
          WHERE id = ${artifact.id}::uuid
            AND lifecycle = 'BUILDING'::"ArtifactLifecycle"
        `);
        if (updatedArtifacts !== 1) fail(status.ABORTED, 'BUILD_ARTIFACT_STATE_CHANGED');

        await tx.$executeRaw(Prisma.sql`
          UPDATE "build_attempts"
          SET outcome = 'SUCCEEDED',
              "outcomeEventId" = ${eventId},
              "outcomeDigest" = ${outcomeDigest},
              "completedAt" = ${now},
              version = version + 1
          WHERE id = ${attempt.id}::uuid
            AND "outcomeEventId" IS NULL
        `);

        await tx.$executeRaw(Prisma.sql`
          UPDATE "build_jobs"
          SET status = 'SUCCEEDED'::"BuildJobStatus",
              "selectedArtifactId" = ${artifact.id}::uuid,
              "failureKind" = NULL,
              "failureCode" = NULL,
              "completedAt" = ${now},
              version = version + 1
          WHERE id = ${job.id}::uuid
            AND "currentAttemptId" = ${attempt.id}::uuid
            AND "currentGeneration" = ${generation}
        `);

        return { disposition: 'ACCEPTED' as const, artifactLifecycle: 'READY', buildJobStatus: 'SUCCEEDED', safeErrorCode: '' };
      }

      const failure = reportedStatus === 'SUCCEEDED'
        ? {
            attemptOutcome: 'SYSTEM_ERROR',
            failureKind: 'SYSTEM_ERROR' as FailureKindDb,
            failureCode: verification && !verification.ok ? verification.code : 'ARTIFACT_INTEGRITY_ERROR',
          }
        : failureMappingForStatus(reportedStatus, reportedFailureCode);

      await tx.$executeRaw(Prisma.sql`
        UPDATE "execution_artifacts"
        SET lifecycle = 'FAILED'::"ArtifactLifecycle",
            "quarantineCause" = ${failure.failureCode},
            "versionGuard" = "versionGuard" + 1
        WHERE id = ${artifact.id}::uuid
          AND lifecycle = 'BUILDING'::"ArtifactLifecycle"
      `);

      await tx.$executeRaw(Prisma.sql`
        UPDATE "build_attempts"
        SET outcome = ${failure.attemptOutcome},
            "outcomeEventId" = ${eventId},
            "outcomeDigest" = ${outcomeDigest},
            "completedAt" = ${now},
            version = version + 1
        WHERE id = ${attempt.id}::uuid
          AND "outcomeEventId" IS NULL
      `);

      await tx.$executeRaw(Prisma.sql`
        UPDATE "build_jobs"
        SET status = 'FAILED'::"BuildJobStatus",
            "failureKind" = ${failure.failureKind}::"BuildFailureKind",
            "failureCode" = ${failure.failureCode},
            "completedAt" = ${now},
            version = version + 1
        WHERE id = ${job.id}::uuid
          AND "currentAttemptId" = ${attempt.id}::uuid
          AND "currentGeneration" = ${generation}
      `);

      return { disposition: 'ACCEPTED' as const, artifactLifecycle: 'FAILED', buildJobStatus: 'FAILED', safeErrorCode: failure.failureCode };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

    console.log(JSON.stringify({
      level: 'info',
      event: 'build_result_reported',
      requestId,
      eventId,
      attemptId,
      disposition: committed.disposition,
      artifactLifecycle: committed.artifactLifecycle,
      buildJobStatus: committed.buildJobStatus,
      safeErrorCode: committed.safeErrorCode,
      hostRunId,
      hostArtifactDisposition,
    }));
    return committed;
  } catch (error) {
    if (error instanceof BuildRpcError) throw error;
    console.error(JSON.stringify({ level: 'error', event: 'build_result_report_failed', requestId, attemptId }));
    fail(status.INTERNAL, 'BUILD_RESULT_REPORT_TRANSACTION_FAILED');
  }
}

export function unaryBuildHandler(
  operation: (request: unknown, call: Parameters<typeof authenticatedCertificate>[0], settings: BuildControlSettings) => Promise<unknown>,
  settings: BuildControlSettings,
) {
  return (call: Parameters<typeof authenticatedCertificate>[0] & { request: unknown }, callback: (error: Error | null, value?: unknown) => void): void => {
    void operation(call.request, call, settings).then(value => callback(null, value)).catch(error => {
      if (error instanceof BuildRpcError) callback(Object.assign(new Error(error.message), { code: error.grpcCode }));
      else callback(Object.assign(new Error('Internal worker request failure'), { code: status.INTERNAL }));
    });
  };
}
