# TASK 62.2-7 — Cancellation Authority & Durable Cancellation Command Creation

- **Status:** `TASK_62.2-7_INTEGRATION_PASS`
- **Date:** 2026-12-19

## Changes
1. **`backend/src/persistence/execution-persistence.ts`**: `closeParentGate` transitions active `HostLaunchGrant` rows to `CANCEL_REQUESTED` and durably inserts `HostAgentCommand` (`CANCEL_BUILD`) in the same transaction.
2. **`backend/src/services/host-agent/launch-grant.service.ts`**:
   - Changed `worker_registrations` row lock in `lockAuthority` from `FOR UPDATE` to `FOR NO KEY UPDATE` to eliminate PostgreSQL deadlock `40P01` against FK `FOR KEY SHARE` locks taken during `closeParentGate`.
   - Mapped `grant.status === 'CANCEL_REQUESTED'` with a closed/expired/non-active parent gate to `409 PARENT_GATE_CLOSED` in `consumeHostLaunchGrant` (with explicit `!authority.parent` null guard).
3. **`backend/src/services/host-agent/private-server.ts`**: Temporary debug fields removed; error handler restored cleanly.
4. **`backend/tests/migrations.integration.test.mjs`**: Updated assertions for `CANCEL_REQUESTED` grant status and durable `CANCEL_BUILD` command creation.

## Verification
- **Build:** `cd backend && npm run build` (`tsc -p tsconfig.json`) — **PASS (0 errors)**
- **PostgreSQL Integration Test** (`tests/migrations.integration.test.mjs`, `RUN_POSTGRES_INTEGRATION=true`, `DOCKER_CONTEXT=desktop-linux`, image `sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c`):
  - `tests: 1`
  - `pass: 1`
  - `fail: 0`
  - `skipped: 0`
  - `duration_ms: 17338.289875`
