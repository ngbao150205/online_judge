BEGIN;

ALTER TABLE "build_attempts"
  ADD COLUMN "claimIdempotencyDigest" BYTEA,
  ADD COLUMN "leaseTokenKeyVersion" TEXT,
  ADD COLUMN "renewalDigest" BYTEA;

ALTER TABLE "build_attempts"
  ADD CONSTRAINT "build_attempts_claim_digest_lengths_check"
    CHECK (("claimDigest" IS NULL OR octet_length("claimDigest") = 32)
      AND ("claimIdempotencyDigest" IS NULL OR octet_length("claimIdempotencyDigest") = 32)
      AND ("leaseTokenDigest" IS NULL OR octet_length("leaseTokenDigest") = 32)
      AND ("renewalDigest" IS NULL OR octet_length("renewalDigest") = 32)),
  ADD CONSTRAINT "build_attempts_claim_state_check"
    CHECK (("claimIdempotencyDigest" IS NULL AND "leaseTokenKeyVersion" IS NULL)
      OR ("claimIdempotencyDigest" IS NOT NULL AND "leaseTokenKeyVersion" IS NOT NULL
        AND "claimRequestId" IS NOT NULL AND "claimDigest" IS NOT NULL AND "leaseId" IS NOT NULL
        AND "leaseTokenDigest" IS NOT NULL AND "runtimeIdentity" IS NOT NULL
        AND "workerId" IS NOT NULL AND "workerBootId" IS NOT NULL AND "launchGrantedAt" IS NOT NULL));

COMMIT;
