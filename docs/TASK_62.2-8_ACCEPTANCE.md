# TASK 62.2-8 — `CANCEL_BUILD` Command Dispatch, Consumption & Acknowledgement

- **Status:** `TASK_62.2-8_INTEGRATION_PASS`
- **Date:** 2026-12-19

## Changes
1. **`backend/src/services/host-agent/command.service.ts`**:
   - Implemented `pollHostAgentCommands` with active caller verification (mTLS certificate, `host`, `incarnation`, `fencingEpoch`, `leaseUntil`, `reconciliationReady`) via `settings.db.$transaction`.
   - Enforces at-least-once delivery for `CANCEL_BUILD` commands (`AVAILABLE` → `DELIVERED`, incrementing `deliveryCount` and `stateVersion`, ordered by `commandCursor`).
   - Implemented `acknowledgeHostAgentCommand` transitioning `AVAILABLE`/`DELIVERED` → `ACKNOWLEDGED` with idempotent replay support (`idempotentReplay: true` without overwriting `acknowledgedAt`).
2. **`backend/src/services/host-agent/private-server.ts`**:
   - Mounted `POST /internal/host-agent/v1/commands/poll` and `POST /internal/host-agent/v1/commands/:commandId/ack` with strict Zod request schemas.
3. **`backend/tests/migrations.integration.test.mjs`**:
   - Added end-to-end assertions for stale `fencingEpoch` rejection (`409 STALE_AGENT_INSTANCE`), initial poll delivery (`deliveryCount: 1`), redelivery (`deliveryCount: 2`), `afterCursor` filtering, ack transition to `ACKNOWLEDGED`, duplicate ack idempotency, and exclusion of acknowledged commands from subsequent polls.

## Verification
- **Build:** `cd backend && npm run build` (`tsc -p tsconfig.json`) — **PASS (0 errors)**
- **PostgreSQL Integration Test** (`tests/migrations.integration.test.mjs`, `RUN_POSTGRES_INTEGRATION=true`, `DOCKER_CONTEXT=desktop-linux`, image `sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c`):
  - `tests: 1`
  - `pass: 1`
  - `fail: 0`
  - `skipped: 0`
  - `duration_ms: 19702.492`
