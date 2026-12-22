# TASK 62.2-9 — `CANCEL_BUILD` Settlement Report & Grant Settlement

- **Status:** `TASK_62.2-9_INTEGRATION_PASS`
- **Date:** 2026-12-19

## Changes
1. **`backend/src/services/host-agent/command.service.ts`**:
   - Implemented `reportHostAgentCommandSettlement` with active caller verification (mTLS certificate, `host`, `incarnation`, `fencingEpoch`, `leaseUntil`, `reconciliationReady`).
   - Transitions `ACKNOWLEDGED` → `SETTLEMENT_REPORTED`, persisting `settlementReportedAt`, `evidenceDigest` (SHA-256), and `evidenceReference`.
   - Enforces idempotent replay when matching evidence is re-reported (`idempotentReplay: true`) and rejects conflicting evidence with `409 SETTLEMENT_EVIDENCE_CONFLICT`.
   - Implemented authority helper `settleHostAgentCommand` to transition `HostAgentCommand` (`SETTLEMENT_REPORTED` → `SETTLED`) and `HostLaunchGrant` (`CANCEL_REQUESTED` → `SETTLED`) in the same transaction, validating the 3-tuple evidence constraint (`settlementEvidenceId`, `settlementEvidenceDigest`, `settlementEvidenceReference`).
2. **`backend/src/services/host-agent/private-server.ts`**:
   - Mounted `POST /internal/host-agent/v1/commands/:commandId/settlement-report` with strict Zod request schema.
3. **`backend/tests/migrations.integration.test.mjs`**:
   - Added end-to-end assertions for stale `fencingEpoch` rejection (`409 STALE_AGENT_INSTANCE`), initial settlement report (`SETTLEMENT_REPORTED`), duplicate report idempotency, conflicting digest rejection (`409 SETTLEMENT_EVIDENCE_CONFLICT`), `runtime_settlement_evidence` fixture insert matching `guard_settlement_evidence_identity()` (including `fencedAt` when launched), `settleHostAgentCommand` closing both `host_agent_commands` and `host_launch_grants` to `SETTLED` with persisted evidence tuple, replay idempotency, and reusing that single evidence row during `settleAttemptFromEvidence` / `releaseReservationAfterSettlement`.

## Verification
- **Build:** `cd backend && npm run build` (`tsc -p tsconfig.json`) — **PASS (0 errors)**
- **PostgreSQL Integration Test** (`tests/migrations.integration.test.mjs`, `RUN_POSTGRES_INTEGRATION=true`, `DOCKER_CONTEXT=desktop-linux`, image `sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c`): **PASS**
