# TASK 62.2-5 — Final Acceptance

**Status:** `FUNCTIONALLY_ACCEPTED_WITH_DOCUMENTED_LIMITATIONS`  
**Repository checkpoint:** `backend-dev` at `e9f40524b39b5fee48fd7e94e8f887cb35118584`  
**Scope:** Host Agent Registration and Workspace Authorization on the verified Backend, disposable PostgreSQL, private mTLS and Go/macOS test paths.

This record captures functional acceptance for the scope above. It is not production readiness approval and does not accept Linux amd64, EKS, or end-to-end Build execution.

## 1. Accepted scope

- Host Agent registration, activation, incarnation identity, fencing epoch and heartbeat.
- Host Agent certificate identity, revocation and rotation checks.
- Dedicated private mTLS Backend control API.
- Workspace authorization with Worker, Parent, BuildJob, BuildAttempt, lease, reservation, Host and Agent-incarnation checks.
- PostgreSQL transaction, idempotency and replay behavior covered by the disposable integration run.
- Go Host Agent Backend Control Client regression on macOS.

## 2. Verification results

| Verification | Result | Evidence note |
|---|---|---|
| Prisma Schema Validation | PASS* | Reported in the supplied acceptance results; a separate raw validation log was not present in the named checkpoints. |
| Prisma Client Generation | PASS* | Reported in the supplied acceptance results; a separate raw generation log was not present in the named checkpoints. |
| TypeScript Typecheck | PASS* | Reported in the supplied acceptance results; no separate typecheck log was found. |
| Backend Build | PASS | Included in the final sequential Backend regression command, which starts with `npm run build`. |
| PostgreSQL Fresh SQL Migration | PASS | Fresh disposable deployment log applies all 14 migrations successfully. |
| PostgreSQL Legacy SQL Migration | PASS | Legacy log applies the 7 original migrations, then the 7 remaining migrations. |
| PostgreSQL Integration | PASS | `migrations.integration.test.mjs`: 1 test passed, 0 failed. |
| Private mTLS Integration | PASS | Covered by the successful PostgreSQL integration scenario and its live TLS test client/server. |
| Host Agent Registration and Fencing | PASS | Covered by the successful PostgreSQL integration scenario. |
| Host Agent Workspace Authorization | PASS | Covered by the successful PostgreSQL integration scenario, including authorization and Stop race checks. |
| Go Host Agent Regression on macOS | PASS | `go test` for `internal/hostagent` completed with `PASS`. This is not Linux SO_PEERCRED acceptance. |
| Sequential Backend Regression | PASS | 55 tests: 53 passed, 0 failed, 2 skipped. |
| Prisma Fresh Deployment | PASS | 14 migrations applied; the second deployment reports no pending migrations. |
| Prisma Legacy Upgrade | PASS | 7 legacy migrations plus 7 new migrations applied; 9 representative business records preserved. |
| Migration SHA-256 | PASS | Expected and applied migration manifests contain matching checksums for all 14 migrations. |
| Migration History | PASS | Fresh database history contains 14 successful records; legacy history retains the original 7 and records the 7 upgrades. |
| Migration Redeployment Idempotency | PASS | Fresh and legacy redeploy logs report no pending migrations; captured legacy business snapshots match before/after and after redeploy. |
| Disposable Environment Cleanup | PASS* | Reported in the supplied acceptance results; a standalone cleanup transcript was not present in the named checkpoints. |

`PASS*` denotes an owner-supplied result for which the named checkpoint set did not contain a separate raw command log. It is recorded as supplied, not represented as independently reproduced in this documentation task.

### Named evidence checkpoints

Base directory: `~/62.2-5-checkpoints/` (resolved as `/Users/nbao/62.2-5-checkpoints/` on this host):

- Original source checkpoint: `62.2-5-20261217-003205`
- Build Lease Token correction: `62.2-5-20261217-142555-lease-token-encoding.kwOLXG`
- PostgreSQL and mTLS Integration: `62.2-5-20261217-144140-mtls-assertion.7D4cF4`
- Backend Regression: `62.2-5-20261217-145430-full-regression.Pd7Ymw`
- Prisma Fresh Deployment: `62.2-5-20261217-150021-prisma-fresh-retry.lCwfWA`
- Prisma Legacy Upgrade: `62.2-5-20261217-150720-prisma-legacy-retry.7Bu7n6`

### Regression scope

The final sequential Backend run reports 55 tests, 53 pass, 0 fail and 2 skip. PostgreSQL integration was run separately and passed. Real Redis integration was intentionally skipped and is outside the verified scope of this run. Parallel Backend regression stability has not been established.

### Fresh database evidence

- 14 migrations applied successfully to the disposable fresh database.
- 14 valid migration history records and matching source checksums were captured.
- Redeployment had no pending migrations.
- The registration/incarnation indexes and foreign-key checks are asserted by the migration integration test; that test passed.

- No failed or rolled-back migrations were recorded in the fresh migration history.

### Legacy upgrade evidence

- The isolated legacy database started with the 7 original migrations.
- 9 representative legacy business records were seeded across the captured business tables.
- The remaining 7 migrations applied successfully.
- Captured business values and the original migration history remained unchanged through upgrade and redeployment.
- The final migration history contains 14 valid migrations with checksums matching source.

## 3. Contract preservation

The original source archive is `/Users/nbao/62.2-5-checkpoints/62.2-5-20261217-003205/62.2-5-source.tar.gz`. Its SHA-256 matches the adjacent `archive-sha256.txt` manifest.

The original source manifest matches 62 of 65 listed current files. The three differing files are the Prisma schema, Host Agent registration service and migration integration test, which contain milestone implementation changes. This whole-manifest comparison is distinct from the protected-contract comparison below.

Protected-contract comparison summary:

- Unchanged: 12 files
- Changed: 0 files
- Baseline not available: 4 files

The 12 protected contract files below match their original manifest hashes:

- Worker gRPC authentication, Worker Control, Worker Registration, Worker Registry Persistence, Worker gRPC Server and Worker Types.
- Worker Protobuf source contract.
- JHLP/1 Permit Crypto.
- Build Control Service.
- Host Agent Private Server and Go Backend Control Client.
- Linux Host Agent listener.

The original archive does not contain comparison baselines for:

- `sandbox/worker/gen/judge/worker/v1/worker.pb.go`
- `sandbox/worker/gen/judge/worker/v1/worker_grpc.pb.go`
- `sandbox/worker/internal/build/docker_sandbox.go`
- `sandbox/worker/internal/build/scratch_btrfs.go`

The acceptance checkpoint records that the Btrfs scratch provider matched a separate historical source hash. That separate hash record was not found among the listed checkpoint files, so this document does not claim an independently reproducible byte comparison for it. The historical Docker sandbox hash was recorded as 65 hexadecimal characters, which is not a valid SHA-256 digest; it is not evidence that the file changed. No byte-for-byte preservation claim is made for the four files without a valid baseline.

## 4. Feature flags

The defaults in `.env.example` remain disabled:

- `WORKER_GRPC_ENABLED=false`
- `HOST_AGENT_API_ENABLED=false`
- `CANONICAL_PLAYGROUND_ENABLED=false`
- `CANONICAL_TRIAL_ENABLED=false`
- `CANONICAL_SUBMIT_ENABLED=false`

The runtime `.env` configuration was not inspected or independently verified.

## 5. Limitations and unaccepted scope

- Linux amd64 production runtime acceptance is not complete.
- Linux-specific SO_PEERCRED runtime acceptance is a separate gate; macOS Go tests do not substitute for it.
- Real Redis integration was not executed in this acceptance run.
- Backend regression passed sequentially; parallel stability is not established.
- Legacy migration used representative fixtures, not a production database clone.
- Four source files have no complete original checkpoint baseline, as listed above.
- Production EKS infrastructure and autoscaling have not been accepted.
- Build Pipeline E2E has not been implemented or accepted.
- No canonical repository mapping of the original AC-01 through AC-17 identifiers was found. This record does not invent a one-to-one AC mapping.
- Prisma validation, client generation, typecheck and cleanup PASS results above are owner-supplied; their separate raw logs were not present in the named checkpoint set.

## 6. Final disposition

TASK 62.2-5 is **functionally accepted within the verified Backend, disposable PostgreSQL, private mTLS and Go/macOS scope**, with the limitations in this record. This is not production readiness approval.

The next implementation task is **TASK 62.2-6 — JHLP/2 Grant Issuance & Consume**, subject to completion of the architecture addendum and explicit owner authorization. No work on TASK 62.2-6 is authorized by this acceptance record.
