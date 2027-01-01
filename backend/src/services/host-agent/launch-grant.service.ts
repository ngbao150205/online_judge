import { createHash, createHmac, randomUUID, timingSafeEqual, verify as verifyEd25519 } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { PermitV2SigningConfig } from '../../security/host-agent/permit-crypto-v2.js';
import { canonicalizeLaunchPermitV2, decodeLaunchPermitV2Canonical, signLaunchPermitV2, verifyLaunchPermitV2 } from '../../security/host-agent/permit-crypto-v2.js';
import { launchGrantConsumptionRequestDigest, launchGrantIssuanceRequestDigest } from '../../security/host-agent/grant-request-digest.js';
import { HostAgentError, type HostAgentPrincipal } from './registration.service.js';
import { calculateGrantUsability } from './grant-usability.js';
import { recordBuildSlotsReleased } from '../../monitoring/metrics.js';

export type GrantSettings = {
  db: PrismaClient;
  buildLeaseHmacKey?: string;
  buildLeaseHmacKeyVersion: string;
  grantTtlSeconds: number;
  permitV2: PermitV2SigningConfig;
};
type IssueInput = {
  requestId: string; workspaceAuthorizationId: string; agentInstanceId: string; hostBootId: string; fencingEpoch: string;
  executionId: string; buildJobId: string; buildAttemptId: string; generation: string; workerId: string;
  workerBootId: string; leaseId: string; leaseToken: string;
};
type ConsumeInput = {
  requestId: string; agentInstanceId: string; hostBootId: string; fencingEpoch: string; workspaceAuthorizationId: string;
  executionId: string; buildJobId: string; buildAttemptId: string; generation: string; workspaceId: string; permitDigestHex: string;
};
type Authority = {
  worker: { stableHostIdentity: string; pool: string; profile: string; bootId: string | null; ownerLeaseUntil: Date | null; status: string; draining: boolean } | null;
  parent: { status: string; gateClosedAt: Date | null; deadlineAt: Date; targetProfile: string } | null;
  job: { executionId: string; status: string; profile: string; currentAttemptId: string | null; currentGeneration: bigint; deadlineAt: Date } | null;
  attempt: { buildJobId: string; generation: bigint; workerId: string | null; workerBootId: string | null; leaseId: string | null; leaseTokenDigest: Uint8Array | null; leaseTokenKeyVersion: string | null; claimIdempotencyDigest: Uint8Array | null; leaseUntil: Date | null; fencedAt: Date | null; settlementStatus: string; currentReservationId: string | null } | null;
  reservation: { id: string; executionId: string; workerId: string | null; buildAttemptId: string | null; generation: bigint; profile: string; pool: string; status: string } | null;
  host: { status: string; activeAgentInstanceId: string | null; fencingEpoch: bigint; leaseUntil: Date | null; reconciliationReady: boolean } | null;
  certificate: { status: string; notBefore: Date; notAfter: Date; overlapUntil: Date | null } | null;
  incarnation: { status: string; hostBootId: string; fencingEpoch: bigint | null } | null;
  authorization: { id: string; certificateFingerprint: string; agentInstanceId: string; hostBootId: string; fencingEpoch: bigint; executionId: string; buildJobId: string; buildAttemptId: string; generation: bigint; workerId: string; workerBootId: string; workspaceId: string; resourcePolicyId: string; policyDigest: Uint8Array; leaseId: string; leaseTokenDigest: Uint8Array; decision: string; expiresAt: Date | null } | null;
};
type GrantRow = {
  id: string; executionId: string; buildJobId: string; buildAttemptId: string; generation: bigint; hostId: string; workerId: string; workerBootId: string;
  workspaceId: string; leaseId: string; leaseTokenDigest: Uint8Array; leaseTokenKeyVersion: string; policyDigest: Uint8Array; signingKeyId: string;
  permitPayload: Uint8Array; permitSignature: Uint8Array; permitDigest: Uint8Array; issuanceRequestId: string; issuanceRequestDigest: Uint8Array;
  consumeRequestId: string | null; consumeRequestDigest: Uint8Array | null; consumedAt: Date | null; consumeReceiptId: string | null;
  status: string; issuedAt: Date; expiresAt: Date; permitFormatVersion: number; agentInstanceId: string | null; hostBootId: string | null;
  fencingEpoch: bigint | null; workspaceAuthorizationId: string | null;
  stateVersion: bigint;
};

const fail = (status: number, code: string): never => { throw new HostAgentError(status, code); };
const sha256 = (value: string | Uint8Array): Buffer => createHash('sha256').update(value).digest();
const eq = (a: Uint8Array | null | undefined, b: Uint8Array): boolean => Boolean(a && a.byteLength === b.byteLength && timingSafeEqual(Buffer.from(a), Buffer.from(b)));
const clock = async (tx: Prisma.TransactionClient) => (await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`))[0]!.now;
const positive = (v: string): bigint => { if (!/^[1-9][0-9]*$/.test(v) || BigInt(v) > 9_223_372_036_854_775_807n) fail(400, 'REQUEST_INVALID'); return BigInt(v); };

function leaseMatches(input: IssueInput, authority: Authority, settings: GrantSettings): boolean {
  const a = authority.attempt; if (!a?.leaseTokenDigest || !a.claimIdempotencyDigest || !a.leaseTokenKeyVersion || !settings.buildLeaseHmacKey) return false;
  if (a.leaseTokenKeyVersion !== settings.buildLeaseHmacKeyVersion || a.leaseId !== input.leaseId) return false;
  const payload = ['judge-build-lease-token', settings.buildLeaseHmacKeyVersion, input.buildAttemptId, input.buildJobId,
    input.generation, input.workerId, input.workerBootId, input.leaseId, Buffer.from(a.claimIdempotencyDigest).toString('hex')].join('\0');
  const expected = `${settings.buildLeaseHmacKeyVersion}.${createHmac('sha256', settings.buildLeaseHmacKey).update(payload).digest('base64url')}`;
  return eq(a.leaseTokenDigest, sha256(input.leaseToken)) && eq(a.leaseTokenDigest, sha256(expected));
}

async function lockAuthority(tx: Prisma.TransactionClient, principal: HostAgentPrincipal, input: {
  workerId: string; executionId: string; buildJobId: string; buildAttemptId: string; generation: string; agentInstanceId: string;
  hostBootId: string; fencingEpoch: string; workspaceAuthorizationId?: string;
}): Promise<Authority> {
  // Exact approved order: WorkerRegistration → Parent → BuildJob → BuildAttempt → Reservation → Host → certificate/incarnation → authorization.
  const worker = (await tx.$queryRaw<Authority['worker'][]>(Prisma.sql`SELECT "stableHostIdentity", pool::text AS pool, profile, "bootId", "ownerLeaseUntil", status::text AS status, draining FROM worker_registrations WHERE "workerId"=${input.workerId} FOR NO KEY UPDATE`))[0] ?? null;
  const parent = (await tx.$queryRaw<Authority['parent'][]>(Prisma.sql`SELECT status::text AS status, "gateClosedAt", "deadlineAt", "targetProfile" FROM interactive_executions WHERE id=${input.executionId}::uuid FOR UPDATE`))[0] ?? null;
  const job = (await tx.$queryRaw<Authority['job'][]>(Prisma.sql`SELECT "executionId"::text AS "executionId", status::text AS status, profile, "currentAttemptId"::text AS "currentAttemptId", "currentGeneration", "deadlineAt" FROM build_jobs WHERE id=${input.buildJobId}::uuid FOR UPDATE`))[0] ?? null;
  const attempt = (await tx.$queryRaw<Authority['attempt'][]>(Prisma.sql`SELECT "buildJobId"::text AS "buildJobId", generation, "workerId", "workerBootId", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion", "claimIdempotencyDigest", "leaseUntil", "fencedAt", "settlementStatus"::text AS "settlementStatus", "currentReservationId"::text AS "currentReservationId" FROM build_attempts WHERE id=${input.buildAttemptId}::uuid FOR UPDATE`))[0] ?? null;
  const reservation = attempt?.currentReservationId ? (await tx.$queryRaw<Authority['reservation'][]>(Prisma.sql`SELECT id::text AS id, "executionId"::text AS "executionId", "workerId", "buildAttemptId"::text AS "buildAttemptId", generation, profile, pool::text AS pool, status::text AS status FROM execution_reservations WHERE id=${attempt.currentReservationId}::uuid FOR UPDATE`))[0] ?? null : null;
  const host = (await tx.$queryRaw<Authority['host'][]>(Prisma.sql`SELECT status::text AS status, "activeAgentInstanceId"::text AS "activeAgentInstanceId", "fencingEpoch", "leaseUntil", "reconciliationReady" FROM host_agent_registrations WHERE "stableHostIdentity"=${principal.hostId} FOR UPDATE`))[0] ?? null;
  const certificate = (await tx.$queryRaw<Authority['certificate'][]>(Prisma.sql`SELECT status::text AS status, "notBefore", "notAfter", "overlapUntil" FROM host_agent_certificates WHERE "hostId"=${principal.hostId} AND fingerprint=${principal.certificateFingerprint} AND "certificateIdentity"=${principal.certificateIdentity} FOR SHARE`))[0] ?? null;
  const incarnation = (await tx.$queryRaw<Authority['incarnation'][]>(Prisma.sql`SELECT status::text AS status, "hostBootId"::text AS "hostBootId", "fencingEpoch" FROM host_agent_incarnations WHERE "hostId"=${principal.hostId} AND "agentInstanceId"=${input.agentInstanceId}::uuid FOR UPDATE`))[0] ?? null;
  let authorization: Authority['authorization'] = null;
  if (input.workspaceAuthorizationId) authorization = (await tx.$queryRaw<Authority['authorization'][]>(Prisma.sql`SELECT id::text AS id, "certificateFingerprint", "agentInstanceId"::text AS "agentInstanceId", "hostBootId"::text AS "hostBootId", "fencingEpoch", "executionId"::text AS "executionId", "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId", generation, "workerId", "workerBootId", "workspaceId"::text AS "workspaceId", "resourcePolicyId", "policyDigest", "leaseId", "leaseTokenDigest", decision::text AS decision, "expiresAt" FROM host_workspace_authorizations WHERE id=${input.workspaceAuthorizationId}::uuid AND "hostId"=${principal.hostId} FOR UPDATE`))[0] ?? null;
  return { worker, parent, job, attempt, reservation, host, certificate, incarnation, authorization };
}

function callerCode(principal: HostAgentPrincipal, input: { agentInstanceId: string; hostBootId: string; fencingEpoch: string }, a: Authority, now: Date): string | null {
  const cert = a.certificate, host = a.host, inc = a.incarnation;
  if (!cert || !['ACTIVE', 'ROTATING'].includes(cert.status) || cert.notBefore > now || cert.notAfter <= now
    || (cert.status === 'ROTATING' && (!cert.overlapUntil || cert.overlapUntil <= now))) fail(403, 'HOST_CERTIFICATE_REVOKED');
  if (!host || host.status !== 'ACTIVE' || host.activeAgentInstanceId !== input.agentInstanceId || host.fencingEpoch.toString() !== input.fencingEpoch
    || !inc || inc.status !== 'ACTIVE' || inc.hostBootId !== input.hostBootId || inc.fencingEpoch?.toString() !== input.fencingEpoch) fail(409, 'STALE_AGENT_INSTANCE');
  const activeHost = host!;
  return activeHost.leaseUntil && activeHost.leaseUntil > now && activeHost.reconciliationReady ? null : 'HOST_AGENT_LEASE_INVALID';
}

function currentAuthorityCode(input: IssueInput, a: Authority, now: Date, settings: GrantSettings): string | null {
  const w = a.worker, p = a.parent, j = a.job, b = a.attempt, r = a.reservation, h = a.host, auth = a.authorization;
  if (!w || w.pool !== 'BUILD') return 'WORKER_NOT_AUTHORIZED';
  if (w.status !== 'ACTIVE' || w.draining || w.bootId !== input.workerBootId || !w.ownerLeaseUntil || w.ownerLeaseUntil <= now) return 'WORKER_LEASE_INVALID';
  if (!p || p.gateClosedAt || p.deadlineAt <= now || !['CREATED', 'BUILDING'].includes(p.status)) return 'PARENT_GATE_CLOSED';
  if (!j || j.executionId !== input.executionId || j.status !== 'RUNNING' || j.currentAttemptId !== input.buildAttemptId || j.currentGeneration.toString() !== input.generation || j.deadlineAt <= now) return 'BUILD_GENERATION_STALE';
  if (!b || b.buildJobId !== input.buildJobId || b.generation.toString() !== input.generation || b.workerId !== input.workerId || b.workerBootId !== input.workerBootId || b.leaseId !== input.leaseId || !b.leaseUntil || b.leaseUntil <= now || b.fencedAt || b.settlementStatus !== 'PENDING') return 'BUILD_LEASE_INVALID';
  if (!r || r.executionId !== input.executionId || r.workerId !== input.workerId || r.buildAttemptId !== input.buildAttemptId || r.generation.toString() !== input.generation || r.profile !== j.profile || r.pool !== 'BUILD' || r.status !== 'CLAIMED') return 'BUILD_RESERVATION_INVALID';
  if (!h || h.status !== 'ACTIVE' || h.activeAgentInstanceId !== input.agentInstanceId || h.fencingEpoch.toString() !== input.fencingEpoch || !h.leaseUntil || h.leaseUntil <= now || !h.reconciliationReady) return 'STALE_AGENT_INSTANCE';
  if (!auth || auth.decision !== 'AUTHORIZED' || !auth.expiresAt || auth.expiresAt <= now) return 'WORKSPACE_AUTHORIZATION_INVALID';
  if (auth.agentInstanceId !== input.agentInstanceId || auth.hostBootId !== input.hostBootId || auth.fencingEpoch.toString() !== input.fencingEpoch
    || auth.executionId !== input.executionId || auth.buildJobId !== input.buildJobId || auth.buildAttemptId !== input.buildAttemptId || auth.generation.toString() !== input.generation
    || auth.workerId !== input.workerId || auth.workerBootId !== input.workerBootId || auth.leaseId !== input.leaseId) return 'WORKSPACE_AUTHORIZATION_MISMATCH';
  if (!leaseMatches(input, a, settings) || !eq(auth.leaseTokenDigest, sha256(input.leaseToken)) || !eq(b.leaseTokenDigest, auth.leaseTokenDigest)) return 'BUILD_LEASE_INVALID';
  return null;
}

function issueResponse(row: GrantRow, replayed: boolean, usability: string, code: string | null) {
  if (row.permitFormatVersion !== 2 || !Buffer.from(row.permitPayload).subarray(0, 20).equals(Buffer.from('JUDGE-HOST-PERMIT\0\0\x02', 'binary'))) fail(500, 'GRANT_FORMAT_METADATA_MISMATCH');
  const payload = decodeLaunchPermitV2Canonical(row.permitPayload);
  return { requestId: row.issuanceRequestId, grantId: row.id, replayed, currentUsability: usability, currentUsabilityCode: code,
    permit: { payload, digestHex: Buffer.from(row.permitDigest).toString('hex'), signatureBase64url: Buffer.from(row.permitSignature).toString('base64url') } };
}

export async function issueHostLaunchGrant(principal: HostAgentPrincipal, input: IssueInput, settings: GrantSettings) {
  const generation = positive(input.generation), epoch = positive(input.fencingEpoch);
  const leaseTokenDigest = sha256(input.leaseToken);
  return settings.db.$transaction(async tx => {
    const a = await lockAuthority(tx, principal, input);
    const now = await clock(tx);
    if (!a.worker || !a.parent || !a.job || !a.attempt || !a.host || !a.certificate || !a.incarnation || !a.authorization) fail(404, 'LAUNCH_AUTHORITY_NOT_FOUND');
    const worker = a.worker!; const parent = a.parent!; const job = a.job!; const attempt = a.attempt!; const host = a.host!; const authorization = a.authorization!; const incarnation = a.incarnation!;
    const caller = callerCode(principal, input, a, now);
    if (caller === 'HOST_AGENT_LEASE_INVALID') fail(409, 'STALE_AGENT_INSTANCE');
    const currentCode = currentAuthorityCode(input, a, now, settings);
    if (worker.stableHostIdentity !== principal.hostId) fail(409, 'WORKER_HOST_BINDING_INVALID');
    if (authorization.id !== input.workspaceAuthorizationId || authorization.certificateFingerprint !== principal.certificateFingerprint
      || host.fencingEpoch !== epoch || incarnation.fencingEpoch !== epoch) fail(409, 'STALE_AGENT_INSTANCE');
    const requestDigest = launchGrantIssuanceRequestDigest({ requestId: input.requestId, hostId: principal.hostId, workspaceAuthorizationId: input.workspaceAuthorizationId,
      agentInstanceId: input.agentInstanceId, hostBootId: input.hostBootId, fencingEpoch: input.fencingEpoch, executionId: input.executionId, buildJobId: input.buildJobId,
      buildAttemptId: input.buildAttemptId, generation: input.generation, workerId: input.workerId, workerBootId: input.workerBootId, leaseId: input.leaseId,
      leaseTokenSha256: leaseTokenDigest, workspaceId: authorization.workspaceId, policyDigest: authorization.policyDigest });
    const prior = (await tx.$queryRaw<GrantRow[]>(Prisma.sql`SELECT id::text AS id, "executionId"::text AS "executionId", "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId", generation, "hostId", "workerId", "workerBootId", "workspaceId"::text AS "workspaceId", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion", "policyDigest", "signingKeyId", "permitPayload", "permitSignature", "permitDigest", "issuanceRequestId", "issuanceRequestDigest", "consumeRequestId", "consumeRequestDigest", "consumedAt", "consumeReceiptId"::text AS "consumeReceiptId", status::text AS status, "issuedAt", "expiresAt", "permitFormatVersion", "agentInstanceId"::text AS "agentInstanceId", "hostBootId"::text AS "hostBootId", "fencingEpoch", "workspaceAuthorizationId"::text AS "workspaceAuthorizationId", "stateVersion" FROM host_launch_grants WHERE "hostId"=${principal.hostId} AND "issuanceRequestId"=${input.requestId} FOR UPDATE`))[0];
    if (prior) {
      if (!eq(prior.issuanceRequestDigest, requestDigest)) fail(409, 'IDEMPOTENCY_CONFLICT');
      if (prior.agentInstanceId !== input.agentInstanceId || prior.hostBootId !== input.hostBootId) fail(409, 'STALE_AGENT_INSTANCE');
      const usability = calculateGrantUsability(prior.status, prior.consumedAt, prior.expiresAt, currentCode, now);
      return issueResponse(prior, true, usability.currentUsability, usability.currentUsabilityCode);
    }
    if (currentCode) fail(409, currentCode);
    const existing = (await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`SELECT id::text AS id FROM host_launch_grants WHERE "buildAttemptId"=${input.buildAttemptId}::uuid AND generation=${generation} FOR UPDATE`))[0];
    if (existing) fail(409, 'GRANT_ALREADY_EXISTS');
    const bounds = [now.getTime() + Math.min(settings.grantTtlSeconds, Number(settings.permitV2.maxPermitLifetimeSeconds)) * 1000,
      parent.deadlineAt.getTime(), job.deadlineAt.getTime(), attempt.leaseUntil!.getTime(), worker.ownerLeaseUntil!.getTime(), host.leaseUntil!.getTime(), authorization.expiresAt!.getTime()];
    const expirySeconds = BigInt(Math.floor(Math.min(...bounds) / 1000));
    if (expirySeconds <= BigInt(Math.floor(now.getTime() / 1000))) fail(410, 'NO_USABLE_GRANT_LIFETIME');
    const grantId = randomUUID();
    const signed = signLaunchPermitV2({ grantId, hostId: principal.hostId, workerId: input.workerId, workerBootId: input.workerBootId, agentInstanceId: input.agentInstanceId,
      hostBootId: input.hostBootId, executionId: input.executionId, buildJobId: input.buildJobId, buildAttemptId: input.buildAttemptId,
      generation: input.generation, workspaceId: authorization.workspaceId, policyDigestHex: Buffer.from(authorization.policyDigest).toString('hex'), expiresAtUnixSeconds: expirySeconds.toString() }, settings.permitV2,
    BigInt(Math.floor(now.getTime() / 1000)));
    const canonical = canonicalizeLaunchPermitV2(signed.payload); const signature = Buffer.from(signed.signatureBase64url, 'base64url');
    await tx.$executeRaw(Prisma.sql`INSERT INTO host_launch_grants (id, "executionId", "buildJobId", "buildAttemptId", generation, "permitFormatVersion", "hostId", "agentInstanceId", "hostBootId", "fencingEpoch", "workspaceAuthorizationId", "workerId", "workerBootId", "workspaceId", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion", "policyDigest", "signingKeyId", "permitPayload", "permitSignature", "permitDigest", "issuanceRequestId", "issuanceRequestDigest", status, "issuedAt", "expiresAt", "stateVersion", "createdAt", "updatedAt") VALUES (${grantId}::uuid, ${input.executionId}::uuid, ${input.buildJobId}::uuid, ${input.buildAttemptId}::uuid, ${generation}, 2, ${principal.hostId}, ${input.agentInstanceId}::uuid, ${input.hostBootId}::uuid, ${epoch}, ${input.workspaceAuthorizationId}::uuid, ${input.workerId}, ${input.workerBootId}, ${authorization.workspaceId}::uuid, ${input.leaseId}, ${leaseTokenDigest}, ${attempt.leaseTokenKeyVersion}, ${authorization.policyDigest}, ${signed.payload.keyId}, ${canonical}, ${signature}, ${Buffer.from(signed.digestHex, 'hex')}, ${input.requestId}, ${requestDigest}, 'ISSUED', ${now}, ${new Date(Number(expirySeconds) * 1000)}, 0, ${now}, ${now})`);
    const row: GrantRow = { id: grantId, executionId: input.executionId, buildJobId: input.buildJobId, buildAttemptId: input.buildAttemptId, generation, hostId: principal.hostId,
      workerId: input.workerId, workerBootId: input.workerBootId, workspaceId: authorization.workspaceId, leaseId: input.leaseId, leaseTokenDigest,
      leaseTokenKeyVersion: attempt.leaseTokenKeyVersion!, policyDigest: authorization.policyDigest, signingKeyId: signed.payload.keyId, permitPayload: canonical,
      permitSignature: signature, permitDigest: Buffer.from(signed.digestHex, 'hex'), issuanceRequestId: input.requestId, issuanceRequestDigest: requestDigest,
      consumeRequestId: null, consumeRequestDigest: null, consumedAt: null, consumeReceiptId: null, status: 'ISSUED', stateVersion: 0n, issuedAt: now,
      expiresAt: new Date(Number(expirySeconds) * 1000), permitFormatVersion: 2, agentInstanceId: input.agentInstanceId, hostBootId: input.hostBootId,
      fencingEpoch: epoch, workspaceAuthorizationId: input.workspaceAuthorizationId };
    return issueResponse(row, false, 'USABLE', null);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

function receipt(row: GrantRow) {
  if (!row.consumeReceiptId || !row.consumedAt || !row.consumeRequestId || !row.agentInstanceId || !row.hostBootId || !row.fencingEpoch || !row.workspaceAuthorizationId) fail(500, 'GRANT_RECEIPT_INCONSISTENT');
  const receiptId = row.consumeReceiptId!, requestId = row.consumeRequestId!, agentInstanceId = row.agentInstanceId!;
  const hostBootId = row.hostBootId!, fencingEpoch = row.fencingEpoch!, workspaceAuthorizationId = row.workspaceAuthorizationId!, consumedAt = row.consumedAt!;
  return { receiptId, requestId, grantId: row.id, permitDigestHex: Buffer.from(row.permitDigest).toString('hex'), formatVersion: 2,
    hostId: row.hostId, agentInstanceId, hostBootId, fencingEpoch: fencingEpoch.toString(), executionId: row.executionId,
    buildJobId: row.buildJobId, buildAttemptId: row.buildAttemptId, generation: row.generation.toString(), workspaceAuthorizationId,
    workspaceId: row.workspaceId, consumedAt: consumedAt.toISOString() };
}

export async function consumeHostLaunchGrant(principal: HostAgentPrincipal, grantId: string, input: ConsumeInput, settings: GrantSettings) {
  const generation = positive(input.generation), epoch = positive(input.fencingEpoch), permitDigest = Buffer.from(input.permitDigestHex, 'hex');
  if (permitDigest.length !== 32 || !/^[a-f0-9]{64}$/.test(input.permitDigestHex)) fail(400, 'REQUEST_INVALID');
  return settings.db.$transaction(async tx => {
    // Preliminary unlocked read only discovers the first lock key. The row is revalidated after all locks are acquired in order.
    const initial = (await tx.$queryRaw<Array<{ workerId: string }>>(Prisma.sql`SELECT "workerId" FROM host_launch_grants WHERE id=${grantId}::uuid AND "hostId"=${principal.hostId}`))[0];
    if (!initial) fail(404, 'GRANT_NOT_FOUND');
    const authority = await lockAuthority(tx, principal, { ...input, workerId: initial.workerId });
    const now = await clock(tx);
    if (!authority.worker || !authority.parent || !authority.job || !authority.attempt || !authority.host || !authority.certificate || !authority.incarnation || !authority.authorization) fail(404, 'GRANT_NOT_FOUND');
    const authorization = authority.authorization!;
    if (authority.worker!.stableHostIdentity !== principal.hostId) fail(409, 'WORKER_HOST_BINDING_INVALID');
    const caller = callerCode(principal, input, authority, now);
    if (caller === 'HOST_AGENT_LEASE_INVALID') fail(409, 'STALE_AGENT_INSTANCE');
    const rows = await tx.$queryRaw<GrantRow[]>(Prisma.sql`SELECT id::text AS id, "executionId"::text AS "executionId", "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId", generation, "hostId", "workerId", "workerBootId", "workspaceId"::text AS "workspaceId", "leaseId", "leaseTokenDigest", "leaseTokenKeyVersion", "policyDigest", "signingKeyId", "permitPayload", "permitSignature", "permitDigest", "issuanceRequestId", "issuanceRequestDigest", "consumeRequestId", "consumeRequestDigest", "consumedAt", "consumeReceiptId"::text AS "consumeReceiptId", status::text AS status, "issuedAt", "expiresAt", "permitFormatVersion", "agentInstanceId"::text AS "agentInstanceId", "hostBootId"::text AS "hostBootId", "fencingEpoch", "workspaceAuthorizationId"::text AS "workspaceAuthorizationId", "stateVersion" FROM host_launch_grants WHERE id=${grantId}::uuid AND "hostId"=${principal.hostId} FOR UPDATE`);
    const grant = rows[0]; if (!grant) fail(404, 'GRANT_NOT_FOUND');
    if (grant.permitFormatVersion !== 2 || grant.agentInstanceId !== input.agentInstanceId || grant.hostBootId !== input.hostBootId || grant.fencingEpoch !== epoch
      || grant.executionId !== input.executionId || grant.buildJobId !== input.buildJobId || grant.buildAttemptId !== input.buildAttemptId || grant.generation !== generation
      || grant.workspaceId !== input.workspaceId || grant.workspaceAuthorizationId !== input.workspaceAuthorizationId || grant.workerId !== initial.workerId
      || authorization.id !== input.workspaceAuthorizationId || authorization.certificateFingerprint !== principal.certificateFingerprint) fail(409, 'GRANT_AUTHORITY_MISMATCH');
    // The request digest is only an idempotency key. Fresh consumption must also
    // prove that the caller supplied the digest of this locked, persisted permit.
    if (!eq(grant.permitDigest, permitDigest)) fail(409, 'GRANT_AUTHORITY_MISMATCH');
    const digest = launchGrantConsumptionRequestDigest({ requestId: input.requestId, hostId: principal.hostId, grantId, agentInstanceId: input.agentInstanceId,
      hostBootId: input.hostBootId, fencingEpoch: input.fencingEpoch, executionId: input.executionId, buildJobId: input.buildJobId, buildAttemptId: input.buildAttemptId,
      generation: input.generation, workspaceAuthorizationId: input.workspaceAuthorizationId, workspaceId: input.workspaceId, permitDigest });
    if (grant.status === 'CONSUMED' || grant.consumedAt) {
      if (grant.consumeRequestId !== input.requestId || !eq(grant.consumeRequestDigest, digest)) fail(409, 'GRANT_ALREADY_CONSUMED');
      return { replayed: true, receipt: receipt(grant) };
    }
    if (grant.status === 'CANCEL_REQUESTED' && (!authority.parent || authority.parent.gateClosedAt || authority.parent.deadlineAt <= now || !['CREATED', 'BUILDING'].includes(authority.parent.status))) fail(409, 'PARENT_GATE_CLOSED');
    if (grant.status !== 'ISSUED' || grant.consumeRequestId || grant.consumeReceiptId) fail(409, 'GRANT_NOT_ISSUABLE');
    if (grant.expiresAt <= now) fail(410, 'GRANT_EXPIRED');
    const issueInput = { ...input, requestId: grant.issuanceRequestId, leaseId: grant.leaseId, leaseToken: '' , workerId: grant.workerId, workerBootId: grant.workerBootId } as IssueInput;
    const currentCode = currentAuthorityCode(issueInput, authority, now, settings);
    // Consume does not receive or reconstruct the plaintext lease token. It compares durable lease bindings directly.
    const attempt = authority.attempt!, auth = authority.authorization!;
    if (currentCode && currentCode !== 'BUILD_LEASE_INVALID') fail(409, currentCode);
    // BUILD_LEASE_INVALID from currentAuthorityCode is expected because the
    // plaintext token is intentionally absent. Re-check all durable lease
    // conditions so expiry or fencing cannot be mistaken for a valid consume.
    if (!attempt.leaseUntil || attempt.leaseUntil <= now || attempt.fencedAt || attempt.settlementStatus !== 'PENDING'
      || attempt.workerId !== grant.workerId || attempt.workerBootId !== grant.workerBootId
      || !attempt.leaseTokenDigest || !eq(attempt.leaseTokenDigest, grant.leaseTokenDigest) || !eq(auth.leaseTokenDigest, grant.leaseTokenDigest)
      || attempt.leaseId !== grant.leaseId || attempt.leaseTokenKeyVersion !== grant.leaseTokenKeyVersion || attempt.workerBootId !== grant.workerBootId
      || attempt.generation !== grant.generation || authority.reservation?.workerId !== grant.workerId || auth.workspaceId !== grant.workspaceId
      || !eq(auth.policyDigest, grant.policyDigest)) fail(409, 'BUILD_LEASE_INVALID');
    const payload = decodeLaunchPermitV2Canonical(grant.permitPayload);
    const permit = { payload, digestHex: Buffer.from(grant.permitDigest).toString('hex'), signatureBase64url: Buffer.from(grant.permitSignature).toString('base64url') };
    verifyLaunchPermitV2(permit, settings.permitV2.verificationKeyRing, BigInt(Math.floor(now.getTime() / 1000)), Buffer.from(grant.permitDigest).toString('hex'));
    const signingKey = settings.permitV2.verificationKeyRing.get(grant.signingKeyId);
    if (payload.keyId !== grant.signingKeyId || !signingKey || !eq(sha256(grant.permitPayload), grant.permitDigest)
      || !verifyEd25519(null, Buffer.concat([Buffer.from('JUDGE-HOST-LAUNCH-GRANT-SIG\0', 'ascii'), grant.permitPayload]), signingKey, grant.permitSignature)) fail(409, 'GRANT_INTEGRITY_INVALID');
    const expectedClaims = { grantId: grant.id, hostId: principal.hostId, workerId: grant.workerId, workerBootId: grant.workerBootId, agentInstanceId: input.agentInstanceId,
      hostBootId: input.hostBootId, executionId: input.executionId, buildJobId: input.buildJobId, buildAttemptId: input.buildAttemptId, generation: input.generation,
      workspaceId: input.workspaceId, policyDigestHex: Buffer.from(grant.policyDigest).toString('hex'), keyId: grant.signingKeyId };
    for (const [key, value] of Object.entries(expectedClaims)) if ((payload as unknown as Record<string, unknown>)[key] !== value) fail(409, 'GRANT_INTEGRITY_INVALID');
    const consumedAt = now; const receiptId = randomUUID();
    const changed = await tx.$executeRaw(Prisma.sql`UPDATE host_launch_grants SET status='CONSUMED', "consumeRequestId"=${input.requestId}, "consumeRequestDigest"=${digest}, "consumeReceiptId"=${receiptId}::uuid, "consumedAt"=${consumedAt}, "stateVersion"="stateVersion"+1, "updatedAt"=${consumedAt} WHERE id=${grantId}::uuid AND status='ISSUED' AND "stateVersion"=${grant.stateVersion}`);
    if (changed !== 1) fail(409, 'GRANT_CONSUME_RACE');
    const consumed: GrantRow = { ...grant, status: 'CONSUMED', consumeRequestId: input.requestId, consumeRequestDigest: digest, consumeReceiptId: receiptId, consumedAt };
    return { replayed: false, receipt: receipt(consumed) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

type SettleInput = {
  agentInstanceId: string;
  hostBootId: string;
  fencingEpoch: string;
  evidenceDigestHex: string;
  evidenceReference: string;
  releaseReason: 'BUILD_COMPLETE' | 'BUILD_FAILED' | 'CANCELLED' | 'RECOVERY';
};

export async function settleHostLaunchGrant(
  principal: HostAgentPrincipal,
  grantId: string,
  input: SettleInput,
  settings: GrantSettings,
) {
  const epoch = positive(input.fencingEpoch);
  const evDigest = Buffer.from(input.evidenceDigestHex.toLowerCase(), 'hex');
  if (evDigest.length !== 32) return fail(400, 'REQUEST_INVALID');
  const evRef = input.evidenceReference.trim();
  if (!evRef) return fail(400, 'REQUEST_INVALID');

  let releasedSlots = 0;
  const outcome = await settings.db.$transaction(async tx => {
    releasedSlots = 0;
    const initial = (await tx.$queryRaw<Array<{
      executionId: string;
      buildJobId: string;
      buildAttemptId: string;
    }>>(Prisma.sql`
      SELECT "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId",
             "buildAttemptId"::text AS "buildAttemptId"
      FROM host_launch_grants
      WHERE id = ${grantId}::uuid
        AND "hostId" = ${principal.hostId}
    `))[0];
    if (!initial) return fail(404, 'GRANT_NOT_FOUND');

    const now = await clock(tx);

    const job = (await tx.$queryRaw<Array<{ id: string; executionId: string }>>(Prisma.sql`
      SELECT id::text AS id, "executionId"::text AS "executionId"
      FROM build_jobs
      WHERE id = ${initial.buildJobId}::uuid
      FOR SHARE
    `))[0];
    if (!job || job.executionId !== initial.executionId) return fail(409, 'GRANT_AUTHORITY_MISMATCH');

    const attempt = (await tx.$queryRaw<Array<{
      id: string;
      buildJobId: string;
      generation: bigint;
      runtimeIdentity: string | null;
      settlementStatus: string;
      currentReservationId: string | null;
    }>>(Prisma.sql`
      SELECT id::text AS id,
             "buildJobId"::text AS "buildJobId",
             generation,
             "runtimeIdentity",
             "settlementStatus"::text AS "settlementStatus",
             "currentReservationId"::text AS "currentReservationId"
      FROM build_attempts
      WHERE id = ${initial.buildAttemptId}::uuid
      FOR UPDATE
    `))[0];
    if (!attempt || attempt.buildJobId !== initial.buildJobId) return fail(409, 'GRANT_AUTHORITY_MISMATCH');

    const grant = (await tx.$queryRaw<Array<{
      id: string;
      executionId: string;
      buildJobId: string;
      buildAttemptId: string;
      generation: bigint;
      agentInstanceId: string | null;
      hostBootId: string | null;
      fencingEpoch: bigint | null;
      status: string;
      settlementEvidenceId: string | null;
      stateVersion: bigint;
    }>>(Prisma.sql`
      SELECT id::text AS id,
             "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId",
             "buildAttemptId"::text AS "buildAttemptId",
             generation,
             "agentInstanceId"::text AS "agentInstanceId",
             "hostBootId"::text AS "hostBootId",
             "fencingEpoch",
             status::text AS status,
             "settlementEvidenceId",
             "stateVersion"
      FROM host_launch_grants
      WHERE id = ${grantId}::uuid
        AND "hostId" = ${principal.hostId}
      FOR UPDATE
    `))[0];
    if (!grant) return fail(404, 'GRANT_NOT_FOUND');

    if (
      grant.executionId !== initial.executionId ||
      grant.buildJobId !== initial.buildJobId ||
      grant.buildAttemptId !== initial.buildAttemptId ||
      grant.generation !== attempt.generation ||
      grant.agentInstanceId !== input.agentInstanceId ||
      grant.hostBootId !== input.hostBootId ||
      grant.fencingEpoch !== epoch
    ) {
      return fail(409, 'GRANT_AUTHORITY_MISMATCH');
    }

    if (grant.status === 'SETTLED') {
      if (attempt.settlementStatus !== 'SETTLED') {
        await tx.$executeRaw(Prisma.sql`
          UPDATE build_attempts
          SET "fencedAt" = COALESCE("fencedAt", ${now}),
              "terminationVerifiedAt" = COALESCE("terminationVerifiedAt", ${now}),
              "settlementStatus" = 'SETTLED'::"RuntimeSettlementStatus",
              version = version + 1
          WHERE id = ${attempt.id}::uuid
            AND "settlementStatus" <> 'SETTLED'::"RuntimeSettlementStatus"
        `);
      }
      releasedSlots = await tx.$executeRaw(Prisma.sql`
        UPDATE execution_reservations
        SET status = 'RELEASED'::"ReservationStatus",
            "releasedAt" = COALESCE("releasedAt", ${now}),
            "evidenceRef" = COALESCE("evidenceRef", ${evRef})
        WHERE "buildAttemptId" = ${attempt.id}::uuid
          AND status IN ('RESERVED'::"ReservationStatus", 'CLAIMED'::"ReservationStatus")
      `);
      return {
        replayed: true,
        grantId: grant.id,
        status: 'SETTLED',
        settlementEvidenceId: grant.settlementEvidenceId,
        stateVersion: grant.stateVersion.toString(),
      };
    }

    if (grant.status !== 'CONSUMED' && grant.status !== 'CANCEL_REQUESTED') {
      return fail(409, 'GRANT_NOT_SETTLEABLE');
    }

    let evidenceId = grant.settlementEvidenceId;
    if (!evidenceId) {
      const existing = (await tx.$queryRaw<Array<{ evidenceId: string }>>(Prisma.sql`
        SELECT "evidenceId"
        FROM runtime_settlement_evidence
        WHERE "buildAttemptId" = ${attempt.id}::uuid
          AND generation = ${attempt.generation}
          AND settlement = 'SETTLED'::"RuntimeSettlementStatus"
        ORDER BY "observedAt" ASC
        LIMIT 1
        FOR SHARE
      `))[0];
      if (existing) {
        evidenceId = existing.evidenceId;
      } else {
        await tx.$executeRaw(Prisma.sql`
          UPDATE build_attempts
          SET "fencedAt" = COALESCE("fencedAt", ${now}),
              "terminationVerifiedAt" = COALESCE("terminationVerifiedAt", ${now})
          WHERE id = ${attempt.id}::uuid
            AND ("fencedAt" IS NULL OR "terminationVerifiedAt" IS NULL)
        `);
        evidenceId = `grant-settle:${grant.id}`;
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO runtime_settlement_evidence (
            id, "evidenceId", "executionId", generation, "runtimeIdentity",
            "buildAttemptId", "noLaunchVerified", "fencingVerified",
            "terminationVerified", "resourceCleanupVerified",
            "evidenceDigest", "evidenceRef", "observedAt", settlement
          ) VALUES (
            ${randomUUID()}::uuid,
            ${evidenceId},
            ${grant.executionId}::uuid,
            ${attempt.generation},
            ${attempt.runtimeIdentity},
            ${attempt.id}::uuid,
            FALSE,
            TRUE,
            TRUE,
            TRUE,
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
      UPDATE host_launch_grants
      SET status = 'SETTLED'::"HostLaunchGrantStatus",
          "settledAt" = COALESCE("settledAt", ${now}),
          "settlementEvidenceId" = COALESCE("settlementEvidenceId", ${evidenceId}),
          "settlementEvidenceDigest" = COALESCE("settlementEvidenceDigest", ${evDigest}),
          "settlementEvidenceReference" = COALESCE("settlementEvidenceReference", ${evRef}),
          "stateVersion" = "stateVersion" + 1,
          "updatedAt" = ${now}
      WHERE id = ${grant.id}::uuid
        AND "stateVersion" = ${grant.stateVersion}
    `);

    await tx.$executeRaw(Prisma.sql`
      UPDATE build_attempts
      SET "fencedAt" = COALESCE("fencedAt", ${now}),
          "terminationVerifiedAt" = COALESCE("terminationVerifiedAt", ${now}),
          "settlementStatus" = 'SETTLED'::"RuntimeSettlementStatus",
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

    return {
      replayed: false,
      grantId: grant.id,
      status: 'SETTLED',
      settlementEvidenceId: evidenceId,
      stateVersion: (grant.stateVersion + 1n).toString(),
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  if (releasedSlots > 0) recordBuildSlotsReleased('settle', releasedSlots);
  return outcome;
}

export type PregrantWorkspaceSettlement = {
  agentInstanceId: string;
  hostBootId: string;
  fencingEpoch: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  generation: string;
  workerId: string;
  workspaceAuthorizationId: string;
  workspaceId: string;
  cleanupReference: string;
};

/** Called by the active Host Agent after durable workspace removal. The same
 * authority locks as issuance make proving no grant and fencing atomic. */
export async function settlePregrantWorkspace(
  principal: HostAgentPrincipal,
  input: PregrantWorkspaceSettlement,
  settings: Pick<GrantSettings, 'db'>,
) {
  const generation = positive(input.generation);
  positive(input.fencingEpoch);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.cleanupReference)) fail(400, 'REQUEST_INVALID');
  const evidenceId = `pregrant-cleanup:${input.workspaceAuthorizationId}`;
  const result = await settings.db.$transaction(async tx => {
    const authority = await lockAuthority(tx, principal, input);
    const { job, attempt, reservation, authorization } = authority;
    if (callerCode(principal, input, authority, await clock(tx))) fail(409, 'STALE_AGENT_INSTANCE');
    if (!authority.parent || !job || job.executionId !== input.executionId ||
        !attempt || attempt.buildJobId !== input.buildJobId || attempt.generation !== generation ||
        !authorization || authorization.decision !== 'AUTHORIZED' ||
        authorization.executionId !== input.executionId || authorization.buildJobId !== input.buildJobId ||
        authorization.buildAttemptId !== input.buildAttemptId || authorization.generation !== generation ||
        authorization.workspaceId !== input.workspaceId || authorization.workerId !== input.workerId ||
        attempt.workerId !== input.workerId || attempt.workerBootId !== authorization.workerBootId ||
        attempt.leaseId !== authorization.leaseId) {
      return fail(409, 'PREGRANT_AUTHORITY_MISMATCH');
    }
    // A replacement incarnation on the same authenticated host can attest
    // cleanup from the host-local journal. The original authorization is immutable.
    const evidence = sha256(JSON.stringify([principal.hostId, input.executionId, input.buildJobId,
      input.buildAttemptId, input.generation, input.workspaceAuthorizationId, input.workspaceId,
      input.workerId, reservation?.id ?? null, input.cleanupReference]));
    const prior = await tx.runtimeSettlementEvidence.findUnique({ where: { evidenceId } });
    if (prior) {
      if (!eq(prior.evidenceDigest, evidence)) fail(409, 'PREGRANT_EVIDENCE_CONFLICT');
      return { replayed: true, evidenceId, released: 0 };
    }
    if (job.currentAttemptId !== input.buildAttemptId || job.currentGeneration !== generation ||
        !reservation || reservation.executionId !== input.executionId || reservation.buildAttemptId !== input.buildAttemptId ||
        reservation.workerId !== input.workerId || reservation.generation !== generation || reservation.pool !== 'BUILD' ||
        reservation.profile !== job.profile || reservation.status !== 'CLAIMED' || attempt.settlementStatus === 'SETTLED' ||
        !['RUNNING', 'FAILED', 'CANCELLED'].includes(job.status)) {
      return fail(409, 'PREGRANT_RESERVATION_MISMATCH');
    }
    const buildAttempt = await tx.buildAttempt.findUniqueOrThrow({ where: { id: input.buildAttemptId } });
    if (await tx.hostLaunchGrant.findFirst({
      where: { buildAttemptId: input.buildAttemptId, generation }, select: { id: true },
    })) return fail(409, 'PREGRANT_GRANT_EXISTS');
    if (await tx.hostWorkspaceAuthorization.count({
      where: { buildAttemptId: input.buildAttemptId, generation, decision: 'AUTHORIZED' },
    }) !== 1) return fail(409, 'PREGRANT_WORKSPACE_AMBIGUOUS');

    const now = await clock(tx);
    // The legacy launchGrantedAt column is written by Claim. Fence before
    // inserting evidence so the legacy trigger can verify the fenced branch.
    // Under the attempt lock, an absent JHLP grant proves no process existed.
    if (!buildAttempt.fencedAt) {
      await tx.buildAttempt.update({ where: { id: input.buildAttemptId }, data: { fencedAt: now } });
    }
    await tx.runtimeSettlementEvidence.create({ data: {
      evidenceId, evidenceRef: evidenceId, evidenceDigest: Uint8Array.from(evidence),
      executionId: input.executionId, buildAttemptId: input.buildAttemptId, generation,
      runtimeIdentity: buildAttempt.runtimeIdentity, noLaunchVerified: buildAttempt.launchGrantedAt === null,
      fencingVerified: true, terminationVerified: true,
      resourceCleanupVerified: true, settlement: 'SETTLED',
    } });
    await tx.buildAttempt.update({ where: { id: input.buildAttemptId }, data: {
      terminationVerifiedAt: buildAttempt.terminationVerifiedAt ?? now, completedAt: buildAttempt.completedAt ?? now,
      outcome: buildAttempt.outcome ?? 'SYSTEM_ERROR', settlementStatus: 'SETTLED', version: { increment: 1 },
    } });
    if (job.status === 'RUNNING') {
      await tx.buildJob.update({ where: { id: input.buildJobId }, data: {
        status: 'FAILED', failureKind: 'SYSTEM_ERROR', failureCode: 'PREGRANT_WORKSPACE_RELEASED',
        completedAt: now, version: { increment: 1 },
      } });
    }
    await tx.executionArtifact.updateMany({ where: { buildAttemptId: input.buildAttemptId, lifecycle: 'BUILDING' },
      data: { lifecycle: 'FAILED', quarantineCause: 'PREGRANT_WORKSPACE_RELEASED', versionGuard: { increment: 1 } } });
    const released = await tx.executionReservation.updateMany({ where: { id: reservation.id, status: 'CLAIMED' },
      data: { status: 'RELEASED', releasedAt: now, evidenceRef: evidenceId } });
    if (released.count !== 1) fail(409, 'PREGRANT_RESERVATION_MISMATCH');
    return { replayed: false, evidenceId, released: released.count };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  if (result.released) recordBuildSlotsReleased('settle', result.released);
  return { replayed: result.replayed, settlementEvidenceId: result.evidenceId };
}
