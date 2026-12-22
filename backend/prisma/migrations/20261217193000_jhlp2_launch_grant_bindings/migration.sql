-- Preserve historical permit bytes exactly. Refuse to label unknown historical payloads as JHLP/1.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "host_launch_grants"
    WHERE substring("permitPayload" FROM 1 FOR 20) <> decode('4a554447452d484f53542d5045524d4954000001', 'hex')
       OR octet_length("permitSignature") <> 64
       OR octet_length("permitDigest") <> 32
       OR length(btrim("signingKeyId")) = 0
  ) THEN
    RAISE EXCEPTION 'historical HostLaunchGrant format/key metadata is not safely classifiable as JHLP/1';
  END IF;
END $$;

ALTER TABLE "host_launch_grants"
  ADD COLUMN "permitFormatVersion" SMALLINT NOT NULL DEFAULT 1,
  ADD COLUMN "agentInstanceId" UUID,
  ADD COLUMN "hostBootId" UUID,
  ADD COLUMN "fencingEpoch" BIGINT,
  ADD COLUMN "workspaceAuthorizationId" UUID,
  ADD COLUMN "consumeReceiptId" UUID;

ALTER TABLE "host_launch_grants"
  ADD CONSTRAINT "host_launch_grants_agent_incarnation_fkey"
    FOREIGN KEY ("hostId", "agentInstanceId")
    REFERENCES "host_agent_incarnations" ("hostId", "agentInstanceId") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_launch_grants_workspace_authorization_fkey"
    FOREIGN KEY ("workspaceAuthorizationId")
    REFERENCES "host_workspace_authorizations" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "host_launch_grants_format_version_check"
    CHECK ("permitFormatVersion" IN (1, 2)),
  ADD CONSTRAINT "host_launch_grants_versioned_shape_check"
    CHECK (
      ("permitFormatVersion" = 1 AND "agentInstanceId" IS NULL AND "hostBootId" IS NULL
        AND "fencingEpoch" IS NULL AND "workspaceAuthorizationId" IS NULL AND "consumeReceiptId" IS NULL)
      OR
      ("permitFormatVersion" = 2 AND "agentInstanceId" IS NOT NULL AND "hostBootId" IS NOT NULL
        AND "fencingEpoch" > 0 AND "workspaceAuthorizationId" IS NOT NULL
        AND octet_length("policyDigest") = 32 AND octet_length("permitDigest") = 32
        AND octet_length("permitSignature") = 64
        AND substring("permitPayload" FROM 1 FOR 20) = decode('4a554447452d484f53542d5045524d4954000002', 'hex')
        AND ( ("consumeRequestId" IS NULL AND "consumeRequestDigest" IS NULL AND "consumedAt" IS NULL AND "consumeReceiptId" IS NULL)
          OR ("consumeRequestId" IS NOT NULL AND "consumeRequestDigest" IS NOT NULL AND "consumedAt" IS NOT NULL AND "consumeReceiptId" IS NOT NULL) )
      )
    ),
  ADD CONSTRAINT "host_launch_grants_v2_epoch_check"
    CHECK ("fencingEpoch" IS NULL OR "fencingEpoch" > 0);

CREATE UNIQUE INDEX "host_launch_grants_consume_receipt_key"
  ON "host_launch_grants"("consumeReceiptId");

CREATE INDEX "host_launch_grants_host_incarnation_status_idx"
  ON "host_launch_grants"("hostId", "agentInstanceId", "status", "expiresAt");

CREATE INDEX "host_launch_grants_workspace_authorization_idx"
  ON "host_launch_grants"("workspaceAuthorizationId");
