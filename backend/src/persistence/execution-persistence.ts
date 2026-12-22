import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { PrismaClient } from '@prisma/client';

export type ExecutionTx = Prisma.TransactionClient;
export type ParentStatusValue = 'CREATED' | 'BUILDING' | 'DISPATCHING' | 'RUNNING' | 'FINALIZING' | 'STOPPING' | 'COMPLETED' | 'CANCELLED' | 'EXPIRED' | 'INTERRUPTED' | 'SYSTEM_ERROR';
export type ParentGate = {
  id: string;
  userId: string;
  status: ParentStatusValue;
  gateClosedAt: Date | null;
  closeCause: string | null;
  cancellationId: string | null;
  cancelGeneration: bigint;
  version: bigint;
  deadlineAt: Date;
  deadlineElapsed: boolean;
};

export class ExecutionPersistenceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ExecutionPersistenceError';
  }
}

export type BuildJobLock = {
  id: string;
  executionId: string;
  status: string;
  profile: string;
  currentAttemptId: string | null;
  currentGeneration: bigint;
  retryBudget: number;
  retryPolicy: unknown;
  nextEligibleAt: Date | null;
  deadlineAt: Date;
  version: bigint;
};

export type BuildAttemptLock = {
  id: string;
  buildJobId: string;
  generation: bigint;
  outcome: string | null;
  workerId: string | null;
  workerBootId: string | null;
  runtimeIdentity: string | null;
  claimRequestId: string | null;
  claimDigest: Uint8Array | null;
  claimIdempotencyDigest: Uint8Array | null;
  leaseId: string | null;
  leaseTokenDigest: Uint8Array | null;
  leaseTokenKeyVersion: string | null;
  renewalSequence: bigint;
  renewalDigest: Uint8Array | null;
  leaseUntil: Date | null;
  launchGrantedAt: Date | null;
  fencedAt: Date | null;
  settlementStatus: string;
  currentReservationId: string | null;
  version: bigint;
  startedAt: Date | null;
};

export type BuildReservationLock = {
  id: string;
  executionId: string;
  userId: string;
  pool: string;
  profile: string;
  workerId: string | null;
  buildAttemptId: string | null;
  generation: bigint;
  resourceVector: unknown;
  status: string;
  dispatchExpiresAt: Date | null;
  claimedAt: Date | null;
  releasedAt: Date | null;
};

export type RequestReplayDisposition = 'NEW' | 'REPLAY' | 'CONFLICT';

/** Pure validation shared by interactive and future Host Agent transaction callers. */
export function validateParentGateSnapshot(
  parent: ParentGate,
  allowedStatuses?: readonly ParentStatusValue[],
): void {
  if (parent.gateClosedAt !== null || parent.status === 'STOPPING'
    || ['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'].includes(parent.status)) {
    throw new ExecutionPersistenceError('EXECUTION_GATE_CLOSED');
  }
  if (parent.deadlineElapsed) throw new ExecutionPersistenceError('EXECUTION_DEADLINE_ELAPSED');
  if (allowedStatuses && !allowedStatuses.includes(parent.status)) {
    throw new ExecutionPersistenceError('EXECUTION_STATE_NOT_AUTHORIZABLE');
  }
}

export function validateBuildJobIdentity(parent: ParentGate, job: BuildJobLock, buildJobId: string): void {
  if (job.id !== buildJobId || job.executionId !== parent.id) {
    throw new ExecutionPersistenceError('BUILD_JOB_IDENTITY_MISMATCH');
  }
}

export function validateBuildAttemptIdentity(
  parent: ParentGate,
  job: BuildJobLock,
  attempt: BuildAttemptLock,
  attemptId: string,
): void {
  if (job.executionId !== parent.id || attempt.id !== attemptId || attempt.buildJobId !== job.id) {
    throw new ExecutionPersistenceError('BUILD_ATTEMPT_IDENTITY_MISMATCH');
  }
}

export function isCurrentBuildAttempt(
  parent: ParentGate,
  job: BuildJobLock,
  attempt: BuildAttemptLock,
  generation: bigint,
): boolean {
  validateBuildAttemptIdentity(parent, job, attempt, attempt.id);
  return job.currentAttemptId === attempt.id
    && job.currentGeneration === attempt.generation
    && generation === attempt.generation;
}

export function validateBuildReservationSnapshot(
  reservation: BuildReservationLock,
  input: {
    parent: ParentGate;
    attempt: BuildAttemptLock;
    workerId: string;
    profile: string;
    allowedStatuses: readonly ('RESERVED' | 'CLAIMED')[];
    now: Date;
  },
): void {
  const { parent, attempt, workerId, profile, allowedStatuses, now } = input;
  if (reservation.executionId !== parent.id || reservation.userId !== parent.userId
    || reservation.pool !== 'BUILD' || reservation.profile !== profile
    || reservation.buildAttemptId !== attempt.id || reservation.generation !== attempt.generation
    || (attempt.currentReservationId !== null && reservation.id !== attempt.currentReservationId)) {
    throw new ExecutionPersistenceError('BUILD_RESERVATION_IDENTITY_MISMATCH');
  }
  if (!allowedStatuses.includes(reservation.status as 'RESERVED' | 'CLAIMED') || reservation.releasedAt !== null) {
    throw new ExecutionPersistenceError('BUILD_RESERVATION_NOT_ACTIVE');
  }
  if (reservation.workerId !== null && reservation.workerId !== workerId) {
    throw new ExecutionPersistenceError('BUILD_RESERVATION_WORKER_MISMATCH');
  }
  if (reservation.status === 'CLAIMED' && (reservation.workerId !== workerId || reservation.claimedAt === null)) {
    throw new ExecutionPersistenceError('BUILD_RESERVATION_CLAIM_INCONSISTENT');
  }
  if (reservation.status === 'RESERVED' && reservation.dispatchExpiresAt !== null
    && reservation.dispatchExpiresAt <= now) {
    throw new ExecutionPersistenceError('BUILD_RESERVATION_EXPIRED');
  }
  if (attempt.fencedAt !== null || attempt.settlementStatus !== 'PENDING') {
    throw new ExecutionPersistenceError('BUILD_ATTEMPT_NOT_MUTABLE');
  }
}

/** Request identity is a pair: a valid digest is mandatory and conflicting reuse is never a replay. */
export function requestReplayDisposition(input: {
  storedRequestId: string | null;
  storedDigest: Uint8Array | null;
  requestId: string;
  requestDigest: Uint8Array;
}): RequestReplayDisposition {
  if (typeof input.requestId !== 'string' || !input.requestId.trim()
    || !(input.requestDigest instanceof Uint8Array) || input.requestDigest.byteLength !== 32) {
    throw new ExecutionPersistenceError('REQUEST_IDENTITY_INVALID');
  }
  const hasStoredId = input.storedRequestId !== null;
  const hasStoredDigest = input.storedDigest !== null;
  if (hasStoredId !== hasStoredDigest) throw new ExecutionPersistenceError('STORED_REQUEST_IDENTITY_INCONSISTENT');
  if (hasStoredId && (typeof input.storedRequestId !== 'string' || !input.storedRequestId.trim()
    || !(input.storedDigest instanceof Uint8Array) || input.storedDigest.byteLength !== 32)) {
    throw new ExecutionPersistenceError('STORED_REQUEST_IDENTITY_INCONSISTENT');
  }
  if (!hasStoredId) return 'NEW';
  if (input.storedRequestId === input.requestId
    && Buffer.from(input.storedDigest!).equals(Buffer.from(input.requestDigest))) return 'REPLAY';
  return 'CONFLICT';
}

/** Every helper below is intended to run inside one database transaction. */
export async function withExecutionTransaction<T>(
  prisma: PrismaClient,
  work: (tx: ExecutionTx) => Promise<T>,
  maxRetries = 3,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // Explicit row locks/CAS enforce the approved order; READ COMMITTED lets a
      // waiter observe the winner's committed version instead of aborting needlessly.
      return await prisma.$transaction(work, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    } catch (error) {
      const prismaCode = (error as { code?: string }).code;
      const databaseCode = (error as { meta?: { code?: string } }).meta?.code;
      const retryable = prismaCode === 'P2034' || databaseCode === '40001' || databaseCode === '40P01';
      if (!retryable || attempt >= maxRetries) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(20 * 2 ** attempt, 200)));
    }
  }
}

/** Parent is the first business lock after an optional request receipt / worker owner guard. */
export async function lockParentGate(
  tx: ExecutionTx,
  executionId: string,
  mode: 'SHARE' | 'UPDATE' = 'UPDATE',
): Promise<ParentGate> {
  const rows = mode === 'SHARE'
    ? await tx.$queryRaw<ParentGate[]>(Prisma.sql`
        SELECT id, "userId", status::text AS status, "gateClosedAt", "closeCause", "cancellationId", "cancelGeneration", version, "deadlineAt",
               "deadlineAt" <= clock_timestamp() AS "deadlineElapsed"
        FROM interactive_executions WHERE id = ${executionId}::uuid FOR SHARE`)
    : await tx.$queryRaw<ParentGate[]>(Prisma.sql`
        SELECT id, "userId", status::text AS status, "gateClosedAt", "closeCause", "cancellationId", "cancelGeneration", version, "deadlineAt",
               "deadlineAt" <= clock_timestamp() AS "deadlineElapsed"
        FROM interactive_executions WHERE id = ${executionId}::uuid FOR UPDATE`);
  const parent = rows[0];
  if (!parent) throw new ExecutionPersistenceError('EXECUTION_NOT_FOUND');
  return parent;
}

export async function assertParentGateOpen(
  tx: ExecutionTx,
  executionId: string,
  mode: 'SHARE' | 'UPDATE' = 'SHARE',
  allowedStatuses?: readonly ParentStatusValue[],
): Promise<ParentGate> {
  const parent = await lockParentGate(tx, executionId, mode);
  validateParentGateSnapshot(parent, allowedStatuses);
  return parent;
}

/** Lock the child only after its Parent is already locked by the same transaction. */
export async function lockBuildJob(
  tx: ExecutionTx,
  parent: ParentGate,
  buildJobId: string,
  mode: 'SHARE' | 'UPDATE' = 'UPDATE',
): Promise<BuildJobLock> {
  const rows = mode === 'SHARE'
    ? await tx.$queryRaw<BuildJobLock[]>(Prisma.sql`
        SELECT id, "executionId", status::text AS status, profile, "currentAttemptId", "currentGeneration",
          "retryBudget", "retryPolicy", "nextEligibleAt", "deadlineAt", version
        FROM "build_jobs" WHERE id = ${buildJobId}::uuid FOR SHARE`)
    : await tx.$queryRaw<BuildJobLock[]>(Prisma.sql`
        SELECT id, "executionId", status::text AS status, profile, "currentAttemptId", "currentGeneration",
          "retryBudget", "retryPolicy", "nextEligibleAt", "deadlineAt", version
        FROM "build_jobs" WHERE id = ${buildJobId}::uuid FOR UPDATE`);
  const job = rows[0];
  if (!job) throw new ExecutionPersistenceError('BUILD_JOB_NOT_FOUND');
  validateBuildJobIdentity(parent, job, buildJobId);
  return job;
}

/** Lock the attempt after its Parent and BuildJob; never trust its ID in isolation. */
export async function lockBuildAttempt(
  tx: ExecutionTx,
  parent: ParentGate,
  job: BuildJobLock,
  attemptId: string,
  mode: 'SHARE' | 'UPDATE' = 'UPDATE',
): Promise<BuildAttemptLock> {
  const query = mode === 'SHARE'
    ? Prisma.sql`
        SELECT id, "buildJobId", generation, outcome, "workerId", "workerBootId", "runtimeIdentity", "claimRequestId",
          "claimDigest", "claimIdempotencyDigest", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion",
          "renewalSequence", "renewalDigest", "leaseUntil", "launchGrantedAt", "fencedAt",
          "settlementStatus"::text AS "settlementStatus", "currentReservationId", version, "startedAt"
        FROM "build_attempts" WHERE id = ${attemptId}::uuid FOR SHARE`
    : Prisma.sql`
        SELECT id, "buildJobId", generation, outcome, "workerId", "workerBootId", "runtimeIdentity", "claimRequestId",
          "claimDigest", "claimIdempotencyDigest", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion",
          "renewalSequence", "renewalDigest", "leaseUntil", "launchGrantedAt", "fencedAt",
          "settlementStatus"::text AS "settlementStatus", "currentReservationId", version, "startedAt"
        FROM "build_attempts" WHERE id = ${attemptId}::uuid FOR UPDATE`;
  const rows = await tx.$queryRaw<BuildAttemptLock[]>(query);
  const attempt = rows[0];
  if (!attempt) throw new ExecutionPersistenceError('BUILD_ATTEMPT_NOT_FOUND');
  validateBuildAttemptIdentity(parent, job, attempt, attemptId);
  return attempt;
}

/** Validate that the locked BuildAttempt is still the BuildJob's current generation. */
export function assertCurrentBuildAttempt(
  parent: ParentGate,
  job: BuildJobLock,
  attempt: BuildAttemptLock,
  generation: bigint,
): void {
  if (!isCurrentBuildAttempt(parent, job, attempt, generation)) {
    throw new ExecutionPersistenceError('STALE_ATTEMPT_GENERATION');
  }
}

/** Lock the reservation only after Parent → BuildJob → BuildAttempt. */
export async function lockBuildReservation(
  tx: ExecutionTx,
  parent: ParentGate,
  job: BuildJobLock,
  attempt: BuildAttemptLock,
  input: {
    workerId: string;
    profile: string;
    allowedStatuses: readonly ('RESERVED' | 'CLAIMED')[];
    reservationId?: string;
    allowMissing?: boolean;
  },
): Promise<BuildReservationLock | null> {
  if (job.executionId !== parent.id || attempt.buildJobId !== job.id) {
    throw new ExecutionPersistenceError('BUILD_RESERVATION_SCOPE_MISMATCH');
  }
  const rows = input.reservationId
    ? await tx.$queryRaw<BuildReservationLock[]>(Prisma.sql`
        SELECT id, "executionId", "userId", pool::text AS pool, profile, "workerId", "buildAttemptId", generation,
          "resourceVector", status::text AS status, "dispatchExpiresAt", "claimedAt", "releasedAt"
        FROM "execution_reservations" WHERE id = ${input.reservationId}::uuid FOR UPDATE`)
    : await tx.$queryRaw<BuildReservationLock[]>(Prisma.sql`
        SELECT id, "executionId", "userId", pool::text AS pool, profile, "workerId", "buildAttemptId", generation,
          "resourceVector", status::text AS status, "dispatchExpiresAt", "claimedAt", "releasedAt"
        FROM "execution_reservations" WHERE "buildAttemptId" = ${attempt.id}::uuid
          AND status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
        ORDER BY "createdAt", id FOR UPDATE`);
  if (rows.length === 0 && input.allowMissing) return null;
  if (rows.length !== 1) {
    throw new ExecutionPersistenceError(rows.length === 0 ? 'BUILD_RESERVATION_NOT_FOUND' : 'BUILD_RESERVATION_AMBIGUOUS');
  }
  const reservation = rows[0]!;
  const clock = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
  validateBuildReservationSnapshot(reservation, {
    parent,
    attempt,
    workerId: input.workerId,
    profile: input.profile,
    allowedStatuses: input.allowedStatuses,
    now: clock[0]!.now,
  });
  return reservation;
}

const parentTransitions: Record<ParentStatusValue, readonly ParentStatusValue[]> = {
  CREATED: ['BUILDING'],
  BUILDING: ['DISPATCHING', 'FINALIZING'],
  DISPATCHING: ['RUNNING', 'FINALIZING'],
  RUNNING: ['FINALIZING'],
  FINALIZING: [],
  STOPPING: [],
  COMPLETED: [],
  CANCELLED: [],
  EXPIRED: [],
  INTERRUPTED: [],
  SYSTEM_ERROR: [],
};

/** Compare-and-set: callers must already hold the Parent gate lock. */
export async function compareAndSetParent(
  tx: ExecutionTx,
  input: { executionId: string; expectedVersion: bigint; expectedStatus: ParentStatusValue; nextStatus: ParentStatusValue },
): Promise<boolean> {
  if (['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'].includes(input.nextStatus)) {
    throw new Error('TERMINAL_PARENT_REQUIRES_FINALIZATION');
  }
  if (!parentTransitions[input.expectedStatus].includes(input.nextStatus)) throw new Error('INVALID_PARENT_TRANSITION');
  const updated = await tx.$executeRaw(Prisma.sql`
    UPDATE interactive_executions
    SET status = ${input.nextStatus}::"ParentStatus",
        version = version + 1
    WHERE id = ${input.executionId}::uuid
      AND version = ${input.expectedVersion}
      AND status = ${input.expectedStatus}::"ParentStatus"
      AND "gateClosedAt" IS NULL
      AND "deadlineAt" > clock_timestamp()`);
  return updated === 1;
}

/** First committed Stop/deadline/failure cause atomically closes admission and persists cancellation intent. */
export async function closeParentGate(
  tx: ExecutionTx,
  input: {
    executionId: string;
    cancellationId: string;
    requestedCause: 'USER_STOP' | 'SYSTEM_FAILURE';
    eventId: string;
  },
): Promise<{ closed: boolean; gate: ParentGate }> {
  const parent = await lockParentGate(tx, input.executionId, 'UPDATE');
  if (parent.gateClosedAt !== null) {
    if (parent.cancellationId === input.cancellationId) return { closed: false, gate: parent };
    throw new Error('EXECUTION_GATE_ALREADY_CLOSED');
  }
  if (['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'].includes(parent.status)) {
    throw new Error('PARENT_ALREADY_TERMINAL');
  }
  if (!['CREATED', 'BUILDING', 'DISPATCHING', 'RUNNING', 'FINALIZING'].includes(parent.status)) {
    throw new Error('PARENT_CANNOT_CLOSE_FROM_CURRENT_STATE');
  }
  // Evaluate against the database clock while holding the Parent row lock. If the deadline
  // has already elapsed, it wins this close attempt; an earlier committed close keeps its cause.
  const updated = await tx.$queryRaw<Array<ParentGate>>(Prisma.sql`
    UPDATE interactive_executions
    SET status = 'STOPPING', "gateClosedAt" = clock_timestamp(),
        "closeCause" = CASE WHEN "deadlineAt" <= clock_timestamp() THEN 'PARENT_DEADLINE' ELSE ${input.requestedCause} END,
        "cancellationId" = ${input.cancellationId}, "cancelGeneration" = "cancelGeneration" + 1,
        version = version + 1
    WHERE id = ${input.executionId}::uuid AND version = ${parent.version} AND "gateClosedAt" IS NULL
      AND status = ${parent.status}::"ParentStatus"
    RETURNING id, "userId", status::text AS status, "gateClosedAt", "closeCause", "cancellationId", "cancelGeneration", version, "deadlineAt",
              "deadlineAt" <= clock_timestamp() AS "deadlineElapsed"`);
  const closedGate = updated[0];
  if (!closedGate) return { closed: false, gate: await lockParentGate(tx, input.executionId, 'SHARE') };
  await enqueueExecutionOutbox(tx, {
    eventId: input.eventId,
    eventType: 'PARENT_CANCELLATION_REQUESTED',
    eventVersion: 1,
    executionId: input.executionId,
    aggregateId: input.executionId,
    payload: { cancellationId: input.cancellationId, closeCause: closedGate.closeCause, cancelGeneration: closedGate.cancelGeneration.toString() },
  });
  // TASK 62.2-7: Transition active HostLaunchGrant rows and enqueue durable CANCEL_BUILD commands
  // strictly after Parent lock (Parent -> HostLaunchGrant -> HostAgentCommand), never touching WorkerRegistration.
  const activeGrants = await tx.$queryRaw<Array<{
    id: string;
    hostId: string;
    executionId: string;
    buildJobId: string;
    buildAttemptId: string;
    generation: bigint;
  }>>(Prisma.sql`
    SELECT id, "hostId", "executionId", "buildJobId", "buildAttemptId", generation
    FROM host_launch_grants
    WHERE "executionId" = ${input.executionId}::uuid
      AND status IN ('ISSUED'::"HostLaunchGrantStatus", 'CONSUMED'::"HostLaunchGrantStatus")
    ORDER BY id ASC
    FOR UPDATE`);
  if (activeGrants.length > 0) {
    const cancelReason =
      closedGate.closeCause === 'PARENT_DEADLINE'
        ? 'PARENT_DEADLINE'
        : closedGate.closeCause === 'USER_STOP'
          ? 'USER_STOP'
          : 'RECOVERY';
    for (const grant of activeGrants) {
      await tx.$executeRaw(Prisma.sql`
        UPDATE host_launch_grants
        SET status = 'CANCEL_REQUESTED'::"HostLaunchGrantStatus",
            "cancelRequestedAt" = COALESCE("cancelRequestedAt", clock_timestamp()),
            "stateVersion" = "stateVersion" + 1,
            "updatedAt" = clock_timestamp()
        WHERE id = ${grant.id}::uuid
          AND status IN ('ISSUED'::"HostLaunchGrantStatus", 'CONSUMED'::"HostLaunchGrantStatus")`);
      const commandCancellationId = `${input.cancellationId}:${grant.id}`;
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO host_agent_commands (
          "commandId", "hostId", "executionId", "buildJobId", "buildAttemptId",
          generation, "grantId", "commandType", "cancellationId", "cancellationReason",
          status, "deliveryCount", "stateVersion", "createdAt", "updatedAt"
        ) VALUES (
          ${randomUUID()}::uuid, ${grant.hostId}, ${grant.executionId}::uuid,
          ${grant.buildJobId}::uuid, ${grant.buildAttemptId}::uuid,
          ${grant.generation}, ${grant.id}::uuid,
          'CANCEL_BUILD'::"HostAgentCommandType",
          ${commandCancellationId},
          ${cancelReason}::"HostAgentCancellationReason",
          'AVAILABLE'::"HostAgentCommandStatus",
          0, 0, clock_timestamp(), clock_timestamp()
        )
        ON CONFLICT ("hostId", "cancellationId") DO NOTHING`);
    }
  }
  return { closed: true, gate: closedGate };
}

export async function assertCurrentAttempt(
  tx: ExecutionTx,
  input: { table: 'build_attempts' | 'interactive_attempts' | 'checker_task_attempts'; id: string; generation: bigint; logicalId: string; logicalColumn: 'buildJobId' | 'sessionId' | 'taskId'; logicalTable: 'build_jobs' | 'interactive_sessions' | 'checker_tasks' },
): Promise<void> {
  // Table/column identifiers are closed unions, never request values. Acquire logical
  // work before the attempt to preserve the approved lock order.
  const logicalRows = await tx.$queryRaw<Array<{ currentAttemptId: string | null; currentGeneration: bigint }>>(Prisma.sql`
    SELECT "currentAttemptId", "currentGeneration" FROM ${Prisma.raw(input.logicalTable)}
    WHERE id = ${input.logicalId}::uuid FOR UPDATE`);
  const logical = logicalRows[0];
  if (!logical || logical.currentAttemptId !== input.id || logical.currentGeneration !== input.generation) {
    throw new Error('STALE_ATTEMPT_GENERATION');
  }
  const attemptRows = await tx.$queryRaw<Array<{ id: string; generation: bigint; fencedAt: Date | null; settlementStatus: string }>>(Prisma.sql`
    SELECT id, generation, "fencedAt", "settlementStatus"::text AS "settlementStatus" FROM ${Prisma.raw(input.table)}
    WHERE id = ${input.id}::uuid AND "${Prisma.raw(input.logicalColumn)}" = ${input.logicalId}::uuid
      AND generation = ${input.generation} FOR UPDATE`);
  const attempt = attemptRows[0];
  if (!attempt) throw new Error('STALE_ATTEMPT_GENERATION');
  if (attempt.fencedAt !== null) throw new Error('ATTEMPT_FENCED');
  if (attempt.settlementStatus !== 'PENDING') throw new Error('ATTEMPT_NOT_BUSINESS_MUTABLE');
}

/** Historical reconciliation may inspect old generations, but never grants business mutation authority. */
export async function assertAttemptForSettlementReconciliation(
  tx: ExecutionTx,
  input: { table: 'build_attempts' | 'interactive_attempts' | 'checker_task_attempts'; id: string; generation: bigint; logicalId: string; logicalColumn: 'buildJobId' | 'sessionId' | 'taskId' },
): Promise<{ generation: bigint; runtimeIdentity: string | null; fencedAt: Date | null; settlementStatus: string; launchGrantedAt: Date | null }> {
  const rows = await tx.$queryRaw<Array<{ id: string; generation: bigint; logicalId: string; runtimeIdentity: string | null; fencedAt: Date | null; settlementStatus: string; launchGrantedAt: Date | null }>>(Prisma.sql`
    SELECT id, generation, "${Prisma.raw(input.logicalColumn)}" AS "logicalId", "runtimeIdentity", "fencedAt",
           "settlementStatus"::text AS "settlementStatus", "launchGrantedAt"
    FROM ${Prisma.raw(input.table)} WHERE id = ${input.id}::uuid FOR UPDATE`);
  const attempt = rows[0];
  if (!attempt || attempt.logicalId !== input.logicalId || attempt.generation !== input.generation) {
    throw new Error('ATTEMPT_IDENTITY_MISMATCH');
  }
  return attempt;
}

/** Stable inbox identity is committed with the state change and outbox rows by the caller. */
export async function acceptInboxEvent(
  tx: ExecutionTx,
  input: { consumer: string; eventId: string; digest: Uint8Array; disposition: 'APPLIED' | 'REJECTED' | 'STALE' | 'QUARANTINED'; aggregateId: string; aggregateVersion?: bigint },
): Promise<'INSERTED' | 'DUPLICATE' | 'DIGEST_CONFLICT'> {
  const created = await tx.executionInbox.createMany({
    data: [{ ...input, digest: new Uint8Array(input.digest) }],
    skipDuplicates: true,
  });
  if (created.count === 1) return 'INSERTED';
  const existing = await tx.executionInbox.findUnique({
    where: { consumer_eventId: { consumer: input.consumer, eventId: input.eventId } },
  });
  if (!existing) throw new Error('INBOX_CONFLICT_WITHOUT_DURABLE_ROW');
  if (Buffer.from(existing.digest).equals(Buffer.from(input.digest))) return 'DUPLICATE';
  await tx.executionInboxConflict.createMany({
    data: [{
      consumer: input.consumer,
      eventId: input.eventId,
      originalDigest: new Uint8Array(existing.digest),
      conflictingDigest: new Uint8Array(input.digest),
      aggregateId: input.aggregateId,
    }],
    skipDuplicates: true,
  });
  return 'DIGEST_CONFLICT';
}

/** Receipt insertion is the first admission lock; same digest replays the original route/resource. */
export async function acceptRequestReceipt(
  tx: ExecutionTx,
  input: { ownerId: string; requestType: 'PLAYGROUND' | 'PROBLEM_TRIAL' | 'PROBLEM_SUBMIT'; idempotencyKey: string; requestDigest: Uint8Array; protocol: 'LEGACY' | 'CANONICAL'; acceptedResourceId: string },
): Promise<{ kind: 'INSERTED' | 'REPLAY' | 'CONFLICT'; acceptedResourceId?: string; protocol?: 'LEGACY' | 'CANONICAL' }> {
  const created = await tx.executionRequestReceipt.createMany({
    data: [{ ...input, requestDigest: new Uint8Array(input.requestDigest) }],
    skipDuplicates: true,
  });
  if (created.count === 1) return { kind: 'INSERTED', acceptedResourceId: input.acceptedResourceId, protocol: input.protocol };
  const existing = await tx.executionRequestReceipt.findUnique({
    where: { ownerId_requestType_idempotencyKey: {
      ownerId: input.ownerId,
      requestType: input.requestType,
      idempotencyKey: input.idempotencyKey,
    } },
  });
  if (!existing) throw new Error('REQUEST_RECEIPT_CONFLICT_WITHOUT_DURABLE_ROW');
  if (!Buffer.from(existing.requestDigest).equals(Buffer.from(input.requestDigest))) return { kind: 'CONFLICT' };
  return { kind: 'REPLAY', acceptedResourceId: existing.acceptedResourceId, protocol: existing.protocol };
}

/** Resolve a previously committed route before consulting rollout flags. */
export async function findRequestReceipt(
  tx: ExecutionTx,
  input: { ownerId: string; requestType: 'PLAYGROUND' | 'PROBLEM_TRIAL' | 'PROBLEM_SUBMIT'; idempotencyKey: string; requestDigest: Uint8Array },
): Promise<{ kind: 'MISSING' | 'REPLAY' | 'CONFLICT'; acceptedResourceId?: string; protocol?: 'LEGACY' | 'CANONICAL' }> {
  const existing = await tx.executionRequestReceipt.findUnique({
    where: { ownerId_requestType_idempotencyKey: {
      ownerId: input.ownerId,
      requestType: input.requestType,
      idempotencyKey: input.idempotencyKey,
    } },
  });
  if (!existing) return { kind: 'MISSING' };
  if (!Buffer.from(existing.requestDigest).equals(Buffer.from(input.requestDigest))) return { kind: 'CONFLICT' };
  return { kind: 'REPLAY', acceptedResourceId: existing.acceptedResourceId, protocol: existing.protocol };
}

export async function enqueueExecutionOutbox(
  tx: ExecutionTx,
  input: { eventId: string; eventType: string; eventVersion: number; executionId: string; aggregateId: string; payload: Prisma.InputJsonValue; availableAt?: Date },
): Promise<void> {
  await tx.executionOutbox.create({ data: input });
}

/** Terminal official dispositions are insert-only; a duplicate is returned, never overwritten. */
export async function insertOfficialEvaluationOnce(
  tx: ExecutionTx,
  input: {
    evaluation: Prisma.OfficialEvaluationCreateInput;
    projectionKinds: Array<'BUSINESS_EFFECT' | 'TASK_VIEW'>;
    notification: { eventId: string; payload: Prisma.InputJsonObject };
  },
): Promise<{ created: boolean; id: string }> {
  const disposition = input.evaluation;
  const executionId = typeof disposition.execution === 'object' && disposition.execution !== null && 'connect' in disposition.execution
    ? (disposition.execution.connect as { id?: string }).id : undefined;
  const submissionId = typeof disposition.submission === 'object' && disposition.submission !== null && 'connect' in disposition.submission
    ? (disposition.submission.connect as { id?: string }).id : undefined;
  if (!executionId || !submissionId) throw new Error('OFFICIAL_EVALUATION_REQUIRES_LINKED_SUBMISSION');
  if (input.projectionKinds.includes('BUSINESS_EFFECT') === false || input.projectionKinds.includes('TASK_VIEW') === false
    || new Set(input.projectionKinds).size !== 2 || !input.notification.eventId) {
    throw new Error('OFFICIAL_COMMIT_REQUIRES_PROJECTION_AND_NOTIFICATION_INTENTS');
  }
  const parent = await lockParentGate(tx, executionId, 'UPDATE');
  const execution = await tx.interactiveExecution.findUnique({ where: { id: executionId }, select: { type: true } });
  if (execution?.type !== 'PROBLEM_SUBMIT') throw new Error('OFFICIAL_EVALUATION_REQUIRES_PROBLEM_SUBMIT');
  const submission = await tx.submission.findUnique({ where: { id: submissionId }, select: { executionId: true } });
  if (!submission || submission.executionId !== executionId) throw new Error('OFFICIAL_EVALUATION_SUBMISSION_LINK_MISMATCH');
  const state = disposition.state;
  const verdict = disposition.verdict;
  const incompleteCause = disposition.incompleteCause;
  if (state === 'FINAL' && (!verdict || incompleteCause)) throw new Error('OFFICIAL_FINAL_DISPOSITION_INVALID');
  if (state === 'INCOMPLETE' && (verdict || !incompleteCause)) throw new Error('OFFICIAL_INCOMPLETE_DISPOSITION_INVALID');
  if (state === 'PENDING') throw new Error('PENDING_OFFICIAL_EVALUATION_MUST_BE_DERIVED');
  const current = await tx.officialEvaluation.findUnique({ where: { executionId }, select: { id: true, digest: true } });
  if (current) {
    const incomingDigest = 'digest' in disposition ? disposition.digest : undefined;
    if (!incomingDigest || !Buffer.from(current.digest).equals(Buffer.from(incomingDigest))) {
      throw new Error('OFFICIAL_EVALUATION_CONFLICT');
    }
    return { created: false, id: current.id };
  }
  if (state === 'FINAL' && (parent.gateClosedAt !== null || parent.status === 'STOPPING'
    || ['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'].includes(parent.status))) {
    throw new Error('PARENT_ALREADY_TERMINAL_OR_CLOSED');
  }
  if (state === 'FINAL') {
    if (parent.deadlineElapsed) throw new Error('EXECUTION_DEADLINE_ELAPSED');
    const build = await tx.buildJob.findUnique({ where: { executionId }, select: { status: true, failureKind: true } });
    const checker = await tx.$queryRaw<Array<{ status: string; verdict: string | null; requiredCount: number; adjudicatedCount: bigint }>>(Prisma.sql`
      SELECT ce.status::text AS status, ce.verdict::text AS verdict, ce."requiredCount",
             count(t.id) FILTER (WHERE t.status IN ('AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED')) AS "adjudicatedCount"
      FROM checker_executions ce LEFT JOIN checker_tasks t ON t."checkerExecutionId" = ce.id
      WHERE ce."executionId" = ${executionId}::uuid
      GROUP BY ce.id`);
    const checkerResult = checker[0];
    const buildCompileError = build?.status === 'FAILED' && build.failureKind === 'COMPILE_ERROR';
    const fullChecker = checkerResult?.status === 'COMPLETED' && checkerResult.verdict !== null
      && checkerResult.requiredCount > 0 && checkerResult.adjudicatedCount === BigInt(checkerResult.requiredCount);
    if (buildCompileError) {
      if (verdict !== 'COMPILE_ERROR') throw new Error('OFFICIAL_VERDICT_SOURCE_MISMATCH');
    } else if (!fullChecker || checkerResult?.verdict !== verdict) {
      throw new Error('OFFICIAL_FINAL_REQUIRES_AUTHORITATIVE_BUILD_OR_FULL_CHECKER');
    }
  } else {
    const closureAllowed = parent.gateClosedAt !== null || parent.status === 'FINALIZING'
      || parent.status === 'STOPPING' || parent.status === 'SYSTEM_ERROR';
    if (!closureAllowed) throw new Error('OFFICIAL_INCOMPLETE_REQUIRES_DURABLE_CLOSURE');
  }
  const row = await tx.officialEvaluation.create({ data: disposition, select: { id: true } });
  await tx.submissionProjectionMarker.createMany({
    data: input.projectionKinds.map((projectionKind) => ({
      submissionId,
      officialEvaluationId: row.id,
      projectionKind,
      formatVersion: 1,
    })),
  });
  await enqueueExecutionOutbox(tx, {
    eventId: input.notification.eventId,
    eventType: 'OFFICIAL_EVALUATION_COMMITTED',
    eventVersion: 1,
    executionId,
    aggregateId: submissionId,
    payload: { ...input.notification.payload, officialEvaluationId: row.id, submissionId },
  });
  return { created: true, id: row.id };
}

/** Terminal Parent, immutable summary, and its notification intent commit atomically. */
export async function finalizeParent(
  tx: ExecutionTx,
  input: {
    executionId: string;
    expectedVersion: bigint;
    expectedStatus: ParentStatusValue;
    terminalStatus: 'COMPLETED' | 'CANCELLED' | 'EXPIRED' | 'INTERRUPTED' | 'SYSTEM_ERROR';
    finalResult: Omit<Prisma.ExecutionFinalResultUncheckedCreateInput, 'executionId'>;
    eventId: string;
    payload: Prisma.InputJsonValue;
  },
): Promise<boolean> {
  const parent = await lockParentGate(tx, input.executionId, 'UPDATE');
  if (parent.version !== input.expectedVersion || parent.status !== input.expectedStatus) return false;
  if (input.finalResult.parentStatus !== input.terminalStatus) throw new Error('FINAL_RESULT_PARENT_STATUS_MISMATCH');
  const allowedFinalization = input.terminalStatus === 'COMPLETED'
    ? parent.status === 'FINALIZING'
    : input.terminalStatus === 'CANCELLED' || input.terminalStatus === 'EXPIRED'
      ? parent.status === 'STOPPING'
      : input.terminalStatus === 'INTERRUPTED'
        ? parent.status === 'FINALIZING' || parent.status === 'STOPPING'
        : parent.status === 'FINALIZING' || parent.status === 'STOPPING';
  if (!allowedFinalization) throw new Error('INVALID_PARENT_TERMINAL_TRANSITION');
  const execution = await tx.interactiveExecution.findUnique({ where: { id: input.executionId }, select: {
    type: true, interactiveRequired: true, checkerRequired: true, interactiveDisposition: true,
    checkerDisposition: true, closeCause: true,
  } });
  if (!execution) throw new Error('EXECUTION_NOT_FOUND');
  if (input.terminalStatus === 'COMPLETED' && parent.gateClosedAt === null) {
    await tx.interactiveExecution.updateMany({
      where: { id: input.executionId, version: input.expectedVersion, status: input.expectedStatus, gateClosedAt: null },
      data: { gateClosedAt: new Date(), closeCause: 'FINALIZATION', cancelGeneration: { increment: 1n } },
    });
  }
  const readiness = await tx.$queryRaw<Array<{ settlement: string; logicalWorkClosed: boolean }>>(Prisma.sql`
    SELECT execution_runtime_settlement(${input.executionId}::uuid)::text AS settlement,
           execution_logical_work_closed(${input.executionId}::uuid) AS "logicalWorkClosed"`);
  const durableSettlement = readiness[0]?.settlement;
  if (input.finalResult.runtimeSettlement !== durableSettlement) throw new Error('FINAL_RESULT_RUNTIME_SETTLEMENT_MISMATCH');
  if (input.terminalStatus === 'COMPLETED' || input.terminalStatus === 'CANCELLED' || input.terminalStatus === 'EXPIRED') {
    if (durableSettlement !== 'SETTLED') throw new Error('PARENT_RUNTIME_NOT_SETTLED');
    if (!readiness[0]?.logicalWorkClosed) throw new Error('PARENT_LOGICAL_WORK_NOT_CLOSED');
  } else if (input.terminalStatus === 'INTERRUPTED') {
    if (durableSettlement !== 'UNRESOLVED') throw new Error('PARENT_RUNTIME_NOT_UNRESOLVED');
    if (!readiness[0]?.logicalWorkClosed) throw new Error('PARENT_LOGICAL_WORK_NOT_CLOSED');
  } else {
    if (durableSettlement === 'PENDING') throw new Error('PARENT_RUNTIME_PENDING');
    if (!readiness[0]?.logicalWorkClosed) throw new Error('PARENT_LOGICAL_WORK_NOT_CLOSED');
    if (parent.closeCause !== 'SYSTEM_FAILURE') throw new Error('SYSTEM_ERROR_REQUIRES_SEVERE_FAILURE_CAUSE');
  }
  if (input.terminalStatus === 'CANCELLED' && parent.closeCause !== 'USER_STOP') throw new Error('CANCELLED_REQUIRES_USER_STOP_CAUSE');
  if (input.terminalStatus === 'EXPIRED' && parent.closeCause !== 'PARENT_DEADLINE') throw new Error('EXPIRED_REQUIRES_DEADLINE_CAUSE');
  const build = await tx.buildJob.findUnique({ where: { executionId: input.executionId }, select: { status: true, failureKind: true } });
  const interactive = await tx.interactiveSession.findUnique({ where: { executionId: input.executionId }, select: { status: true } });
  const checker = await tx.checkerExecution.findUnique({ where: { executionId: input.executionId }, select: { status: true, verdict: true } });
  if (input.finalResult.buildStatus !== (build?.status ?? null)
    || input.finalResult.buildFailureKind !== (build?.failureKind ?? null)
    || input.finalResult.interactiveStatus !== (interactive?.status ?? null)
    || input.finalResult.checkerStatus !== (checker?.status ?? null)
    || input.finalResult.checkerVerdict !== (checker?.verdict ?? null)) {
    throw new Error('FINAL_RESULT_BRANCH_AXES_MISMATCH');
  }
  let officialEvaluationId = input.finalResult.officialEvaluationId;
  if (execution?.type === 'PROBLEM_SUBMIT') {
    const evaluation = await tx.officialEvaluation.findUnique({ where: { executionId: input.executionId }, select: { id: true } });
    if (!evaluation) throw new Error('SUBMISSION_FINALIZATION_REQUIRES_OFFICIAL_DISPOSITION');
    if (input.finalResult.officialEvaluationId && input.finalResult.officialEvaluationId !== evaluation.id) {
      throw new Error('FINAL_RESULT_OFFICIAL_DISPOSITION_MISMATCH');
    }
    officialEvaluationId = evaluation.id;
    const disposition = await tx.officialEvaluation.findUnique({ where: { executionId: input.executionId }, select: { state: true, verdict: true } });
    if (input.finalResult.officialState !== disposition?.state || input.finalResult.officialVerdict !== disposition?.verdict) {
      throw new Error('FINAL_RESULT_OFFICIAL_AXES_MISMATCH');
    }
    if (disposition?.state === 'INCOMPLETE' && input.finalResult.submissionStatus !== 'SYSTEM_ERROR') {
      throw new Error('FINAL_RESULT_SUBMISSION_STATUS_MISMATCH');
    }
    if (disposition?.state === 'FINAL') {
      const expectedSubmissionStatus: Record<string, string> = {
        ACCEPTED: 'ACCEPTED', WRONG_ANSWER: 'WRONG_ANSWER', RUNTIME_ERROR: 'RUNTIME_ERROR',
        TIME_LIMIT_EXCEEDED: 'TIME_LIMIT_EXCEEDED', MEMORY_LIMIT_EXCEEDED: 'MEMORY_LIMIT_EXCEEDED',
        OUTPUT_LIMIT_EXCEEDED: 'RUNTIME_ERROR', COMPILE_ERROR: 'COMPILE_ERROR',
      };
      const expected = expectedSubmissionStatus[disposition.verdict ?? ''];
      if (!expected || input.finalResult.submissionStatus !== expected) {
        throw new Error('FINAL_RESULT_SUBMISSION_STATUS_MISMATCH');
      }
    }
  } else if (input.finalResult.officialState !== null || input.finalResult.officialVerdict !== null
    || input.finalResult.submissionStatus !== null) {
    throw new Error('NON_SUBMISSION_FINAL_RESULT_HAS_OFFICIAL_AXES');
  }
  const updated = await tx.interactiveExecution.updateMany({
    where: { id: input.executionId, version: input.expectedVersion, status: input.expectedStatus },
    data: {
      status: input.terminalStatus,
      completedAt: new Date(),
      ...(input.terminalStatus === 'COMPLETED' && parent.gateClosedAt === null ? {} : {
        gateClosedAt: parent.gateClosedAt ?? new Date(),
        closeCause: parent.closeCause ?? 'FINALIZATION',
        ...(parent.gateClosedAt === null ? { cancelGeneration: { increment: 1n } } : {}),
      }),
      version: { increment: 1n },
    },
  });
  if (updated.count !== 1) return false;
  await tx.executionFinalResult.create({
    data: { ...input.finalResult, executionId: input.executionId, ...(officialEvaluationId ? { officialEvaluationId } : {}) },
  });
  await enqueueExecutionOutbox(tx, {
    eventId: input.eventId,
    eventType: 'PARENT_FINALIZED',
    eventVersion: 1,
    executionId: input.executionId,
    aggregateId: input.executionId,
    payload: input.payload,
  });
  return true;
}

type AttemptKind = 'BUILD' | 'INTERACTIVE' | 'CHECKER';
type AttemptEvidence = {
  id: string;
  executionId: string;
  generation: bigint;
  runtimeIdentity: string | null;
  buildAttemptId: string | null;
  interactiveAttemptId: string | null;
  checkerTaskAttemptId: string | null;
  noLaunchVerified: boolean;
  fencingVerified: boolean;
  terminationVerified: boolean;
  resourceCleanupVerified: boolean;
  evidenceDigest: Uint8Array;
  settlement: string;
};

async function verifySettlementEvidence(
  tx: ExecutionTx,
  input: { evidenceId: string; executionId: string; attemptId: string; generation: bigint; kind: AttemptKind; runtimeIdentity: string | null; launchGrantedAt: Date | null; fencedAt: Date | null },
): Promise<AttemptEvidence> {
  const rows = await tx.$queryRaw<AttemptEvidence[]>(Prisma.sql`
    SELECT id, "executionId", generation, "runtimeIdentity", "buildAttemptId", "interactiveAttemptId", "checkerTaskAttemptId",
           "noLaunchVerified", "fencingVerified", "terminationVerified", "resourceCleanupVerified", "evidenceDigest", settlement::text AS settlement
    FROM runtime_settlement_evidence WHERE "evidenceId" = ${input.evidenceId} FOR SHARE`);
  const evidence = rows[0];
  const typedAttemptId = input.kind === 'BUILD' ? evidence?.buildAttemptId
    : input.kind === 'INTERACTIVE' ? evidence?.interactiveAttemptId : evidence?.checkerTaskAttemptId;
  if (!evidence || typedAttemptId !== input.attemptId || evidence.executionId !== input.executionId
    || evidence.generation !== input.generation || evidence.settlement !== 'SETTLED'
    || !Buffer.from(evidence.evidenceDigest).length || evidence.evidenceDigest.length !== 32) {
    throw new Error('SETTLEMENT_EVIDENCE_IDENTITY_MISMATCH');
  }
  if (evidence.runtimeIdentity !== input.runtimeIdentity) {
    throw new Error('SETTLEMENT_EVIDENCE_RUNTIME_MISMATCH');
  }
  if (!evidence.resourceCleanupVerified) throw new Error('SETTLEMENT_CLEANUP_NOT_VERIFIED');
  if (evidence.noLaunchVerified) {
    if (input.launchGrantedAt !== null) throw new Error('SETTLEMENT_FALSE_NO_LAUNCH');
  } else if (!evidence.fencingVerified || !evidence.terminationVerified || input.fencedAt === null) {
    throw new Error('SETTLEMENT_PROCESS_NOT_VERIFIED_STOPPED');
  }
  return evidence;
}

/** Establishes SETTLED only from immutable evidence that identifies this exact attempt generation. */
export async function settleAttemptFromEvidence(
  tx: ExecutionTx,
  input: { kind: AttemptKind; attemptId: string; evidenceId: string },
): Promise<boolean> {
  let executionId: string | undefined;
  let logicalId: string | undefined;
  let branchId: string | undefined;
  let logicalColumn: 'buildJobId' | 'sessionId' | 'taskId';
  let table: 'build_attempts' | 'interactive_attempts' | 'checker_task_attempts';
  let attemptMeta: { generation: bigint; runtimeIdentity: string | null; launchGrantedAt: Date | null; fencedAt: Date | null; settlementStatus: string } | undefined;
  if (input.kind === 'BUILD') {
    table = 'build_attempts'; logicalColumn = 'buildJobId';
    const rows = await tx.$queryRaw<Array<{ buildJobId: string; executionId: string }>>(Prisma.sql`SELECT a."buildJobId", j."executionId" FROM build_attempts a JOIN build_jobs j ON j.id = a."buildJobId" WHERE a.id = ${input.attemptId}::uuid`);
    logicalId = rows[0]?.buildJobId; executionId = rows[0]?.executionId;
  } else if (input.kind === 'INTERACTIVE') {
    table = 'interactive_attempts'; logicalColumn = 'sessionId';
    const rows = await tx.$queryRaw<Array<{ sessionId: string; executionId: string }>>(Prisma.sql`SELECT a."sessionId", s."executionId" FROM interactive_attempts a JOIN interactive_sessions s ON s.id = a."sessionId" WHERE a.id = ${input.attemptId}::uuid`);
    logicalId = rows[0]?.sessionId; executionId = rows[0]?.executionId;
  } else {
    table = 'checker_task_attempts'; logicalColumn = 'taskId';
    const rows = await tx.$queryRaw<Array<{ taskId: string; executionId: string; checkerExecutionId: string }>>(Prisma.sql`SELECT a."taskId", ce."executionId", t."checkerExecutionId" FROM checker_task_attempts a JOIN checker_tasks t ON t.id = a."taskId" JOIN checker_executions ce ON ce.id = t."checkerExecutionId" WHERE a.id = ${input.attemptId}::uuid`);
    logicalId = rows[0]?.taskId; executionId = rows[0]?.executionId;
    branchId = rows[0]?.checkerExecutionId;
  }
  if (!logicalId || !executionId) throw new Error('ATTEMPT_NOT_FOUND');
  await lockParentGate(tx, executionId, 'SHARE');
  if (input.kind === 'BUILD') await tx.$queryRaw(Prisma.sql`SELECT id FROM build_jobs WHERE id=${logicalId}::uuid FOR UPDATE`);
  else if (input.kind === 'INTERACTIVE') await tx.$queryRaw(Prisma.sql`SELECT id FROM interactive_sessions WHERE id=${logicalId}::uuid FOR UPDATE`);
  else {
    if (!branchId) throw new Error('CHECKER_BRANCH_NOT_FOUND');
    await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_executions WHERE id=${branchId}::uuid FOR SHARE`);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_tasks WHERE id=${logicalId}::uuid FOR UPDATE`);
  }
  const meta = await tx.$queryRaw<Array<{ generation: bigint }>>(Prisma.sql`
    SELECT generation FROM ${Prisma.raw(table)} WHERE id=${input.attemptId}::uuid AND "${Prisma.raw(logicalColumn)}"=${logicalId}::uuid`);
  if (!meta[0]) throw new Error('ATTEMPT_IDENTITY_MISMATCH');
  attemptMeta = await assertAttemptForSettlementReconciliation(tx, {
    table, id: input.attemptId, generation: meta[0].generation, logicalId, logicalColumn,
  });
  if (!attemptMeta) throw new Error('ATTEMPT_IDENTITY_MISMATCH');
  if (attemptMeta.settlementStatus === 'SETTLED') return false;
  await verifySettlementEvidence(tx, {
    evidenceId: input.evidenceId, executionId, attemptId: input.attemptId,
    generation: attemptMeta.generation, kind: input.kind, runtimeIdentity: attemptMeta.runtimeIdentity,
    launchGrantedAt: attemptMeta.launchGrantedAt, fencedAt: attemptMeta.fencedAt,
  });
  const updated = await tx.$executeRaw(Prisma.sql`
    UPDATE ${Prisma.raw(table)} SET "settlementStatus" = 'SETTLED', "terminationVerifiedAt" = clock_timestamp(), version = version + 1
    WHERE id = ${input.attemptId}::uuid AND "settlementStatus" <> 'SETTLED'`);
  return updated === 1;
}

/** A claimed reservation can release only against persisted evidence for its exact attempt. */
export async function releaseReservationAfterSettlement(
  tx: ExecutionTx,
  reservationId: string,
  evidenceId: string,
): Promise<boolean> {
  const lookup = await tx.$queryRaw<Array<{ executionId: string; userId: string; pool: string; generation: bigint; status: string; buildAttemptId: string | null; interactiveAttemptId: string | null; checkerTaskAttemptId: string | null }>>(Prisma.sql`
    SELECT "executionId", "userId", pool::text AS pool, generation, status::text AS status,
           "buildAttemptId", "interactiveAttemptId", "checkerTaskAttemptId"
    FROM execution_reservations WHERE id = ${reservationId}::uuid`);
  const reservation = lookup[0];
  if (!reservation) throw new Error('RESERVATION_NOT_FOUND');
  if (reservation.status === 'RELEASED' || reservation.status === 'REVOKED') return false;
  const parent = await lockParentGate(tx, reservation.executionId, 'SHARE');
  const kind: AttemptKind = reservation.buildAttemptId ? 'BUILD' : reservation.interactiveAttemptId ? 'INTERACTIVE' : 'CHECKER';
  const attemptId = reservation.buildAttemptId ?? reservation.interactiveAttemptId ?? reservation.checkerTaskAttemptId;
  if (!attemptId) throw new Error('RESERVATION_ATTEMPT_MISSING');
  let logicalId: string; let logicalColumn: 'buildJobId' | 'sessionId' | 'taskId'; let table: 'build_attempts' | 'interactive_attempts' | 'checker_task_attempts';
  let expectedPool: string;
  if (kind === 'BUILD') {
    table = 'build_attempts'; logicalColumn = 'buildJobId'; expectedPool = 'BUILD';
    const meta = await tx.$queryRaw<Array<{ logicalId: string; executionId: string }>>(Prisma.sql`SELECT a."buildJobId" AS "logicalId", j."executionId" FROM build_attempts a JOIN build_jobs j ON j.id=a."buildJobId" WHERE a.id=${attemptId}::uuid`);
    if (!meta[0] || meta[0].executionId !== reservation.executionId) throw new Error('RESERVATION_ATTEMPT_OWNERSHIP_MISMATCH');
    logicalId = meta[0].logicalId; await tx.$queryRaw(Prisma.sql`SELECT id FROM build_jobs WHERE id=${logicalId}::uuid FOR UPDATE`);
  } else if (kind === 'INTERACTIVE') {
    table = 'interactive_attempts'; logicalColumn = 'sessionId'; expectedPool = 'INTERACTIVE';
    const meta = await tx.$queryRaw<Array<{ logicalId: string; executionId: string }>>(Prisma.sql`SELECT a."sessionId" AS "logicalId", s."executionId" FROM interactive_attempts a JOIN interactive_sessions s ON s.id=a."sessionId" WHERE a.id=${attemptId}::uuid`);
    if (!meta[0] || meta[0].executionId !== reservation.executionId) throw new Error('RESERVATION_ATTEMPT_OWNERSHIP_MISMATCH');
    logicalId = meta[0].logicalId; await tx.$queryRaw(Prisma.sql`SELECT id FROM interactive_sessions WHERE id=${logicalId}::uuid FOR UPDATE`);
  } else {
    table = 'checker_task_attempts'; logicalColumn = 'taskId'; expectedPool = 'CHECKER';
    const meta = await tx.$queryRaw<Array<{ logicalId: string; executionId: string; branchId: string }>>(Prisma.sql`SELECT a."taskId" AS "logicalId", ce."executionId", t."checkerExecutionId" AS "branchId" FROM checker_task_attempts a JOIN checker_tasks t ON t.id=a."taskId" JOIN checker_executions ce ON ce.id=t."checkerExecutionId" WHERE a.id=${attemptId}::uuid`);
    if (!meta[0] || meta[0].executionId !== reservation.executionId) throw new Error('RESERVATION_ATTEMPT_OWNERSHIP_MISMATCH');
    logicalId = meta[0].logicalId; await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_executions WHERE id=${meta[0].branchId}::uuid FOR SHARE`);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_tasks WHERE id=${logicalId}::uuid FOR UPDATE`);
  }
  if (reservation.pool !== expectedPool || reservation.userId !== parent.userId) throw new Error('RESERVATION_POOL_OR_OWNER_MISMATCH');
  let attemptRows: Array<{ executionId: string; generation: bigint; settlementStatus: string; runtimeIdentity: string | null; launchGrantedAt: Date | null; fencedAt: Date | null }>;
  if (kind === 'BUILD') attemptRows = await tx.$queryRaw(Prisma.sql`
    SELECT j."executionId", a.generation, a."settlementStatus"::text AS "settlementStatus", a."runtimeIdentity", a."launchGrantedAt", a."fencedAt"
    FROM build_attempts a JOIN build_jobs j ON j.id=a."buildJobId"
    WHERE a.id=${attemptId}::uuid AND a."buildJobId"=${logicalId}::uuid FOR UPDATE OF a`);
  else if (kind === 'INTERACTIVE') attemptRows = await tx.$queryRaw(Prisma.sql`
    SELECT s."executionId", a.generation, a."settlementStatus"::text AS "settlementStatus", a."runtimeIdentity", a."launchGrantedAt", a."fencedAt"
    FROM interactive_attempts a JOIN interactive_sessions s ON s.id=a."sessionId"
    WHERE a.id=${attemptId}::uuid AND a."sessionId"=${logicalId}::uuid FOR UPDATE OF a`);
  else attemptRows = await tx.$queryRaw(Prisma.sql`
    SELECT ce."executionId", a.generation, a."settlementStatus"::text AS "settlementStatus", a."runtimeIdentity", a."launchGrantedAt", a."fencedAt"
    FROM checker_task_attempts a JOIN checker_tasks t ON t.id=a."taskId" JOIN checker_executions ce ON ce.id=t."checkerExecutionId"
    WHERE a.id=${attemptId}::uuid AND a."taskId"=${logicalId}::uuid FOR UPDATE OF a`);
  const attempt = attemptRows[0];
  if (!attempt || attempt.executionId !== reservation.executionId || attempt.generation !== reservation.generation) throw new Error('RESERVATION_ATTEMPT_OWNERSHIP_MISMATCH');
  if (attempt.settlementStatus !== 'SETTLED') throw new Error('RUNTIME_NOT_SETTLED');
  await verifySettlementEvidence(tx, {
    evidenceId, executionId: reservation.executionId, attemptId, generation: attempt.generation,
    kind, runtimeIdentity: attempt.runtimeIdentity, launchGrantedAt: attempt.launchGrantedAt, fencedAt: attempt.fencedAt,
  });
  const locked = await tx.$queryRaw<Array<{ status: string; executionId: string; userId: string; pool: string; generation: bigint }>>(Prisma.sql`
    SELECT status::text AS status, "executionId", "userId", pool::text AS pool, generation
    FROM execution_reservations WHERE id = ${reservationId}::uuid FOR UPDATE`);
  if (!locked.length) throw new Error('RESERVATION_NOT_FOUND');
  if (locked[0].status === 'RELEASED' || locked[0].status === 'REVOKED') return false;
  if (locked[0].executionId !== reservation.executionId || locked[0].userId !== reservation.userId
    || locked[0].pool !== expectedPool || locked[0].generation !== attempt.generation) throw new Error('RESERVATION_IDENTITY_CHANGED');
  const count = await tx.$executeRaw(Prisma.sql`
    UPDATE execution_reservations SET status = 'RELEASED', "releasedAt" = clock_timestamp(), "evidenceRef" = ${evidenceId}
    WHERE id = ${reservationId}::uuid AND status IN ('RESERVED', 'CLAIMED')`);
  return count === 1;
}

/** Acquire an attempt reference only for the current unfenced generation and branch-selected immutable Artifact. */
export async function acquireArtifactUse(
  tx: ExecutionTx,
  input: {
    artifactId: string;
    executionId: string;
    consumerKind: 'INTERACTIVE' | 'CHECKER';
    consumerId: string;
    interactiveAttemptId?: string;
    checkerTaskAttemptId?: string;
  },
): Promise<void> {
  if (input.consumerKind === 'INTERACTIVE' && (input.interactiveAttemptId !== input.consumerId || input.checkerTaskAttemptId)) throw new Error('ARTIFACT_CONSUMER_TYPE_MISMATCH');
  if (input.consumerKind === 'CHECKER' && (input.checkerTaskAttemptId !== input.consumerId || input.interactiveAttemptId)) throw new Error('ARTIFACT_CONSUMER_TYPE_MISMATCH');
  await assertParentGateOpen(tx, input.executionId);
  if (input.consumerKind === 'INTERACTIVE') {
    const meta = await tx.interactiveAttempt.findUnique({ where: { id: input.consumerId }, select: { sessionId: true, generation: true, session: { select: { executionId: true, artifactId: true, currentAttemptId: true, currentGeneration: true, status: true } } } });
    if (!meta || meta.session.executionId !== input.executionId) throw new Error('ARTIFACT_CONSUMER_EXECUTION_MISMATCH');
    await tx.$queryRaw(Prisma.sql`SELECT id FROM interactive_sessions WHERE id=${meta.sessionId}::uuid FOR UPDATE`);
    await assertCurrentAttempt(tx, { table: 'interactive_attempts', id: input.consumerId, generation: meta.generation, logicalId: meta.sessionId, logicalColumn: 'sessionId', logicalTable: 'interactive_sessions' });
    if (meta.session.currentAttemptId !== input.consumerId || meta.session.currentGeneration !== meta.generation || meta.session.artifactId !== input.artifactId
      || !['STARTING', 'RUNNING'].includes(meta.session.status)) throw new Error('ARTIFACT_BRANCH_SELECTION_MISMATCH');
  } else {
    const meta = await tx.checkerTaskAttempt.findUnique({
      where: { id: input.consumerId },
      select: { taskId: true, generation: true, task: { select: { checkerExecutionId: true, currentAttemptId: true, currentGeneration: true, status: true, checkerExecution: { select: { executionId: true, artifactId: true, status: true } } } } },
    });
    if (!meta || meta.task.checkerExecution.executionId !== input.executionId) throw new Error('ARTIFACT_CONSUMER_EXECUTION_MISMATCH');
    await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_executions WHERE id=${meta.task.checkerExecutionId}::uuid FOR SHARE`);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM checker_tasks WHERE id=${meta.taskId}::uuid FOR UPDATE`);
    await assertCurrentAttempt(tx, { table: 'checker_task_attempts', id: input.consumerId, generation: meta.generation, logicalId: meta.taskId, logicalColumn: 'taskId', logicalTable: 'checker_tasks' });
    if (meta.task.currentAttemptId !== input.consumerId || meta.task.currentGeneration !== meta.generation || meta.task.checkerExecution.artifactId !== input.artifactId
      || meta.task.status !== 'RUNNING' || meta.task.checkerExecution.status !== 'RUNNING') {
      throw new Error('ARTIFACT_BRANCH_SELECTION_MISMATCH');
    }
  }
  const artifact = await tx.$queryRaw<Array<{ executionId: string; lifecycle: string }>>(Prisma.sql`
    SELECT "executionId", lifecycle::text AS lifecycle FROM execution_artifacts WHERE id=${input.artifactId}::uuid FOR UPDATE`);
  if (!artifact[0]) throw new Error('ARTIFACT_NOT_FOUND');
  if (artifact[0].executionId !== input.executionId) throw new Error('ARTIFACT_EXECUTION_MISMATCH');
  if (artifact[0].lifecycle !== 'READY') throw new Error('ARTIFACT_NOT_READY');
  await tx.executionArtifactUse.create({ data: input });
}

/** GC closes future branch consumers, then checks every runtime and reference under ordered locks. */
export async function expireArtifactIfUnused(tx: ExecutionTx, artifactId: string): Promise<boolean> {
  const initial = await tx.$queryRaw<Array<{ executionId: string; lifecycle: string; buildAttemptId: string; expiresAt: Date | null }>>(Prisma.sql`
    SELECT "executionId", lifecycle::text AS lifecycle, "buildAttemptId", "expiresAt" FROM execution_artifacts WHERE id=${artifactId}::uuid`);
  if (!initial[0]) throw new Error('ARTIFACT_NOT_FOUND');
  if (initial[0].lifecycle === 'EXPIRED' || initial[0].lifecycle === 'DELETED' || initial[0].lifecycle === 'BUILDING') return false;
  const parent = await lockParentGate(tx, initial[0].executionId, 'SHARE');
  if (!['COMPLETED', 'CANCELLED', 'EXPIRED', 'INTERRUPTED', 'SYSTEM_ERROR'].includes(parent.status)) return false;
  const buildMeta = await tx.$queryRaw<Array<{ buildJobId: string }>>(Prisma.sql`SELECT "buildJobId" FROM build_attempts WHERE id=${initial[0].buildAttemptId}::uuid`);
  if (!buildMeta[0]) throw new Error('ARTIFACT_BUILD_ATTEMPT_MISSING');
  await tx.$queryRaw(Prisma.sql`SELECT id FROM build_jobs WHERE id=${buildMeta[0].buildJobId}::uuid FOR SHARE`);
  const buildAttempt = await tx.$queryRaw<Array<{ settlementStatus: string }>>(Prisma.sql`SELECT "settlementStatus"::text AS "settlementStatus" FROM build_attempts WHERE id=${initial[0].buildAttemptId}::uuid FOR UPDATE`);
  if (buildAttempt[0]?.settlementStatus !== 'SETTLED') return false;

  const parentBranches = await tx.$queryRaw<Array<{ interactiveRequired: boolean; checkerRequired: boolean; interactiveDisposition: string | null; checkerDisposition: string | null }>>(Prisma.sql`
    SELECT "interactiveRequired", "checkerRequired", "interactiveDisposition", "checkerDisposition"
    FROM interactive_executions WHERE id=${initial[0].executionId}::uuid`);
  if (!parentBranches[0]) throw new Error('EXECUTION_NOT_FOUND');
  const interactive = await tx.$queryRaw<Array<{ id: string; artifactId: string; status: string }>>(Prisma.sql`SELECT id, "artifactId", status::text AS status FROM interactive_sessions WHERE "executionId"=${initial[0].executionId}::uuid FOR UPDATE`);
  if (parentBranches[0].interactiveRequired && !interactive[0]
    && !['NOT_STARTED', 'CANCELLED'].includes(parentBranches[0].interactiveDisposition ?? '')) return false;
  if (interactive[0]) {
    if (interactive[0].artifactId === artifactId) {
      if (!['COMPLETED', 'FAILED', 'EXPIRED', 'CANCELLED', 'INTERRUPTED'].includes(interactive[0].status)) return false;
      const unsettled = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id FROM interactive_attempts WHERE "sessionId"=${interactive[0].id}::uuid AND "settlementStatus" <> 'SETTLED' FOR UPDATE`);
      if (unsettled.length) return false;
    }
  }
  const checker = await tx.$queryRaw<Array<{ id: string; artifactId: string; status: string }>>(Prisma.sql`SELECT id, "artifactId", status::text AS status FROM checker_executions WHERE "executionId"=${initial[0].executionId}::uuid FOR SHARE`);
  if (parentBranches[0].checkerRequired && !checker[0]
    && !['NOT_STARTED', 'CANCELLED'].includes(parentBranches[0].checkerDisposition ?? '')) return false;
  if (checker[0]) {
    if (checker[0].artifactId === artifactId) {
      if (!['COMPLETED', 'COMPLETED_WITH_SYSTEM_ERRORS', 'FAILED', 'CANCELLED'].includes(checker[0].status)) return false;
      const tasks = await tx.$queryRaw<Array<{ id: string; status: string; nextEligibleAt: Date | null }>>(Prisma.sql`SELECT id, status::text AS status, "nextEligibleAt" FROM checker_tasks WHERE "checkerExecutionId"=${checker[0].id}::uuid ORDER BY id FOR UPDATE`);
      if (tasks.some((task) => !['AC', 'WA', 'RE', 'TLE', 'MLE', 'OUTPUT_LIMIT_EXCEEDED', 'SYSTEM_ERROR', 'CANCELLED'].includes(task.status) || task.nextEligibleAt !== null)) return false;
      const attempts = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT a.id FROM checker_task_attempts a JOIN checker_tasks t ON t.id=a."taskId" WHERE t."checkerExecutionId"=${checker[0].id}::uuid AND a."settlementStatus" <> 'SETTLED' FOR UPDATE OF a`);
      if (attempts.length) return false;
    }
  }

  const artifact = await tx.$queryRaw<Array<{ lifecycle: string; expiresAt: Date | null; retentionElapsed: boolean }>>(Prisma.sql`
    SELECT lifecycle::text AS lifecycle, "expiresAt", "expiresAt" IS NOT NULL AND "expiresAt" <= clock_timestamp() AS "retentionElapsed"
    FROM execution_artifacts WHERE id=${artifactId}::uuid FOR UPDATE`);
  if (!artifact[0]) throw new Error('ARTIFACT_NOT_FOUND');
  if (!['READY', 'FAILED'].includes(artifact[0].lifecycle) || !artifact[0].retentionElapsed) return false;
  const activeUses = await tx.executionArtifactUse.count({ where: { artifactId, releasedAt: null } });
  if (activeUses > 0) return false;
  const changed = await tx.$executeRaw(Prisma.sql`
    UPDATE execution_artifacts SET lifecycle='EXPIRED', "versionGuard"="versionGuard"+1
    WHERE id=${artifactId}::uuid AND lifecycle=${artifact[0].lifecycle}::"ArtifactLifecycle"
      AND "expiresAt" IS NOT NULL AND "expiresAt" <= clock_timestamp()`);
  return changed === 1;
}
