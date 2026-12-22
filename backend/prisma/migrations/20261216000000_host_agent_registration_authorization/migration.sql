BEGIN;

CREATE TYPE "HostAgentRegistrationStatus" AS ENUM ('PROVISIONED', 'ACTIVE', 'REVOKED');
CREATE TYPE "HostAgentCertificateStatus" AS ENUM ('PROVISIONED', 'ACTIVE', 'ROTATING', 'REVOKED');
CREATE TYPE "HostAgentIncarnationStatus" AS ENUM ('REGISTERED', 'ACTIVE', 'SUPERSEDED', 'REVOKED');
CREATE TYPE "HostWorkspaceAuthorizationDecision" AS ENUM ('AUTHORIZED', 'DENIED');

CREATE TABLE "host_agent_registrations" (
  "stableHostIdentity" TEXT NOT NULL,
  "status" "HostAgentRegistrationStatus" NOT NULL DEFAULT 'PROVISIONED',
  "activeAgentInstanceId" UUID,
  "fencingEpoch" BIGINT NOT NULL DEFAULT 0,
  "resourcePolicyId" TEXT NOT NULL,
  "resourcePolicyDigest" BYTEA NOT NULL,
  "heartbeatSequence" BIGINT NOT NULL DEFAULT 0,
  "lastHeartbeatAt" TIMESTAMPTZ(3),
  "leaseUntil" TIMESTAMPTZ(3),
  "reconciliationReady" BOOLEAN NOT NULL DEFAULT FALSE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "host_agent_registrations_pkey" PRIMARY KEY ("stableHostIdentity"),
  CONSTRAINT "host_agent_registrations_identity_check" CHECK (length(btrim("stableHostIdentity")) BETWEEN 1 AND 128 AND length(btrim("resourcePolicyId")) BETWEEN 1 AND 128),
  CONSTRAINT "host_agent_registrations_epoch_check" CHECK ("fencingEpoch" >= 0 AND "heartbeatSequence" >= 0),
  CONSTRAINT "host_agent_registrations_policy_digest_check" CHECK (octet_length("resourcePolicyDigest") = 32),
  CONSTRAINT "host_agent_registrations_active_state_check" CHECK (
    ("status" = 'PROVISIONED' AND "activeAgentInstanceId" IS NULL AND "leaseUntil" IS NULL)
    OR ("status" = 'ACTIVE' AND "activeAgentInstanceId" IS NOT NULL AND "leaseUntil" IS NOT NULL)
    OR "status" = 'REVOKED'
  )
);

CREATE TABLE "host_agent_certificates" (
  "id" UUID NOT NULL,
  "hostId" TEXT NOT NULL,
  "certificateIdentity" TEXT NOT NULL,
  "fingerprint" TEXT NOT NULL,
  "status" "HostAgentCertificateStatus" NOT NULL DEFAULT 'PROVISIONED',
  "notBefore" TIMESTAMPTZ(3) NOT NULL,
  "notAfter" TIMESTAMPTZ(3) NOT NULL,
  "overlapUntil" TIMESTAMPTZ(3),
  "provisionedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "revokedAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "host_agent_certificates_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "host_agent_certificates_host_fkey" FOREIGN KEY ("hostId") REFERENCES "host_agent_registrations"("stableHostIdentity") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_agent_certificates_fingerprint_check" CHECK ("fingerprint" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "host_agent_certificates_identity_check" CHECK (length(btrim("certificateIdentity")) BETWEEN 1 AND 512),
  CONSTRAINT "host_agent_certificates_validity_check" CHECK (
    "notAfter" > "notBefore" AND ("overlapUntil" IS NULL OR "overlapUntil" <= "notAfter")
    AND (("status" = 'REVOKED' AND "revokedAt" IS NOT NULL) OR ("status" <> 'REVOKED' AND "revokedAt" IS NULL))
  )
);
CREATE UNIQUE INDEX "host_agent_certificates_fingerprint_key" ON "host_agent_certificates"("fingerprint");
CREATE INDEX "host_agent_certificates_host_status_notAfter_idx" ON "host_agent_certificates"("hostId", "status", "notAfter");

CREATE TABLE "host_agent_incarnations" (
  "agentInstanceId" UUID NOT NULL,
  "hostId" TEXT NOT NULL,
  "hostBootId" UUID NOT NULL,
  "status" "HostAgentIncarnationStatus" NOT NULL DEFAULT 'REGISTERED',
  "fencingEpoch" BIGINT,
  "registrationRequestId" TEXT NOT NULL,
  "registrationRequestDigest" BYTEA NOT NULL,
  "activationRequestId" TEXT,
  "activationRequestDigest" BYTEA,
  "heartbeatSequence" BIGINT NOT NULL DEFAULT 0,
  "lastHeartbeatAt" TIMESTAMPTZ(3),
  "leaseUntil" TIMESTAMPTZ(3),
  "activatedAt" TIMESTAMPTZ(3),
  "supersededAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "host_agent_incarnations_pkey" PRIMARY KEY ("agentInstanceId"),
  CONSTRAINT "host_agent_incarnations_host_fkey" FOREIGN KEY ("hostId") REFERENCES "host_agent_registrations"("stableHostIdentity") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_agent_incarnations_request_check" CHECK (
    length(btrim("registrationRequestId")) BETWEEN 1 AND 128
    AND octet_length("registrationRequestDigest") = 32
    AND (("activationRequestId" IS NULL AND "activationRequestDigest" IS NULL)
      OR (length(btrim("activationRequestId")) BETWEEN 1 AND 128 AND octet_length("activationRequestDigest") = 32))
  ),
  CONSTRAINT "host_agent_incarnations_epoch_check" CHECK (
    "heartbeatSequence" >= 0 AND ("fencingEpoch" IS NULL OR "fencingEpoch" > 0)
  ),
  CONSTRAINT "host_agent_incarnations_state_check" CHECK (
    ("status" = 'REGISTERED' AND "fencingEpoch" IS NULL AND "activatedAt" IS NULL)
    OR ("status" = 'ACTIVE' AND "fencingEpoch" IS NOT NULL AND "activatedAt" IS NOT NULL AND "leaseUntil" IS NOT NULL)
    OR ("status" = 'SUPERSEDED' AND "fencingEpoch" IS NOT NULL AND "activatedAt" IS NOT NULL AND "supersededAt" IS NOT NULL)
    OR ("status" = 'REVOKED')
  )
);
CREATE UNIQUE INDEX "host_agent_incarnations_host_instance_key" ON "host_agent_incarnations"("hostId", "agentInstanceId");
CREATE UNIQUE INDEX "host_agent_incarnations_host_registration_request_key" ON "host_agent_incarnations"("hostId", "registrationRequestId");
CREATE UNIQUE INDEX "host_agent_incarnations_host_activation_request_key" ON "host_agent_incarnations"("hostId", "activationRequestId");
CREATE UNIQUE INDEX "host_agent_incarnations_one_active_per_host_idx" ON "host_agent_incarnations"("hostId") WHERE "status" = 'ACTIVE';
CREATE INDEX "host_agent_incarnations_host_status_lease_idx" ON "host_agent_incarnations"("hostId", "status", "leaseUntil");
ALTER TABLE "host_agent_registrations"
  ADD CONSTRAINT "host_agent_registrations_active_instance_fkey"
  FOREIGN KEY ("stableHostIdentity", "activeAgentInstanceId") REFERENCES "host_agent_incarnations"("hostId", "agentInstanceId") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "host_workspace_authorizations" (
  "id" UUID NOT NULL,
  "hostId" TEXT NOT NULL,
  "certificateFingerprint" TEXT NOT NULL,
  "agentInstanceId" UUID NOT NULL,
  "hostBootId" UUID NOT NULL,
  "fencingEpoch" BIGINT NOT NULL,
  "executionId" UUID NOT NULL,
  "buildJobId" UUID NOT NULL,
  "buildAttemptId" UUID NOT NULL,
  "generation" BIGINT NOT NULL,
  "workerId" TEXT NOT NULL,
  "workerBootId" TEXT NOT NULL,
  "workspaceId" UUID NOT NULL,
  "resourcePolicyId" TEXT NOT NULL,
  "policyDigest" BYTEA NOT NULL,
  "leaseId" TEXT NOT NULL,
  "leaseTokenDigest" BYTEA NOT NULL,
  "requestId" TEXT NOT NULL,
  "requestDigest" BYTEA NOT NULL,
  "decision" "HostWorkspaceAuthorizationDecision" NOT NULL,
  "decisionCode" TEXT,
  "authorizedAt" TIMESTAMPTZ(3),
  "expiresAt" TIMESTAMPTZ(3),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "host_workspace_authorizations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "host_workspace_authorizations_host_fkey" FOREIGN KEY ("hostId") REFERENCES "host_agent_registrations"("stableHostIdentity") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_certificate_fkey" FOREIGN KEY ("certificateFingerprint") REFERENCES "host_agent_certificates"("fingerprint") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_incarnation_fkey" FOREIGN KEY ("hostId", "agentInstanceId") REFERENCES "host_agent_incarnations"("hostId", "agentInstanceId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_execution_fkey" FOREIGN KEY ("executionId") REFERENCES "interactive_executions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_job_fkey" FOREIGN KEY ("buildJobId") REFERENCES "build_jobs"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_attempt_fkey" FOREIGN KEY ("buildAttemptId") REFERENCES "build_attempts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_worker_fkey" FOREIGN KEY ("workerId") REFERENCES "worker_registrations"("workerId") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "host_workspace_authorizations_identity_check" CHECK (
    "generation" > 0 AND "fencingEpoch" > 0 AND length(btrim("workerBootId")) > 0
    AND length(btrim("resourcePolicyId")) > 0 AND length(btrim("leaseId")) > 0
    AND length(btrim("requestId")) BETWEEN 1 AND 128
  ),
  CONSTRAINT "host_workspace_authorizations_digest_check" CHECK (
    octet_length("policyDigest") = 32 AND octet_length("leaseTokenDigest") = 32
    AND octet_length("requestDigest") = 32
  ),
  CONSTRAINT "host_workspace_authorizations_decision_check" CHECK (
    ("decision" = 'AUTHORIZED' AND "decisionCode" IS NULL AND "authorizedAt" IS NOT NULL AND "expiresAt" > "authorizedAt")
    OR ("decision" = 'DENIED' AND length(btrim("decisionCode")) > 0 AND "authorizedAt" IS NULL AND "expiresAt" IS NULL)
  )
);
CREATE UNIQUE INDEX "host_workspace_authorizations_host_request_key" ON "host_workspace_authorizations"("hostId", "requestId");
CREATE UNIQUE INDEX "host_workspace_authorizations_one_authorized_attempt_idx" ON "host_workspace_authorizations"("buildAttemptId", "generation") WHERE "decision" = 'AUTHORIZED';
CREATE INDEX "host_workspace_authorizations_host_created_idx" ON "host_workspace_authorizations"("hostId", "createdAt");
CREATE INDEX "host_workspace_authorizations_attempt_decision_idx" ON "host_workspace_authorizations"("buildAttemptId", "generation", "decision");
CREATE INDEX "host_workspace_authorizations_workspace_idx" ON "host_workspace_authorizations"("workspaceId");

COMMIT;
