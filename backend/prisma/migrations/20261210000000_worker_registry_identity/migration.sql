-- BE-2.3.1: additive worker identity constraints. Existing execution history is untouched.
BEGIN;
ALTER TABLE "worker_registrations"
  ALTER COLUMN "bootId" DROP NOT NULL,
  ADD COLUMN "certificateFingerprint" TEXT,
  ADD COLUMN "observedCapacity" JSONB,
  ADD COLUMN "observedHealthy" BOOLEAN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "worker_registrations"
    GROUP BY "stableHostIdentity" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'BE-2.3.1 migration blocked: duplicate worker stableHostIdentity values must be resolved out of band';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "worker_registrations"
    GROUP BY "certificateIdentity" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'BE-2.3.1 migration blocked: duplicate worker certificateIdentity values must be resolved out of band';
  END IF;
END $$;

CREATE UNIQUE INDEX "worker_registrations_stableHostIdentity_key"
  ON "worker_registrations"("stableHostIdentity");
CREATE UNIQUE INDEX "worker_registrations_certificateIdentity_key"
  ON "worker_registrations"("certificateIdentity");
CREATE UNIQUE INDEX "worker_registrations_certificateFingerprint_key"
  ON "worker_registrations"("certificateFingerprint");

ALTER TABLE "worker_registrations"
  ADD CONSTRAINT "worker_registrations_certificateFingerprint_format_check"
  CHECK ("certificateFingerprint" IS NULL OR "certificateFingerprint" ~ '^[a-f0-9]{64}$');

COMMIT;
