import { Prisma } from '@prisma/client';
import { HostAgentError, type HostAgentPrincipal, type HostAgentSettings } from './registration.service.js';

export type PollCommandsInput = {
  agentInstanceId: string;
  hostBootId: string;
  fencingEpoch: string;
  afterCursor?: string;
  limit?: number;
};

export type AckCommandInput = {
  agentInstanceId: string;
  hostBootId: string;
  fencingEpoch: string;
};

export type SettlementReportInput = {
  agentInstanceId: string;
  hostBootId: string;
  fencingEpoch: string;
  evidenceDigestHex: string;
  evidenceReference?: string;
  resourceCleanupVerified?: boolean;
};

export type SettleCommandInput = {
  commandId: string;
  hostId: string;
  settlementEvidenceId?: string;
};

type CommandRow = {
  commandId: string;
  hostId: string;
  executionId: string;
  buildJobId: string;
  buildAttemptId: string;
  generation: bigint;
  grantId: string;
  commandCursor: bigint;
  commandType: string;
  cancellationId: string;
  cancellationReason: string;
  status: string;
  deliveryCount: number;
  lastDeliveredAt: Date | null;
  acknowledgedAt: Date | null;
  settlementReportedAt: Date | null;
  settledAt: Date | null;
  evidenceDigest: Uint8Array | null;
  evidenceReference: string | null;
  resourceCleanupVerified?: boolean | null;
  stateVersion: bigint;
};

const fail = (status: number, code: string): never => {
  throw new HostAgentError(status, code);
};

const clock = async (tx: Prisma.TransactionClient) =>
  (await tx.$queryRaw<Array<{ now: Date }>>(Prisma.sql`SELECT clock_timestamp() AS now`))[0]!.now;

const nonNegative = (v: string): bigint => {
  if (!/^(0|[1-9][0-9]*)$/.test(v) || BigInt(v) > 9_223_372_036_854_775_807n) fail(400, 'REQUEST_INVALID');
  return BigInt(v);
};

async function verifyActiveCaller(
  tx: Prisma.TransactionClient,
  principal: HostAgentPrincipal,
  input: { agentInstanceId: string; hostBootId: string; fencingEpoch: string },
  now: Date,
): Promise<void> {
  const host = (await tx.$queryRaw<Array<{
    status: string;
    activeAgentInstanceId: string | null;
    fencingEpoch: bigint;
    leaseUntil: Date | null;
    reconciliationReady: boolean;
  }>>(Prisma.sql`
    SELECT status::text AS status, "activeAgentInstanceId"::text AS "activeAgentInstanceId",
           "fencingEpoch", "leaseUntil", "reconciliationReady"
    FROM host_agent_registrations
    WHERE "stableHostIdentity" = ${principal.hostId}
    FOR UPDATE
  `))[0] ?? null;

  const cert = (await tx.$queryRaw<Array<{
    status: string;
    notBefore: Date;
    notAfter: Date;
    overlapUntil: Date | null;
  }>>(Prisma.sql`
    SELECT status::text AS status, "notBefore", "notAfter", "overlapUntil"
    FROM host_agent_certificates
    WHERE "hostId" = ${principal.hostId}
      AND fingerprint = ${principal.certificateFingerprint}
      AND "certificateIdentity" = ${principal.certificateIdentity}
    FOR SHARE
  `))[0] ?? null;

  const inc = (await tx.$queryRaw<Array<{
    status: string;
    hostBootId: string;
    fencingEpoch: bigint | null;
  }>>(Prisma.sql`
    SELECT status::text AS status, "hostBootId"::text AS "hostBootId", "fencingEpoch"
    FROM host_agent_incarnations
    WHERE "hostId" = ${principal.hostId}
      AND "agentInstanceId" = ${input.agentInstanceId}::uuid
    FOR UPDATE
  `))[0] ?? null;

  if (
    !cert ||
    !['ACTIVE', 'ROTATING'].includes(cert.status) ||
    cert.notBefore > now ||
    cert.notAfter <= now ||
    (cert.status === 'ROTATING' && (!cert.overlapUntil || cert.overlapUntil <= now))
  ) {
    fail(403, 'HOST_CERTIFICATE_REVOKED');
  }

  if (
    !host ||
    host.status !== 'ACTIVE' ||
    host.activeAgentInstanceId !== input.agentInstanceId ||
    host.fencingEpoch.toString() !== input.fencingEpoch ||
    !inc ||
    inc.status !== 'ACTIVE' ||
    inc.hostBootId !== input.hostBootId ||
    inc.fencingEpoch?.toString() !== input.fencingEpoch
  ) {
    fail(409, 'STALE_AGENT_INSTANCE');
  }

  if (!host.leaseUntil || host.leaseUntil <= now || !host.reconciliationReady) {
    fail(409, 'HOST_AGENT_LEASE_INVALID');
  }
}

export async function pollHostAgentCommands(
  principal: HostAgentPrincipal,
  input: PollCommandsInput,
  settings: HostAgentSettings,
) {
  const afterCursor = nonNegative(input.afterCursor ?? '0');
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);

  return settings.db.$transaction(async (tx) => {
    const now = await clock(tx);
    await verifyActiveCaller(tx, principal, input, now);

    const rows = await tx.$queryRaw<CommandRow[]>(Prisma.sql`
      SELECT "commandId"::text AS "commandId", "hostId", "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId",
             generation, "grantId"::text AS "grantId", "commandCursor",
             "commandType"::text AS "commandType", "cancellationId",
             "cancellationReason"::text AS "cancellationReason",
             status::text AS status, "deliveryCount", "lastDeliveredAt", "acknowledgedAt", "stateVersion"
      FROM host_agent_commands
      WHERE "hostId" = ${principal.hostId}
        AND "commandCursor" > ${afterCursor}
        AND status IN ('AVAILABLE', 'DELIVERED')
      ORDER BY "commandCursor" ASC
      LIMIT ${limit}
      FOR UPDATE
    `);

    const delivered: Array<{
      commandId: string;
      commandCursor: string;
      commandType: string;
      cancellationId: string;
      cancellationReason: string;
      executionId: string;
      buildJobId: string;
      buildAttemptId: string;
      generation: string;
      grantId: string;
      status: string;
      deliveryCount: number;
      lastDeliveredAt: string;
      stateVersion: string;
    }> = [];

    for (const row of rows) {
      const updated = (await tx.$queryRaw<Array<{
        status: string;
        deliveryCount: number;
        lastDeliveredAt: Date;
        stateVersion: bigint;
      }>>(Prisma.sql`
        UPDATE host_agent_commands
        SET status = 'DELIVERED',
            "deliveryCount" = "deliveryCount" + 1,
            "lastDeliveredAt" = ${now},
            "stateVersion" = "stateVersion" + 1,
            "updatedAt" = ${now}
        WHERE "commandId" = ${row.commandId}::uuid
        RETURNING status::text AS status, "deliveryCount", "lastDeliveredAt", "stateVersion"
      `))[0]!;

      delivered.push({
        commandId: row.commandId,
        commandCursor: row.commandCursor.toString(),
        commandType: row.commandType,
        cancellationId: row.cancellationId,
        cancellationReason: row.cancellationReason,
        executionId: row.executionId,
        buildJobId: row.buildJobId,
        buildAttemptId: row.buildAttemptId,
        generation: row.generation.toString(),
        grantId: row.grantId,
        status: updated.status,
        deliveryCount: updated.deliveryCount,
        lastDeliveredAt: updated.lastDeliveredAt.toISOString(),
        stateVersion: updated.stateVersion.toString(),
      });
    }

    const nextCursor = delivered.length > 0
      ? delivered[delivered.length - 1]!.commandCursor
      : afterCursor.toString();

    return { commands: delivered, nextCursor };
  });
}

export async function acknowledgeHostAgentCommand(
  principal: HostAgentPrincipal,
  commandId: string,
  input: AckCommandInput,
  settings: HostAgentSettings,
) {
  return settings.db.$transaction(async (tx) => {
    const now = await clock(tx);
    await verifyActiveCaller(tx, principal, input, now);

    const row = (await tx.$queryRaw<CommandRow[]>(Prisma.sql`
      SELECT "commandId"::text AS "commandId", "hostId", "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId",
             generation, "grantId"::text AS "grantId", "commandCursor",
             "commandType"::text AS "commandType", "cancellationId",
             "cancellationReason"::text AS "cancellationReason",
             status::text AS status, "deliveryCount", "lastDeliveredAt", "acknowledgedAt",
             "settlementReportedAt", "settledAt", "evidenceDigest", "evidenceReference", "stateVersion"
      FROM host_agent_commands
      WHERE "commandId" = ${commandId}::uuid
        AND "hostId" = ${principal.hostId}
      FOR UPDATE
    `))[0] ?? null;

    if (!row) fail(404, 'COMMAND_NOT_FOUND');

    if (['ACKNOWLEDGED', 'SETTLEMENT_REPORTED', 'SETTLED'].includes(row.status)) {
      return {
        commandId: row.commandId,
        status: row.status,
        acknowledgedAt: row.acknowledgedAt ? row.acknowledgedAt.toISOString() : null,
        stateVersion: row.stateVersion.toString(),
        idempotentReplay: true,
      };
    }

    const updated = (await tx.$queryRaw<Array<{
      status: string;
      acknowledgedAt: Date;
      stateVersion: bigint;
    }>>(Prisma.sql`
      UPDATE host_agent_commands
      SET status = 'ACKNOWLEDGED',
          "acknowledgedAt" = ${now},
          "stateVersion" = "stateVersion" + 1,
          "updatedAt" = ${now}
      WHERE "commandId" = ${commandId}::uuid
      RETURNING status::text AS status, "acknowledgedAt", "stateVersion"
    `))[0]!;

    return {
      commandId: row.commandId,
      status: updated.status,
      acknowledgedAt: updated.acknowledgedAt.toISOString(),
      stateVersion: updated.stateVersion.toString(),
      idempotentReplay: false,
    };
  });
}


export async function reportHostAgentCommandSettlement(
  principal: HostAgentPrincipal,
  commandId: string,
  input: SettlementReportInput,
  settings: HostAgentSettings,
) {
  if (!/^[a-f0-9]{64}$/.test(input.evidenceDigestHex)) fail(400, 'REQUEST_INVALID');
  const evidenceDigest = Buffer.from(input.evidenceDigestHex, 'hex');
  const evidenceReference = input.evidenceReference ?? null;

  return settings.db.$transaction(async (tx) => {
    const now = await clock(tx);
    await verifyActiveCaller(tx, principal, input, now);

    const row = (await tx.$queryRaw<CommandRow[]>(Prisma.sql`
      SELECT "commandId"::text AS "commandId", "hostId", "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId",
             generation, "grantId"::text AS "grantId", "commandCursor",
             "commandType"::text AS "commandType", "cancellationId",
             "cancellationReason"::text AS "cancellationReason",
             status::text AS status, "deliveryCount", "lastDeliveredAt", "acknowledgedAt",
             "settlementReportedAt", "settledAt", "evidenceDigest", "evidenceReference",
             "resourceCleanupVerified", "stateVersion"
      FROM host_agent_commands
      WHERE "commandId" = ${commandId}::uuid
        AND "hostId" = ${principal.hostId}
      FOR UPDATE
    `))[0] ?? null;

    if (!row) fail(404, 'COMMAND_NOT_FOUND');

    if (input.resourceCleanupVerified === false) {
      fail(409, 'SETTLEMENT_CLEANUP_NOT_VERIFIED');
    }

    if (row.status === 'SETTLEMENT_REPORTED' || row.status === 'SETTLED') {
      const sameDigest = row.evidenceDigest !== null
        && Buffer.from(row.evidenceDigest).equals(evidenceDigest);
      const sameRef = row.evidenceReference === evidenceReference;
      const sameCleanup = (row.resourceCleanupVerified ?? null) === (input.resourceCleanupVerified ?? null);
      if (!sameDigest || !sameRef || !sameCleanup) fail(409, 'SETTLEMENT_EVIDENCE_CONFLICT');
      return {
        commandId: row.commandId,
        grantId: row.grantId,
        status: row.status,
        settlementReportedAt: row.settlementReportedAt ? row.settlementReportedAt.toISOString() : null,
        settledAt: row.settledAt ? row.settledAt.toISOString() : null,
        stateVersion: row.stateVersion.toString(),
        idempotentReplay: true,
      };
    }

    if (row.status !== 'ACKNOWLEDGED') fail(409, 'COMMAND_NOT_ACKNOWLEDGED');
    if (input.resourceCleanupVerified !== true) fail(409, 'SETTLEMENT_CLEANUP_NOT_VERIFIED');

    const updated = (await tx.$queryRaw<Array<{
      status: string;
      settlementReportedAt: Date;
      stateVersion: bigint;
    }>>(Prisma.sql`
      UPDATE host_agent_commands
      SET status = 'SETTLEMENT_REPORTED',
          "settlementReportedAt" = ${now},
          "evidenceDigest" = ${evidenceDigest},
          "evidenceReference" = ${evidenceReference},
          "resourceCleanupVerified" = true,
          "stateVersion" = "stateVersion" + 1,
          "updatedAt" = ${now}
      WHERE "commandId" = ${commandId}::uuid
      RETURNING status::text AS status, "settlementReportedAt", "stateVersion"
    `))[0]!;

    return {
      commandId: row.commandId,
      grantId: row.grantId,
      status: updated.status,
      settlementReportedAt: updated.settlementReportedAt.toISOString(),
      settledAt: null,
      stateVersion: updated.stateVersion.toString(),
      idempotentReplay: false,
    };
  });
}

export async function settleHostAgentCommand(
  input: SettleCommandInput,
  settings: HostAgentSettings,
) {
  return settings.db.$transaction(async (tx) => {
    const now = await clock(tx);

    const row = (await tx.$queryRaw<CommandRow[]>(Prisma.sql`
      SELECT "commandId"::text AS "commandId", "hostId", "executionId"::text AS "executionId",
             "buildJobId"::text AS "buildJobId", "buildAttemptId"::text AS "buildAttemptId",
             generation, "grantId"::text AS "grantId", "commandCursor",
             "commandType"::text AS "commandType", "cancellationId",
             "cancellationReason"::text AS "cancellationReason",
             status::text AS status, "deliveryCount", "lastDeliveredAt", "acknowledgedAt",
             "settlementReportedAt", "settledAt", "evidenceDigest", "evidenceReference", "stateVersion"
      FROM host_agent_commands
      WHERE "commandId" = ${input.commandId}::uuid
        AND "hostId" = ${input.hostId}
      FOR UPDATE
    `))[0] ?? null;

    if (!row) fail(404, 'COMMAND_NOT_FOUND');

    const grant = (await tx.$queryRaw<Array<{
      id: string;
      status: string;
      settledAt: Date | null;
      stateVersion: bigint;
    }>>(Prisma.sql`
      SELECT id::text AS id, status::text AS status, "settledAt", "stateVersion"
      FROM host_launch_grants
      WHERE id = ${row.grantId}::uuid
      FOR UPDATE
    `))[0] ?? null;

    if (!grant) fail(404, 'GRANT_NOT_FOUND');

    if (row.status === 'SETTLED') {
      return {
        commandId: row.commandId,
        grantId: row.grantId,
        status: row.status,
        grantStatus: grant.status,
        settledAt: row.settledAt ? row.settledAt.toISOString() : null,
        stateVersion: row.stateVersion.toString(),
        idempotentReplay: true,
      };
    }

    if (row.status !== 'SETTLEMENT_REPORTED') fail(409, 'COMMAND_NOT_SETTLEMENT_REPORTED');
    if (grant.status !== 'CANCEL_REQUESTED' && grant.status !== 'SETTLED') {
      fail(409, 'GRANT_NOT_CANCEL_REQUESTED');
    }

    const updatedCommand = (await tx.$queryRaw<Array<{
      status: string;
      settledAt: Date;
      stateVersion: bigint;
    }>>(Prisma.sql`
      UPDATE host_agent_commands
      SET status = 'SETTLED',
          "settledAt" = ${now},
          "stateVersion" = "stateVersion" + 1,
          "updatedAt" = ${now}
      WHERE "commandId" = ${input.commandId}::uuid
      RETURNING status::text AS status, "settledAt", "stateVersion"
    `))[0]!;

    let grantStatus = grant.status;
    if (grant.status === 'CANCEL_REQUESTED') {
      const evId = input.settlementEvidenceId?.trim() || null;
      const evDigest = row.evidenceDigest ? Buffer.from(row.evidenceDigest) : null;
      const evRef = row.evidenceReference?.trim() || null;
      const presentCount = [evId, evDigest, evRef].filter((v) => v !== null).length;
      if (presentCount !== 0 && presentCount !== 3) {
        fail(409, 'SETTLEMENT_EVIDENCE_INCOMPLETE');
      }
      const updatedGrant = (await tx.$queryRaw<Array<{ status: string }>>(Prisma.sql`
        UPDATE host_launch_grants
        SET status = 'SETTLED',
            "settledAt" = ${now},
            "settlementEvidenceId" = COALESCE("settlementEvidenceId", ${evId}),
            "settlementEvidenceDigest" = COALESCE("settlementEvidenceDigest", ${evDigest}),
            "settlementEvidenceReference" = COALESCE("settlementEvidenceReference", ${evRef}),
            "stateVersion" = "stateVersion" + 1,
            "updatedAt" = ${now}
        WHERE id = ${row.grantId}::uuid
        RETURNING status::text AS status
      `))[0]!;
      grantStatus = updatedGrant.status;
    }

    return {
      commandId: row.commandId,
      grantId: row.grantId,
      status: updatedCommand.status,
      grantStatus,
      settledAt: updatedCommand.settledAt.toISOString(),
      stateVersion: updatedCommand.stateVersion.toString(),
      idempotentReplay: false,
    };
  });
}
