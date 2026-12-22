# TASK 62.2-10 — Go Host-Agent Control Client (`poll`, `ack`, `settlement-report`)

- **Status:** `TASK_62.2-10_PASS`
- **Date:** 2026-12-19

## Changes
1. **`sandbox/worker/internal/hostagent/backend_control_client.go`**:
   - Added request/response structs and mTLS client methods matching the backend Zod schemas and strict JSON unmarshaling:
     - `PollCommands` → `POST /internal/host-agent/v1/commands/poll`
     - `AckCommand` → `POST /internal/host-agent/v1/commands/:commandId/ack`
     - `ReportCommandSettlement` → `POST /internal/host-agent/v1/commands/:commandId/settlement-report`
   - Enforced fail-closed client-side validation for `fencingEpoch`, `afterCursor`, `limit` (1–100), UUID fields, SHA-256 hex digest, and opaque `evidenceReference`.
2. **`sandbox/worker/internal/hostagent/backend_control_commands_test.go`**:
   - Added `TestBackendControlClientCommandLifecycle` covering `poll → ack → settlement-report` over TLS 1.3 with strict identity/payload verification.
   - Added `TestBackendControlClientCommandValidationAndConflict` covering fail-closed input validation (`ErrProtocolRequest`) and HTTP `409 SETTLEMENT_EVIDENCE_CONFLICT` decoding.

## Verification
- **Go unit/contract tests:** `cd sandbox/worker && go test -v ./internal/hostagent/...` — **PASS (`ok kltn-worker/internal/hostagent 0.464s`)**
