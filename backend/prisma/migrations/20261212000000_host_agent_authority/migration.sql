BEGIN;

CREATE TYPE "HostLaunchGrantStatus" AS ENUM (
  'ISSUED',
  'CONSUMED',
  'CANCEL_REQUESTED',
  'SETTLED',
  'EXPIRED',
  'DENIED',
  'UNRESOLVED'
);

CREATE TYPE "HostAgentCommandType" AS ENUM ('CANCEL_BUILD');

CREATE TYPE "HostAgentCommandStatus" AS ENUM (
  'AVAILABLE',
  'DELIVERED',
  'ACKNOWLEDGED',
  'SETTLEMENT_REPORTED',
  'SETTLED'
);

CREATE TYPE "HostAgentCancellationReason" AS ENUM (
  'USER_STOP',
  'PARENT_DEADLINE',
  'WORKER_ABORT',
  'RECOVERY'
);

CREATE TABLE "host_launch_grants" (
  "id" UUID NOT NULL,
  "executionId" UUID NOT NULL,
  "buildJobId" UUID NOT NULL,
  "buildAttemptId" UUID NOT NULL,
  "generation" BIGINT NOT NULL,
  "hostId" TEXT NOT NULL,
  "workerId" TEXT NOT NULL,
  "workerBootId" TEXT NOT NULL,
  "workspaceId" UUID NOT NULL,
  "leaseId" TEXT NOT NULL,
  "leaseTokenDigest" BYTEA NOT NULL,
  "leaseTokenKeyVersion" TEXT NOT NULL,
  "policyDigest" BYTEA NOT NULL,
  "signingKeyId" TEXT NOT NULL,
  "permitPayload" BYTEA NOT NULL,
  "permitSignature" BYTEA NOT NULL,
  "permitDigest" BYTEA NOT NULL,
  "issuanceRequestId" TEXT NOT NULL,
  "issuanceRequestDigest" BYTEA NOT NULL,
  "consumeRequestId" TEXT,
  "consumeRequestDigest" BYTEA,
  "consumedAt" TIMESTAMPTZ(3),
  "status" "HostLaunchGrantStatus" NOT NULL DEFAULT 'ISSUED',
  "issuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "cancelRequestedAt" TIMESTAMPTZ(3),
  "settledAt" TIMESTAMPTZ(3),
  "stateVersion" BIGINT NOT NULL DEFAULT 0,
  "settlementEvidenceId" TEXT,
  "settlementEvidenceDigest" BYTEA,
  "settlementEvidenceReference" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "host_launch_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "host_launch_grants_generation_positive_check" CHECK ("generation" > 0),
  CONSTRAINT "host_launch_grants_state_version_check" CHECK ("stateVersion" >= 0),
  CONSTRAINT "host_launch_grants_digest_lengths_check" CHECK (
    octet_length("leaseTokenDigest") = 32
    AND octet_length("policyDigest") = 32
    AND octet_length("permitDigest") = 32
    AND octet_length("issuanceRequestDigest") = 32
    AND ("consumeRequestDigest" IS NULL OR octet_length("consumeRequestDigest") = 32)
    AND ("settlementEvidenceDigest" IS NULL OR octet_length("settlementEvidenceDigest") = 32)
  ),
  CONSTRAINT "host_launch_grants_permit_shape_check" CHECK (
    octet_length("permitPayload") > 0 AND octet_length("permitSignature") = 64
  ),
  CONSTRAINT "host_launch_grants_identity_fields_check" CHECK (
    length(btrim("hostId")) > 0
    AND length(btrim("workerId")) > 0
    AND length(btrim("workerBootId")) > 0
    AND length(btrim("leaseId")) > 0
    AND length(btrim("leaseTokenKeyVersion")) > 0
    AND length(btrim("signingKeyId")) > 0
    AND length(btrim("issuanceRequestId")) > 0
    AND ("consumeRequestId" IS NULL OR length(btrim("consumeRequestId")) > 0)
  ),
  CONSTRAINT "host_launch_grants_consume_identity_check" CHECK (
    ("consumeRequestId" IS NULL AND "consumeRequestDigest" IS NULL AND "consumedAt" IS NULL)
    OR ("consumeRequestId" IS NOT NULL AND "consumeRequestDigest" IS NOT NULL AND "consumedAt" IS NOT NULL)
  ),
  CONSTRAINT "host_launch_grants_settlement_evidence_check" CHECK (
    ("settlementEvidenceId" IS NULL AND "settlementEvidenceDigest" IS NULL AND "settlementEvidenceReference" IS NULL)
    OR ("settlementEvidenceId" IS NOT NULL AND length(btrim("settlementEvidenceId")) > 0
      AND "settlementEvidenceDigest" IS NOT NULL AND "settlementEvidenceReference" IS NOT NULL
      AND length(btrim("settlementEvidenceReference")) > 0)
  ),
  CONSTRAINT "host_launch_grants_timestamp_order_check" CHECK (
    "expiresAt" > "issuedAt"
    AND ("consumedAt" IS NULL OR "consumedAt" >= "issuedAt")
    AND ("cancelRequestedAt" IS NULL OR "cancelRequestedAt" >= "issuedAt")
    AND ("settledAt" IS NULL OR "settledAt" >= "issuedAt")
  ),
  CONSTRAINT "host_launch_grants_status_timestamp_check" CHECK (
    ("status" <> 'CONSUMED' OR "consumedAt" IS NOT NULL)
    AND ("status" <> 'CANCEL_REQUESTED' OR "cancelRequestedAt" IS NOT NULL)
    AND ("status" <> 'SETTLED' OR ("settledAt" IS NOT NULL AND "settlementEvidenceId" IS NOT NULL))
  )
);

CREATE TABLE "host_agent_commands" (
  "commandId" UUID NOT NULL,
  "hostId" TEXT NOT NULL,
  "executionId" UUID NOT NULL,
  "buildJobId" UUID NOT NULL,
  "buildAttemptId" UUID NOT NULL,
  "generation" BIGINT NOT NULL,
  "grantId" UUID NOT NULL,
  "commandCursor" BIGSERIAL NOT NULL,
  "commandType" "HostAgentCommandType" NOT NULL,
  "cancellationId" TEXT NOT NULL,
  "cancellationReason" "HostAgentCancellationReason" NOT NULL,
  "status" "HostAgentCommandStatus" NOT NULL DEFAULT 'AVAILABLE',
  "deliveryCount" INTEGER NOT NULL DEFAULT 0,
  "lastDeliveredAt" TIMESTAMPTZ(3),
  "acknowledgedAt" TIMESTAMPTZ(3),
  "settlementReportedAt" TIMESTAMPTZ(3),
  "settledAt" TIMESTAMPTZ(3),
  "evidenceDigest" BYTEA,
  "evidenceReference" TEXT,
  "stateVersion" BIGINT NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "host_agent_commands_pkey" PRIMARY KEY ("commandId"),
  CONSTRAINT "host_agent_commands_generation_positive_check" CHECK ("generation" > 0),
  CONSTRAINT "host_agent_commands_delivery_count_check" CHECK ("deliveryCount" >= 0),
  CONSTRAINT "host_agent_commands_state_version_check" CHECK ("stateVersion" >= 0),
  CONSTRAINT "host_agent_commands_identity_fields_check" CHECK (
    length(btrim("hostId")) > 0 AND length(btrim("cancellationId")) > 0
  ),
  CONSTRAINT "host_agent_commands_delivery_fact_check" CHECK (
    ("deliveryCount" = 0 AND "lastDeliveredAt" IS NULL)
    OR ("deliveryCount" > 0 AND "lastDeliveredAt" IS NOT NULL)
  ),
  CONSTRAINT "host_agent_commands_evidence_check" CHECK (
    ("settlementReportedAt" IS NULL AND "settledAt" IS NULL AND "evidenceDigest" IS NULL AND "evidenceReference" IS NULL)
    OR ("settlementReportedAt" IS NOT NULL AND "evidenceDigest" IS NOT NULL AND "evidenceReference" IS NOT NULL
      AND octet_length("evidenceDigest") = 32
      AND ("settledAt" IS NULL OR "settledAt" >= "settlementReportedAt"))
  ),
  CONSTRAINT "host_agent_commands_status_facts_check" CHECK (
    ("status" <> 'AVAILABLE' OR "deliveryCount" = 0)
    AND ("status" <> 'DELIVERED' OR ("deliveryCount" > 0 AND "acknowledgedAt" IS NULL))
    AND ("status" <> 'ACKNOWLEDGED' OR "acknowledgedAt" IS NOT NULL)
    AND ("status" <> 'SETTLEMENT_REPORTED' OR "settlementReportedAt" IS NOT NULL)
    AND ("status" <> 'SETTLED' OR ("settlementReportedAt" IS NOT NULL AND "settledAt" IS NOT NULL))
  ),
  CONSTRAINT "host_agent_commands_timestamp_order_check" CHECK (
    ("lastDeliveredAt" IS NULL OR "lastDeliveredAt" >= "createdAt")
    AND ("acknowledgedAt" IS NULL OR "acknowledgedAt" >= "createdAt")
    AND ("settlementReportedAt" IS NULL OR "settlementReportedAt" >= "createdAt")
    AND ("settledAt" IS NULL OR "settledAt" >= "createdAt")
  )
);

CREATE UNIQUE INDEX "host_launch_grants_buildAttemptId_generation_key"
  ON "host_launch_grants"("buildAttemptId", "generation");
CREATE UNIQUE INDEX "host_launch_grants_hostId_issuanceRequestId_key"
  ON "host_launch_grants"("hostId", "issuanceRequestId");
CREATE UNIQUE INDEX "host_launch_grants_hostId_consumeRequestId_key"
  ON "host_launch_grants"("hostId", "consumeRequestId");
CREATE UNIQUE INDEX "host_launch_grants_settlementEvidenceId_key"
  ON "host_launch_grants"("settlementEvidenceId");
CREATE INDEX "host_launch_grants_hostId_status_expiresAt_idx"
  ON "host_launch_grants"("hostId", "status", "expiresAt");
CREATE INDEX "host_launch_grants_executionId_createdAt_idx"
  ON "host_launch_grants"("executionId", "createdAt");
CREATE INDEX "host_launch_grants_buildJobId_generation_idx"
  ON "host_launch_grants"("buildJobId", "generation");

CREATE UNIQUE INDEX "host_agent_commands_hostId_commandCursor_key"
  ON "host_agent_commands"("hostId", "commandCursor");
CREATE UNIQUE INDEX "host_agent_commands_hostId_cancellationId_key"
  ON "host_agent_commands"("hostId", "cancellationId");
CREATE INDEX "host_agent_commands_hostId_status_commandCursor_idx"
  ON "host_agent_commands"("hostId", "status", "commandCursor");
CREATE INDEX "host_agent_commands_executionId_createdAt_idx"
  ON "host_agent_commands"("executionId", "createdAt");
CREATE INDEX "host_agent_commands_buildAttemptId_generation_idx"
  ON "host_agent_commands"("buildAttemptId", "generation");
CREATE INDEX "host_agent_commands_grantId_idx"
  ON "host_agent_commands"("grantId");

ALTER TABLE "host_launch_grants"
  ADD CONSTRAINT "host_launch_grants_executionId_fkey"
    FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_launch_grants_buildJobId_fkey"
    FOREIGN KEY ("buildJobId") REFERENCES "build_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_launch_grants_buildAttemptId_fkey"
    FOREIGN KEY ("buildAttemptId") REFERENCES "build_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_launch_grants_hostId_fkey"
    FOREIGN KEY ("hostId") REFERENCES "worker_registrations"("stableHostIdentity") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_launch_grants_settlementEvidenceId_fkey"
    FOREIGN KEY ("settlementEvidenceId") REFERENCES "runtime_settlement_evidence"("evidenceId") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "host_agent_commands"
  ADD CONSTRAINT "host_agent_commands_hostId_fkey"
    FOREIGN KEY ("hostId") REFERENCES "worker_registrations"("stableHostIdentity") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_agent_commands_executionId_fkey"
    FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_agent_commands_buildJobId_fkey"
    FOREIGN KEY ("buildJobId") REFERENCES "build_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_agent_commands_buildAttemptId_fkey"
    FOREIGN KEY ("buildAttemptId") REFERENCES "build_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_agent_commands_grantId_fkey"
    FOREIGN KEY ("grantId") REFERENCES "host_launch_grants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
