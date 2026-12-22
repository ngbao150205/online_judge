import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';

export type HostAgentPrincipal = { hostId: string; certificateFingerprint: string; certificateIdentity: string };
export type HostAgentSettings = {
  db: PrismaClient;
  leaseSeconds: number;
  authorizationSeconds: number;
  workerTrustDomain: string;
  backendInstanceId: string;
  buildLeaseHmacKey?: string;
  buildLeaseHmacKeyVersion: string;
};

export class HostAgentError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); this.name = 'HostAgentError'; }
}

const sha256 = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const fail = (status: number, code: string): never => { throw new HostAgentError(status, code); };
const id = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) fail(400, `${name}_INVALID`);
  return value as string;
};
const uuid = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) fail(400, `${name}_INVALID`);
  return (value as string).toLowerCase();
};
const positiveInt = (value: unknown, name: string): bigint => {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || BigInt(value) > 9_223_372_036_854_775_807n) fail(400, `${name}_INVALID`);
  return BigInt(value as string);
};
const nonnegativeInt = (value: unknown, name: string): bigint => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) > 9_223_372_036_854_775_807n) fail(400, `${name}_INVALID`);
  return BigInt(value as string);
};
const bodyDigest = (value: unknown): Buffer => sha256(Buffer.from(JSON.stringify(value), 'utf8'));
const clock = async (tx: Prisma.TransactionClient): Promise<Date> => (await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`))[0]!.now;

export async function registerHostAgent(principal: HostAgentPrincipal, raw: unknown, settings: HostAgentSettings) {
  const input = raw as Record<string, unknown>;
  const requestId = id(input.requestId, 'request_id');
  const agentInstanceId = uuid(input.agentInstanceId, 'agent_instance_id');
  const hostBootId = uuid(input.hostBootId, 'host_boot_id');
  const digest = bodyDigest({ requestId, agentInstanceId, hostBootId });
  return settings.db.$transaction(async tx => {
    const hosts = await tx.$queryRaw<Array<{ status: string }>>(Prisma.sql`SELECT status::text AS status FROM host_agent_registrations WHERE "stableHostIdentity"=${principal.hostId} FOR UPDATE`);
    if (!hosts[0] || hosts[0].status === 'REVOKED') fail(403, 'HOST_NOT_PROVISIONED');
    const certs = await tx.$queryRaw<Array<{ status: string; notBefore: Date; notAfter: Date; overlapUntil: Date | null }>>(Prisma.sql`SELECT status::text AS status, "notBefore", "notAfter", "overlapUntil" FROM host_agent_certificates WHERE "hostId"=${principal.hostId} AND fingerprint=${principal.certificateFingerprint} AND "certificateIdentity"=${principal.certificateIdentity} FOR SHARE`);
    const now = await clock(tx); const cert = certs[0];
    if (!cert || !['ACTIVE', 'ROTATING'].includes(cert.status) || cert.notBefore > now || cert.notAfter <= now || (cert.status === 'ROTATING' && (!cert.overlapUntil || cert.overlapUntil <= now))) fail(403, 'HOST_CERTIFICATE_NOT_AUTHORIZED');
    const prior = await tx.$queryRaw<Array<{ agentInstanceId: string; hostBootId: string; registrationRequestDigest: Buffer; status: string }>>(Prisma.sql`SELECT "agentInstanceId"::text AS "agentInstanceId", "hostBootId"::text AS "hostBootId", "registrationRequestDigest", status::text AS status FROM host_agent_incarnations WHERE "hostId"=${principal.hostId} AND "registrationRequestId"=${requestId} FOR UPDATE`);
    if (prior[0]) {
      if (!equal(prior[0].registrationRequestDigest, digest)) fail(409, 'IDEMPOTENCY_CONFLICT');
      if (prior[0].agentInstanceId !== agentInstanceId || prior[0].hostBootId !== hostBootId) fail(409, 'IDEMPOTENCY_CONFLICT');
      return { agentInstanceId, hostBootId, state: prior[0].status, activated: false };
    }
    const reused = await tx.$queryRaw<Array<{ hostId: string }>>(Prisma.sql`SELECT "hostId" FROM host_agent_incarnations WHERE "agentInstanceId"=${agentInstanceId}::uuid`);
    if (reused[0]) fail(409, 'AGENT_INSTANCE_ID_ALREADY_REGISTERED');
    await tx.$executeRaw(Prisma.sql`INSERT INTO host_agent_incarnations ("agentInstanceId", "hostId", "hostBootId", status, "registrationRequestId", "registrationRequestDigest", "createdAt", "updatedAt") VALUES (${agentInstanceId}::uuid, ${principal.hostId}, ${hostBootId}::uuid, 'REGISTERED', ${requestId}, ${digest}, ${now}, ${now})`);
    return { agentInstanceId, hostBootId, state: 'REGISTERED', activated: false };
  });
}

export async function activateHostAgent(principal: HostAgentPrincipal, raw: unknown, settings: HostAgentSettings) {
  const input = raw as Record<string, unknown>;
  const requestId = id(input.requestId, 'request_id'); const agentInstanceId = uuid(input.agentInstanceId, 'agent_instance_id');
  const hostBootId = uuid(input.hostBootId, 'host_boot_id'); const expected = nonnegativeInt(input.expectedFencingEpoch, 'expected_fencing_epoch');
  if (typeof input.reconciliationReady !== 'boolean' || !input.reconciliationReady) fail(409, 'RECONCILIATION_NOT_READY');
  const digest = bodyDigest({ requestId, agentInstanceId, hostBootId, expectedFencingEpoch: expected.toString(), reconciliationReady: true });
  return settings.db.$transaction(async tx => {
    const rows = await tx.$queryRaw<Array<{ status: string; activeAgentInstanceId: string | null; fencingEpoch: bigint; leaseUntil: Date | null }>>(Prisma.sql`SELECT status::text AS status, "activeAgentInstanceId"::text AS "activeAgentInstanceId", "fencingEpoch", "leaseUntil" FROM host_agent_registrations WHERE "stableHostIdentity"=${principal.hostId} FOR UPDATE`);
    const host = rows[0]; if (!host || host.status === 'REVOKED') fail(403, 'HOST_NOT_PROVISIONED');
    const existing = await tx.$queryRaw<Array<{ agentInstanceId: string; hostBootId: string; fencingEpoch: bigint; activationRequestDigest: Buffer | null; status: string }>>(Prisma.sql`SELECT "agentInstanceId"::text AS "agentInstanceId", "hostBootId"::text AS "hostBootId", "fencingEpoch", "activationRequestDigest", status::text AS status FROM host_agent_incarnations WHERE "hostId"=${principal.hostId} AND "activationRequestId"=${requestId} FOR UPDATE`);
    const cert = await tx.$queryRaw<Array<{ status: string; notBefore: Date; notAfter: Date; overlapUntil: Date | null }>>(Prisma.sql`SELECT status::text AS status, "notBefore", "notAfter", "overlapUntil" FROM host_agent_certificates WHERE "hostId"=${principal.hostId} AND fingerprint=${principal.certificateFingerprint} AND "certificateIdentity"=${principal.certificateIdentity} FOR SHARE`);
    const now = await clock(tx); if (!cert[0] || !['ACTIVE', 'ROTATING'].includes(cert[0].status) || cert[0].notBefore > now || cert[0].notAfter <= now || (cert[0].status === 'ROTATING' && (!cert[0].overlapUntil || cert[0].overlapUntil <= now))) fail(403, 'HOST_CERTIFICATE_NOT_AUTHORIZED');
    if (existing[0]) {
      if (!existing[0].activationRequestDigest || !equal(existing[0].activationRequestDigest, digest)) fail(409, 'IDEMPOTENCY_CONFLICT');
      if (existing[0].agentInstanceId !== agentInstanceId || existing[0].hostBootId !== hostBootId) fail(409, 'IDEMPOTENCY_CONFLICT');
      return { agentInstanceId, hostBootId, fencingEpoch: existing[0].fencingEpoch.toString(), state: existing[0].status };
    }
    if (host.fencingEpoch !== expected) fail(409, 'FENCING_EPOCH_MISMATCH');
    const incarnation = await tx.$queryRaw<Array<{ status: string; hostBootId: string }>>(Prisma.sql`SELECT status::text AS status, "hostBootId"::text AS "hostBootId" FROM host_agent_incarnations WHERE "agentInstanceId"=${agentInstanceId}::uuid AND "hostId"=${principal.hostId} FOR UPDATE`);
    if (!incarnation[0] || incarnation[0].status !== 'REGISTERED' || incarnation[0].hostBootId !== hostBootId) fail(409, 'AGENT_INSTANCE_NOT_REGISTERED');
    if (host.activeAgentInstanceId && host.activeAgentInstanceId !== agentInstanceId && host.leaseUntil !== null && host.leaseUntil > now) fail(409, 'ACTIVE_INCARNATION_LEASED');
    const nextEpoch = host.fencingEpoch + 1n;
    if (host.activeAgentInstanceId) await tx.$executeRaw(Prisma.sql`UPDATE host_agent_incarnations SET status='SUPERSEDED', "supersededAt"=${now}, "updatedAt"=${now} WHERE "agentInstanceId"=${host.activeAgentInstanceId}::uuid AND status='ACTIVE'`);
    await tx.$executeRaw(Prisma.sql`UPDATE host_agent_incarnations SET status='ACTIVE', "fencingEpoch"=${nextEpoch}, "activationRequestId"=${requestId}, "activationRequestDigest"=${digest}, "activatedAt"=${now}, "heartbeatSequence"=0, "lastHeartbeatAt"=${now}, "leaseUntil"=${new Date(now.getTime()+settings.leaseSeconds*1000)}, "updatedAt"=${now} WHERE "agentInstanceId"=${agentInstanceId}::uuid`);
    await tx.$executeRaw(Prisma.sql`UPDATE host_agent_registrations SET status='ACTIVE', "activeAgentInstanceId"=${agentInstanceId}::uuid, "fencingEpoch"=${nextEpoch}, "heartbeatSequence"=0, "lastHeartbeatAt"=${now}, "leaseUntil"=${new Date(now.getTime()+settings.leaseSeconds*1000)}, "reconciliationReady"=TRUE, "updatedAt"=${now} WHERE "stableHostIdentity"=${principal.hostId}`);
    return { agentInstanceId, hostBootId, fencingEpoch: nextEpoch.toString(), state: 'ACTIVE' };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export async function heartbeatHostAgent(principal: HostAgentPrincipal, raw: unknown, settings: HostAgentSettings) {
  const input = raw as Record<string, unknown>; const agentInstanceId = uuid(input.agentInstanceId, 'agent_instance_id');
  const hostBootId = uuid(input.hostBootId, 'host_boot_id'); const epoch = positiveInt(input.fencingEpoch, 'fencing_epoch');
  const sequence = positiveInt(input.sequence, 'heartbeat_sequence');
  return settings.db.$transaction(async tx => {
    const rows = await tx.$queryRaw<Array<{ activeAgentInstanceId: string | null; fencingEpoch: bigint; heartbeatSequence: bigint; leaseUntil: Date | null }>>(Prisma.sql`SELECT "activeAgentInstanceId"::text AS "activeAgentInstanceId", "fencingEpoch", "heartbeatSequence", "leaseUntil" FROM host_agent_registrations WHERE "stableHostIdentity"=${principal.hostId} AND status='ACTIVE' FOR UPDATE`);
    const host = rows[0];
    if (!host) fail(409, 'STALE_AGENT_INSTANCE');

    const certs = await tx.$queryRaw<Array<{
      status: string;
      notBefore: Date;
      notAfter: Date;
      overlapUntil: Date | null;
    }>>(Prisma.sql`
      SELECT status::text AS status, "notBefore", "notAfter", "overlapUntil"
      FROM host_agent_certificates
      WHERE "hostId"=${principal.hostId}
        AND fingerprint=${principal.certificateFingerprint}
        AND "certificateIdentity"=${principal.certificateIdentity}
      FOR SHARE
    `);

    const now = await clock(tx);
    const cert = certs[0];

    if (
      !cert ||
      !['ACTIVE', 'ROTATING'].includes(cert.status) ||
      cert.notBefore > now ||
      cert.notAfter <= now ||
      (cert.status === 'ROTATING' &&
        (!cert.overlapUntil || cert.overlapUntil <= now))
    ) {
      fail(403, 'HOST_CERTIFICATE_NOT_AUTHORIZED');
    }
    if (host.activeAgentInstanceId !== agentInstanceId || host.fencingEpoch !== epoch || !host.leaseUntil || host.leaseUntil <= now) fail(409, 'STALE_AGENT_INSTANCE');
    const incarnations = await tx.$queryRaw<Array<{ hostBootId: string; status: string; heartbeatSequence: bigint }>>(Prisma.sql`SELECT "hostBootId"::text AS "hostBootId", status::text AS status, "heartbeatSequence" FROM host_agent_incarnations WHERE "hostId"=${principal.hostId} AND "agentInstanceId"=${agentInstanceId}::uuid FOR UPDATE`);
    const inc = incarnations[0]; if (!inc || inc.status !== 'ACTIVE' || inc.hostBootId !== hostBootId) fail(409, 'STALE_AGENT_INSTANCE');
    if (sequence < inc.heartbeatSequence || sequence < host.heartbeatSequence) fail(409, 'HEARTBEAT_SEQUENCE_STALE');
    if (sequence === inc.heartbeatSequence && sequence !== 0n) return { state: 'ACTIVE', agentInstanceId, hostBootId, fencingEpoch: epoch.toString(), sequence: sequence.toString(), leaseUntil: host.leaseUntil!.toISOString() };
    const leaseUntil = new Date(now.getTime() + settings.leaseSeconds * 1000);
    await tx.$executeRaw(Prisma.sql`UPDATE host_agent_incarnations SET "heartbeatSequence"=${sequence}, "lastHeartbeatAt"=${now}, "leaseUntil"=${leaseUntil}, "updatedAt"=${now} WHERE "agentInstanceId"=${agentInstanceId}::uuid AND status='ACTIVE' AND "fencingEpoch"=${epoch}`);
    await tx.$executeRaw(Prisma.sql`UPDATE host_agent_registrations SET "heartbeatSequence"=${sequence}, "lastHeartbeatAt"=${now}, "leaseUntil"=${leaseUntil}, "updatedAt"=${now} WHERE "stableHostIdentity"=${principal.hostId} AND "activeAgentInstanceId"=${agentInstanceId}::uuid AND "fencingEpoch"=${epoch}`);
    return { state: 'ACTIVE', agentInstanceId, hostBootId, fencingEpoch: epoch.toString(), sequence: sequence.toString(), leaseUntil: leaseUntil.toISOString() };
  });
}

export async function authorizeWorkspace(principal: HostAgentPrincipal, raw: unknown, settings: HostAgentSettings) {
  const input = raw as Record<string, unknown>;
  const requestId = id(input.requestId, 'request_id'); const agentInstanceId = uuid(input.agentInstanceId, 'agent_instance_id');
  const hostBootId = uuid(input.hostBootId, 'host_boot_id'); const executionId = uuid(input.executionId, 'execution_id');
  const buildJobId = uuid(input.buildJobId, 'build_job_id'); const buildAttemptId = uuid(input.buildAttemptId, 'build_attempt_id');
  const generation = positiveInt(input.generation, 'generation');
  const fencingEpoch = positiveInt(input.fencingEpoch, 'fencing_epoch'); const workerId = id(input.workerId, 'worker_id');
  const workerBootId = id(input.workerBootId, 'worker_boot_id'); const leaseId = id(input.leaseId, 'lease_id');
  const resourcePolicyId = id(input.resourcePolicyId, 'resource_policy_id');
  if (typeof input.leaseToken !== 'string' || input.leaseToken.length < 16 || input.leaseToken.length > 512) fail(400, 'LEASE_TOKEN_INVALID');
  if (typeof input.policyDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.policyDigest)) fail(400, 'POLICY_DIGEST_INVALID');
  const leaseToken = input.leaseToken as string;
  const tokenDigest = sha256(leaseToken); const requestDigest = bodyDigest({ requestId, agentInstanceId, hostBootId, executionId, buildJobId, buildAttemptId, generation: generation.toString(), fencingEpoch: fencingEpoch.toString(), workerId, workerBootId, leaseId, leaseTokenDigest: tokenDigest.toString('hex'), resourcePolicyId, policyDigest: input.policyDigest });
  return settings.db.$transaction(async tx => {
    // Global lock order: WorkerRegistration → Parent → BuildJob → BuildAttempt → Reservation → HostAgentRegistration → idempotency receipt.
    const workers = await tx.$queryRaw<Array<{ stableHostIdentity: string; pool: string; profile: string; certificateIdentity: string; certificateFingerprint: string | null; bootId: string | null; ownerLeaseUntil: Date | null; status: string; draining: boolean; observedHealthy: boolean | null }>>(Prisma.sql`SELECT "stableHostIdentity", pool::text AS pool, profile, "certificateIdentity", "certificateFingerprint", "bootId", "ownerLeaseUntil", status::text AS status, draining, "observedHealthy" FROM worker_registrations WHERE "workerId"=${workerId} FOR UPDATE`);
    const worker = workers[0];
    const parents = await tx.$queryRaw<Array<{ status: string; gateClosedAt: Date | null; deadlineAt: Date; type: string; targetProfile: string; policyVersion: string }>>(Prisma.sql`SELECT status::text AS status, "gateClosedAt", "deadlineAt", type::text AS type, "targetProfile", "policyVersion" FROM interactive_executions WHERE id=${executionId}::uuid FOR UPDATE`);
    const jobs = await tx.$queryRaw<Array<{ executionId: string; status: string; profile: string; currentAttemptId: string | null; currentGeneration: bigint; deadlineAt: Date }>>(Prisma.sql`SELECT "executionId"::text AS "executionId", status::text AS status, profile, "currentAttemptId"::text AS "currentAttemptId", "currentGeneration", "deadlineAt" FROM build_jobs WHERE id=${buildJobId}::uuid FOR UPDATE`);
    const attempts = await tx.$queryRaw<Array<{ id: string; buildJobId: string; generation: bigint; workerId: string | null; workerBootId: string | null; leaseId: string | null; claimIdempotencyDigest: Buffer | null; leaseTokenDigest: Buffer | null; leaseTokenKeyVersion: string | null; leaseUntil: Date | null; fencedAt: Date | null; settlementStatus: string; currentReservationId: string | null }>>(Prisma.sql`SELECT id::text AS id, "buildJobId"::text AS "buildJobId", generation, "workerId", "workerBootId", "leaseId", "claimIdempotencyDigest", "leaseTokenDigest", "leaseTokenKeyVersion", "leaseUntil", "fencedAt", "settlementStatus"::text AS "settlementStatus", "currentReservationId"::text AS "currentReservationId" FROM build_attempts WHERE id=${buildAttemptId}::uuid FOR UPDATE`);
    const parent = parents[0]; const job = jobs[0]; const attempt = attempts[0]; const now = await clock(tx);
    let decisionCode: string | null = null;
    if (!worker || worker.pool !== 'BUILD' || worker.stableHostIdentity !== principal.hostId || worker.status !== 'ACTIVE' || worker.draining || worker.observedHealthy === false || !worker.certificateFingerprint || worker.bootId !== workerBootId || worker.profile !== (job?.profile ?? '')) decisionCode = 'WORKER_NOT_AUTHORIZED';
    const expectedSan = `spiffe://${settings.workerTrustDomain}/worker/${workerId}/pool/BUILD`;
    if (!decisionCode && worker!.certificateIdentity !== expectedSan) decisionCode = 'WORKER_CERTIFICATE_NOT_AUTHORIZED';
    if (!decisionCode && (!worker!.ownerLeaseUntil || worker!.ownerLeaseUntil <= now)) decisionCode = 'WORKER_OWNER_LEASE_EXPIRED';
    if (!parent || !job || !attempt || parent.gateClosedAt || parent.deadlineAt <= now || job.deadlineAt <= now || !['CREATED', 'BUILDING'].includes(parent.status)) decisionCode = decisionCode ?? 'PARENT_GATE_CLOSED';
    if (!decisionCode && (job!.executionId !== executionId || job!.status !== 'RUNNING' || job!.currentAttemptId !== buildAttemptId || job!.currentGeneration !== generation || attempt!.buildJobId !== buildJobId || attempt!.generation !== generation)) decisionCode = 'BUILD_GENERATION_STALE';
    if (!decisionCode && (attempt!.workerId !== workerId || attempt!.workerBootId !== workerBootId || attempt!.leaseId !== leaseId || !attempt!.leaseUntil || attempt!.leaseUntil <= now || attempt!.fencedAt || attempt!.settlementStatus !== 'PENDING')) decisionCode = 'BUILD_LEASE_INVALID';
    if (!decisionCode && (!attempt!.leaseTokenDigest || !attempt!.claimIdempotencyDigest || !settings.buildLeaseHmacKey || attempt!.leaseTokenKeyVersion !== settings.buildLeaseHmacKeyVersion)) decisionCode = 'BUILD_LEASE_TOKEN_INVALID';
    if (!decisionCode) {
      const leasePayload = ['judge-build-lease-token', settings.buildLeaseHmacKeyVersion, attempt!.id, attempt!.buildJobId,
        attempt!.generation.toString(), attempt!.workerId, attempt!.workerBootId, attempt!.leaseId,
        Buffer.from(attempt!.claimIdempotencyDigest!).toString('hex')].join('\0');
      const expectedToken = `${settings.buildLeaseHmacKeyVersion}.${createHmac('sha256', settings.buildLeaseHmacKey!).update(leasePayload).digest('base64url')}`;
      if (!equal(sha256(leaseToken), attempt!.leaseTokenDigest!) || !equal(sha256(expectedToken), attempt!.leaseTokenDigest!)) decisionCode = 'BUILD_LEASE_TOKEN_INVALID';
    }
    const reservations = attempt?.currentReservationId ? await tx.$queryRaw<Array<{ executionId: string; workerId: string | null; buildAttemptId: string | null; generation: bigint; profile: string; pool: string; status: string }>>(Prisma.sql`SELECT "executionId"::text AS "executionId", "workerId", "buildAttemptId"::text AS "buildAttemptId", generation, profile, pool::text AS pool, status::text AS status FROM execution_reservations WHERE id=${attempt.currentReservationId}::uuid FOR UPDATE`) : [];
    const reservation = reservations[0];
    if (!decisionCode && (!reservation || reservation.executionId !== executionId || reservation.workerId !== workerId || reservation.buildAttemptId !== buildAttemptId || reservation.generation !== generation || reservation.profile !== job!.profile || reservation.pool !== 'BUILD' || reservation.status !== 'CLAIMED')) decisionCode = 'BUILD_RESERVATION_INVALID';
    const hosts = await tx.$queryRaw<Array<{ status: string; activeAgentInstanceId: string | null; fencingEpoch: bigint; leaseUntil: Date | null; reconciliationReady: boolean; resourcePolicyId: string; resourcePolicyDigest: Buffer }>>(Prisma.sql`SELECT status::text AS status, "activeAgentInstanceId"::text AS "activeAgentInstanceId", "fencingEpoch", "leaseUntil", "reconciliationReady", "resourcePolicyId", "resourcePolicyDigest" FROM host_agent_registrations WHERE "stableHostIdentity"=${principal.hostId} FOR UPDATE`);
    const host = hosts[0];
    if (!decisionCode && (!host || host.status !== 'ACTIVE' || host.activeAgentInstanceId !== agentInstanceId || host.fencingEpoch !== fencingEpoch || !host.leaseUntil || host.leaseUntil <= now || !host.reconciliationReady)) decisionCode = 'STALE_AGENT_INSTANCE';
    const certs = await tx.$queryRaw<Array<{ status: string; notBefore: Date; notAfter: Date; overlapUntil: Date | null }>>(Prisma.sql`SELECT status::text AS status, "notBefore", "notAfter", "overlapUntil" FROM host_agent_certificates WHERE "hostId"=${principal.hostId} AND fingerprint=${principal.certificateFingerprint} AND "certificateIdentity"=${principal.certificateIdentity} FOR SHARE`);
    const cert = certs[0];
    if (!cert || !['ACTIVE', 'ROTATING'].includes(cert.status) || cert.notBefore > now || cert.notAfter <= now || (cert.status === 'ROTATING' && (!cert.overlapUntil || cert.overlapUntil <= now))) fail(403, 'HOST_CERTIFICATE_NOT_AUTHORIZED');
    const incarnations = await tx.$queryRaw<Array<{ status: string; hostBootId: string; fencingEpoch: bigint | null }>>(Prisma.sql`SELECT status::text AS status, "hostBootId"::text AS "hostBootId", "fencingEpoch" FROM host_agent_incarnations WHERE "hostId"=${principal.hostId} AND "agentInstanceId"=${agentInstanceId}::uuid FOR UPDATE`);
    if (!decisionCode && (!incarnations[0] || incarnations[0].status !== 'ACTIVE' || incarnations[0].hostBootId !== hostBootId || incarnations[0].fencingEpoch !== fencingEpoch)) decisionCode = 'STALE_AGENT_INSTANCE';
    if (!decisionCode && (!host || host.resourcePolicyId !== resourcePolicyId || !equal(host.resourcePolicyDigest, Buffer.from(input.policyDigest as string, 'hex')) || parent!.targetProfile !== job!.profile)) decisionCode = 'RESOURCE_POLICY_MISMATCH';
    const existing = await tx.$queryRaw<Array<{ id: string; requestDigest: Buffer; decision: string; decisionCode: string | null; workspaceId: string; expiresAt: Date | null }>>(Prisma.sql`SELECT id::text AS id, "requestDigest", decision::text AS decision, "decisionCode", "workspaceId"::text AS "workspaceId", "expiresAt" FROM host_workspace_authorizations WHERE "hostId"=${principal.hostId} AND "requestId"=${requestId} FOR UPDATE`);
    if (existing[0]) {
      if (!equal(existing[0].requestDigest, requestDigest)) fail(409, 'IDEMPOTENCY_CONFLICT');
      const usable = existing[0].decision === 'AUTHORIZED' && existing[0].expiresAt !== null && existing[0].expiresAt > now && decisionCode === null;
      return { authorizationId: existing[0].id, decision: existing[0].decision, decisionCode: existing[0].decisionCode, workspaceId: existing[0].decision === 'AUTHORIZED' ? existing[0].workspaceId : null, expiresAt: existing[0].expiresAt?.toISOString() ?? null, replayed: true, usable, currentUsabilityCode: usable ? null : decisionCode ?? (existing[0].decision === 'AUTHORIZED' ? 'AUTHORIZATION_EXPIRED' : existing[0].decisionCode) };
    }
    if (!decisionCode) {
      const prior = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id::text AS id FROM host_workspace_authorizations WHERE "buildAttemptId"=${buildAttemptId}::uuid AND generation=${generation} AND decision='AUTHORIZED'`);
      if (prior.length) decisionCode = 'ATTEMPT_ALREADY_AUTHORIZED';
    }
    // Persist an authenticated business decision even for denied requests. A matching FK tuple is required.
    if (!parent || !job || !attempt || !worker || !host || !incarnations[0] || !cert) fail(404, 'AUTHORIZATION_TARGET_NOT_FOUND');
    const authorizationId = randomUUID(); const workspaceId = randomUUID(); const expiresAt = decisionCode ? null : new Date(Math.min(now.getTime() + settings.authorizationSeconds * 1000, attempt.leaseUntil!.getTime(), worker.ownerLeaseUntil!.getTime(), host.leaseUntil!.getTime()));
    await tx.$executeRaw(Prisma.sql`INSERT INTO host_workspace_authorizations (id, "hostId", "certificateFingerprint", "agentInstanceId", "hostBootId", "fencingEpoch", "executionId", "buildJobId", "buildAttemptId", generation, "workerId", "workerBootId", "workspaceId", "resourcePolicyId", "policyDigest", "leaseId", "leaseTokenDigest", "requestId", "requestDigest", decision, "decisionCode", "authorizedAt", "expiresAt", "createdAt") VALUES (${authorizationId}::uuid, ${principal.hostId}, ${principal.certificateFingerprint}, ${agentInstanceId}::uuid, ${hostBootId}::uuid, ${fencingEpoch}, ${executionId}::uuid, ${buildJobId}::uuid, ${buildAttemptId}::uuid, ${generation}, ${workerId}, ${workerBootId}, ${workspaceId}::uuid, ${resourcePolicyId}, ${Buffer.from(input.policyDigest as string, 'hex')}, ${leaseId}, ${tokenDigest}, ${requestId}, ${requestDigest}, ${decisionCode ? 'DENIED' : 'AUTHORIZED'}::"HostWorkspaceAuthorizationDecision", ${decisionCode}, ${decisionCode ? null : now}, ${expiresAt}, ${now})`);
    return { authorizationId, decision: decisionCode ? 'DENIED' : 'AUTHORIZED', decisionCode, workspaceId: decisionCode ? null : workspaceId, expiresAt: expiresAt?.toISOString() ?? null, replayed: false, usable: decisionCode === null, currentUsabilityCode: decisionCode };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
