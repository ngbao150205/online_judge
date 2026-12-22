import { Prisma } from '@prisma/client';
import prisma from '../config/db.js';
import type { ConnectionMetadata, WorkerDbRow } from './worker-types.js';
import type { WorkerPoolName } from './worker-auth.js';

export class WorkerRegistryError extends Error {
  constructor(message: string, readonly code: 'NOT_FOUND' | 'DISABLED' | 'OWNER_LEASE' | 'STALE' | 'INVALID' = 'INVALID') { super(message); }
}

export type RegisterInput = {
  workerId: string; bootId: string; pool: WorkerPoolName; stableHostIdentity: string; profile: string;
  certificateIdentity: string; fingerprint: string; capabilities: string[]; capacity: Record<string, number>;
};

export type RegisterResult = ConnectionMetadata & { ownerLeaseUntilUnixMs: number; heartbeatIntervalSeconds: number };
export type HeartbeatInput = { connection: ConnectionMetadata; heartbeatSequence: bigint; renewalSequence: bigint; capacity: Record<string, number>; healthy: boolean };
type DbClient = typeof prisma;

function rowOrThrow(rows: WorkerDbRow[]): WorkerDbRow {
  if (!rows[0]) throw new WorkerRegistryError('Worker is not provisioned', 'NOT_FOUND');
  return rows[0];
}

function assertCapacityWithinProvision(row: WorkerDbRow, observed: Record<string, number>): void {
  if (!row.resourceCapacity || typeof row.resourceCapacity !== 'object' || Array.isArray(row.resourceCapacity)) return;
  const provisioned = row.resourceCapacity as Record<string, unknown>;
  for (const key of ['maxSlots', 'cpuMillis', 'memoryBytes', 'diskBytes']) {
    if (typeof provisioned[key] !== 'number' || observed[key] === undefined) continue;
    if (observed[key]! > (provisioned[key] as number)) throw new WorkerRegistryError(`Reported worker ${key} exceeds provisioned capacity`, 'INVALID');
  }
}

function assertConnection(row: WorkerDbRow, connection: ConnectionMetadata, backendId: string): void {
  if (row.status === 'DISABLED' || row.certificateFingerprint === null) throw new WorkerRegistryError('Worker is disabled or not provisioned', 'DISABLED');
  if (row.bootId !== connection.bootId || row.ownerBackendId !== backendId
    || row.connectionEpoch !== connection.connectionEpoch || connection.workerId !== row.workerId) {
    throw new WorkerRegistryError('Worker connection epoch is stale', 'STALE');
  }
}

async function assertLeaseActive(tx: Prisma.TransactionClient, row: WorkerDbRow): Promise<void> {
  const clock = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
  if (!row.ownerLeaseUntil || row.ownerLeaseUntil <= clock[0]!.now) {
    throw new WorkerRegistryError('Worker owner lease has expired and cannot be renewed', 'STALE');
  }
}

export async function registerProvisionedWorker(input: RegisterInput, backendId: string, leaseSeconds: number, db: DbClient = prisma): Promise<RegisterResult> {
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<WorkerDbRow[]>(Prisma.sql`
      SELECT "workerId", "stableHostIdentity", "pool"::text AS "pool", "profile", "certificateIdentity",
        "certificateKeyRef", "certificateFingerprint", "bootId", "ownerBackendId", "connectionEpoch",
        "ownerLeaseUntil", "heartbeatSequence", "renewalSequence", "capabilities", "resourceCapacity", "observedCapacity", "observedHealthy",
        "status"::text AS "status", "draining"
      FROM "worker_registrations" WHERE "workerId" = ${input.workerId} FOR UPDATE
    `);
    const row = rowOrThrow(rows);
    if (row.status === 'DISABLED') throw new WorkerRegistryError('Worker is disabled', 'DISABLED');
    if (row.stableHostIdentity !== input.stableHostIdentity || row.pool !== input.pool || row.profile !== input.profile
      || row.certificateIdentity !== input.certificateIdentity || row.certificateFingerprint !== input.fingerprint) {
      throw new WorkerRegistryError('Worker identity does not match provisioned registration', 'INVALID');
    }
    const expected = Array.isArray(row.capabilities) ? [...row.capabilities].sort() : [];
    if (JSON.stringify(expected) !== JSON.stringify([...input.capabilities].sort())) {
      throw new WorkerRegistryError('Worker capabilities do not match provisioned registration', 'INVALID');
    }
    assertCapacityWithinProvision(row, input.capacity);
    const lease = await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`);
    if (row.ownerBackendId && row.ownerBackendId !== backendId && row.ownerLeaseUntil && row.ownerLeaseUntil > lease[0]!.now) {
      throw new WorkerRegistryError('Worker is owned by another backend until lease expiry', 'OWNER_LEASE');
    }
    const nextEpoch = row.connectionEpoch + 1n;
    if (nextEpoch > 9_223_372_036_854_775_807n) throw new WorkerRegistryError('Worker connection epoch is exhausted', 'INVALID');
    const updated = await tx.$queryRaw<Array<{ ownerLeaseUntil: Date }>>(Prisma.sql`
      UPDATE "worker_registrations"
      SET "bootId" = ${input.bootId}, "ownerBackendId" = ${backendId}, "connectionEpoch" = ${nextEpoch},
        "ownerLeaseUntil" = clock_timestamp() + (${leaseSeconds} * interval '1 second'),
        "heartbeatSequence" = 0, "renewalSequence" = 0, "lastHeartbeatAt" = clock_timestamp(),
        "observedCapacity" = ${JSON.stringify(input.capacity)}::jsonb, "observedHealthy" = true, "status" = 'ACTIVE', "draining" = false,
        "updatedAt" = clock_timestamp()
      WHERE "workerId" = ${input.workerId}
      RETURNING "ownerLeaseUntil"
    `);
    return {
      workerId: input.workerId, bootId: input.bootId, connectionEpoch: nextEpoch, backendInstanceId: backendId,
      ownerLeaseUntilUnixMs: updated[0]!.ownerLeaseUntil.getTime(), heartbeatIntervalSeconds: Math.max(1, Math.floor(leaseSeconds / 3)),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function applyWorkerHeartbeat(input: HeartbeatInput, backendId: string, leaseSeconds: number, db: DbClient = prisma) {
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<WorkerDbRow[]>(Prisma.sql`
      SELECT "workerId", "stableHostIdentity", "pool"::text AS "pool", "profile", "certificateIdentity",
        "certificateKeyRef", "certificateFingerprint", "bootId", "ownerBackendId", "connectionEpoch",
        "ownerLeaseUntil", "heartbeatSequence", "renewalSequence", "capabilities", "resourceCapacity", "observedCapacity", "observedHealthy",
        "status"::text AS "status", "draining"
      FROM "worker_registrations" WHERE "workerId" = ${input.connection.workerId} FOR UPDATE
    `);
    const row = rowOrThrow(rows); assertConnection(row, input.connection, backendId);
    assertCapacityWithinProvision(row, input.capacity);
    if (row.status !== 'ACTIVE' && row.status !== 'DRAINING') throw new WorkerRegistryError('Worker is not active', 'STALE');
    await assertLeaseActive(tx, row);
    if (input.heartbeatSequence <= row.heartbeatSequence || input.renewalSequence < row.renewalSequence) {
      throw new WorkerRegistryError('Heartbeat or renewal sequence is stale', 'STALE');
    }
    const renew = input.renewalSequence > row.renewalSequence;
    const updated = await tx.$queryRaw<Array<{ ownerLeaseUntil: Date | null }>>(Prisma.sql`
      UPDATE "worker_registrations" SET "heartbeatSequence" = ${input.heartbeatSequence},
        "renewalSequence" = ${input.renewalSequence}, "lastHeartbeatAt" = clock_timestamp(),
        "observedCapacity" = ${JSON.stringify(input.capacity)}::jsonb, "observedHealthy" = ${input.healthy},
        "ownerLeaseUntil" = CASE WHEN ${renew} THEN clock_timestamp() + (${leaseSeconds} * interval '1 second') ELSE "ownerLeaseUntil" END,
        "updatedAt" = clock_timestamp()
      WHERE "workerId" = ${row.workerId} RETURNING "ownerLeaseUntil"
    `);
    return { heartbeatSequence: input.heartbeatSequence.toString(), renewalSequence: input.renewalSequence.toString(), ownerLeaseUntilUnixMs: updated[0]?.ownerLeaseUntil?.getTime() ?? 0 };
  });
}

export async function markWorkerDraining(connection: ConnectionMetadata, backendId: string, db: DbClient = prisma) {
  return db.$transaction(async tx => {
    const rows = await tx.$queryRaw<WorkerDbRow[]>(Prisma.sql`
      SELECT "workerId", "stableHostIdentity", "pool"::text AS "pool", "profile", "certificateIdentity",
        "certificateKeyRef", "certificateFingerprint", "bootId", "ownerBackendId", "connectionEpoch",
        "ownerLeaseUntil", "heartbeatSequence", "renewalSequence", "capabilities", "resourceCapacity", "observedCapacity", "observedHealthy",
        "status"::text AS "status", "draining"
      FROM "worker_registrations" WHERE "workerId" = ${connection.workerId} FOR UPDATE
    `);
    const row = rowOrThrow(rows); assertConnection(row, connection, backendId);
    await assertLeaseActive(tx, row);
    await tx.$executeRaw(Prisma.sql`
      UPDATE "worker_registrations" SET "status" = 'DRAINING', "draining" = true, "updatedAt" = clock_timestamp()
      WHERE "workerId" = ${row.workerId}
    `);
    return { ownerLeaseUntilUnixMs: row.ownerLeaseUntil?.getTime() ?? 0 };
  });
}

export async function markWorkerStreamDisconnected(connection: ConnectionMetadata, backendId: string, db: DbClient = prisma): Promise<void> {
  await db.$executeRaw(Prisma.sql`
    UPDATE "worker_registrations" SET "status" = CASE WHEN "draining" THEN 'DRAINING'::"WorkerRegistrationStatus" ELSE 'OFFLINE'::"WorkerRegistrationStatus" END,
      "updatedAt" = clock_timestamp()
    WHERE "workerId" = ${connection.workerId} AND "bootId" = ${connection.bootId}
      AND "ownerBackendId" = ${backendId} AND "connectionEpoch" = ${connection.connectionEpoch}
      AND "status" <> 'DISABLED'
  `);
}
