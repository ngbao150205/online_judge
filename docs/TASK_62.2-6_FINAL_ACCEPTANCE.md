# TASK 62.2-6 — Final Acceptance Record

**Status:** `TASK_62.2-6_FINAL_ACCEPTANCE_PASS` — `DATABASE_ACCEPTANCE_PASS` — `MILESTONE_1_CLOSED` (see Sections 13-14)
**Repository:** `backend-dev` at `e9f40524b39b5fee48fd7e94e8f887cb35118584`
**Baseline checkpoint:** `/Users/nbao/62.2-6-checkpoints/62.2-6-20261217-182756-preimplementation`
**TASK 62.2-6B checkpoint:** `/Users/nbao/62.2-6-checkpoints/62.2-6b-20261218-final`

Sections 1-8 preserve the preflight and source audit only; Sections 9 and 11-14 supersede them with implementation, Milestone 1 closure, and post-close verification.

## 1. Objective and scope

TASK 62.2-6 is intended to implement versioned JHLP/2 launch permits, durable grant issuance, one-shot consumption, matching Go verification/client operations, and isolated PostgreSQL acceptance. It must preserve JHLP/1, worker gRPC, Build claim/lease, UDS peer authentication, D-01 through D-17, feature-flag defaults, and the accepted Build/Artifact contract.

## 2. Preflight evidence

- Repository path, branch, and HEAD matched the task expectations.
- Free disk space was 31 GiB before and after preflight, above the 20 GiB start threshold.
- Node `v24.11.0`, npm `11.6.1`, Prisma `7.9.1`, TypeScript `7.0.2`, Go `go1.27.1 darwin/arm64`, and OpenSSL `3.6.4` were observed.
- Docker context was `desktop-linux`; Docker API access failed with permission denied for `/Users/nbao/.docker/run/docker.sock`. The `postgres:15-alpine` image could not be inspected. No database connection was attempted.
- `DOCKER_HOST` was not set. Process listing did not show a matching TypeScript process, but macOS process enumeration reported `sysmond` unavailable and did not provide reliable confirmation; stale compiler status is `NOT VERIFIED`.
- A pre-implementation checkpoint was created outside the repository. The source archive SHA-256 is `5931ac90effd3876878c25241333e100def8438cf1534550a1222efff42ff84e`; the 61-file source manifest matches the working tree. The checkpoint also captures Git status/diffs, 14 migration hashes, and protected-contract hashes.

## 3. Architecture and security invariants

The audit preserved these requirements: Host Agent uses its dedicated mTLS identity, not the Build Worker certificate; issuance and consumption are separate Backend authority decisions; consume is the one-shot launch linearization point; the permit binds the approved identities and policy; replay returns historical receipts only; no Docker/Containerd launch is added here; no protobuf/gRPC change is allowed.

The existing approved JHLP/1 source and deterministic vector remain untouched. D-01 through D-17, TASK 62.2-5 acceptance, existing migrations and Build/Artifact contracts were included in the checkpoint baseline.

## 4. Implementation audit and blockers

### Blocker A — approved JHLP/2 canonical fixture/specification unavailable

The repository contains only the JHLP/1 implementation in `backend/src/security/host-agent/permit-crypto.ts` and its JHLP/1 vector in `backend/tests/host-agent-permit.test.mjs`. No repository document or prior checkpoint contains the approved JHLP/2 field-order/binary fixture, full sample input, key material, or signature. The supplied task gives a target canonical length, signing-input length, and SHA-256 digest, but those values alone cannot verify the original vector or establish canonical bytes. The separate 62.2-4R and 62.2-4R.2 design records are not present in the repository/checkpoint set.

The task explicitly prohibits inferring field order from a descriptive list or substituting a new vector while claiming it matches the approved one. JHLP/2 encoding, shared TS/Go vector tests, and issuance/consumption implementation therefore remain blocked pending the approved byte-level fixture and signing contract.

The repository also lacks the finalized private HTTP request/response schemas for grant issuance and consume. D-02 names the two operations and their authority semantics, while the current server only registers the existing four endpoints; inventing routes, replay response shape, or error mapping would create a new contract rather than implement the approved one.

### Blocker B — PostgreSQL acceptance infrastructure unavailable

The required `desktop-linux` Docker daemon is inaccessible in this session. The required isolated PostgreSQL container, migration acceptance, concurrency scenarios, rollback injection, and H1–H16 integration suite cannot be run or truthfully accepted here.

### Source facts

- `HostLaunchGrant` already has uniqueness on `(buildAttemptId, generation)`, issuance/consume request fields, permit payload/signature/digest, and a grant lifecycle. It does not persist the JHLP/2 incarnation bindings (`agentInstanceId`, `hostBootId`, fencing epoch) or permit format version required by the task; an additive migration would be needed after the contract is resolved.
- The private HTTPS listener currently exposes registration, activation, heartbeat, and workspace authorization. It does not expose launch-grant issuance or consumption.
- `BackendControlClient` has registration, activation, heartbeat, and workspace authorization operations only; Go JHLP/2 representation and verification are absent.
- The existing workspace authorization transaction acquires locks in the requested prefix order: WorkerRegistration, Parent, BuildJob, BuildAttempt, Reservation, then HostAgentRegistration. No grant issuance/consume path exists, so the complete new lock chain and Stop-versus-consume linearization cannot yet be verified.
- Existing migration inventory: 14 SQL migrations. No migration was created or run in this task.

## 5. Phase results

| Phase | Result |
|---|---|
| A — Safety preflight and checkpoint | PARTIAL: identity, disk, tool versions, Docker context and checkpoint verified; process enumeration and Docker/PostgreSQL availability remain unverified/blocked. |
| B — Implementation audit | Completed to the extent needed to identify current JHLP/1, grant persistence, current private API/client surface, and missing JHLP/2 materials. |
| C — JHLP/2 crypto | BLOCKED: approved canonical fixture/signature vector unavailable. |
| D–G — Persistence, issuance, consumption, Go | NOT STARTED: blocked before source edits to avoid inventing the approved security contract. |
| H — PostgreSQL acceptance | BLOCKED: Docker API unavailable. |
| I — Regression | NOT RUN: there are no implementation changes to regress; required PostgreSQL/Docker acceptance is unavailable. |
| J — Frozen contract audit | Baseline hashes captured in the pre-implementation checkpoint; no protected file changed. |
| K — Final record | This blocked acceptance record only. |

## 6. Test and migration status

No tests were run in this task. There are no pass/fail/skip counts for TASK 62.2-6. No Prisma validation/generation, migration, database operation, Go test, typecheck, or build was run. Prior TASK 62.2-5 results are not substituted for this milestone's tests.

Migration changes: none. Source files modified: none. Feature flags and runtime `.env` were not changed or inspected.

## 7. Frozen-contract integrity and working tree

The checkpoint stores the full pre-task Git status and tracked/staged diffs, 61-file scoped source manifest, all 14 existing migration SQL hashes, and hashes for JHLP/1, Worker protobuf, Build Control, Go Host Agent client/listener, D-01–D-17 records, and TASK 62.2-5 acceptance. This task made no source, schema, migration, Docker, or feature-flag changes. Only this new blocked acceptance record was added to the repository.

## 8. Required next inputs and deferred work

Before implementation can resume, provide or restore the approved JHLP/2 artifact containing exact field order and encoding, the complete canonical input, canonical bytes, digest, signing input, public verification key, and signature. Also restore the approved issuance/consume HTTP request/response and state-transition contract if it is maintained outside the repository. Then restore Docker Desktop API access and confirm the isolated `postgres:15-alpine` test harness is available.

After those blockers are cleared, implementation can resume at JHLP/2 crypto and persistence, followed by grant issuance/consume, Go client/verifier, H1–H16 isolated PostgreSQL tests, and sequential regression. Cancellation command delivery remains TASK 62.2-7/62.2-8 scope. No TASK 62.2-7 work is authorized by this record.

## 9. TASK 62.2-6 implementation update — 2026-12-17 13:25 UTC

Sections 1–8 preserve the pre-implementation blocked assessment and its evidence. This timestamped update supersedes their implementation/test status while retaining the PostgreSQL acceptance blocker. The approved JHLP/2 binary fixture and API contract were restored in `HOST_AGENT_JHLP2_LAUNCH_GRANT_CONTRACT.md` and the requested implementation was completed.

- Implemented reusable TypeScript and Go JHLP/2 encoding and verification, isolated V2 key configuration, strict JSON parsing, domain-separated request digests, Backend issuance/consume routes, and Go client operations. JHLP/1 verifier and original deterministic test were preserved.
- Added an additive migration `20261217193000_jhlp2_launch_grant_bindings`; no migration was applied to any database. The 14 historical migration files match the pre-implementation checkpoint hashes.
- Added a regression guard so a non-ISSUED grant cannot be reported USABLE on issuance replay. Fresh consume rechecks durable lease expiry, fencing, settlement, key version and reservation bindings; it does not reconstruct a plaintext lease token.
- JHLP/2 recovered vector: TypeScript and Go match 374 canonical bytes, SHA-256 `682b436d48dc749a60ae53ff2da0e658c61ef8029592cea120b1f009a4b6f768`, Ed25519 public key and deterministic signature. JHLP/1 vector also passes.
- Backend `npm test`: 56 pass, 0 fail, 2 opt-in integration skips. Prisma validate, Prisma Client generation and TypeScript typecheck pass. Go `go test ./...`, `go test -race ./...`, `go vet ./...` and gofmt check pass.
- Full regression required loopback listeners; the first sandboxed attempt failed with `EPERM`. The same suite passed when run with local ephemeral loopback access. This is test environment evidence, not a production network change.
- Docker Desktop PostgreSQL is unavailable (`desktop-linux` Docker socket permission denied); database-backed migration, transaction concurrency, rollback and legacy-row acceptance remain NOT RUN. Disk had 19 GiB free at the final check. No real or production database was accessed.

**Current status:** `TASK_62.2-6_IMPLEMENTED` — `DATABASE_ACCEPTANCE_PENDING` — `TASK_62.2-6_FUNCTIONAL_ACCEPTANCE_PENDING`. This update does not claim launch-grant or PostgreSQL integration acceptance and does not authorize TASK 62.2-7.

## 10. Acceptance resume preflight — 2026-12-17 17:08 UTC

- Repository identity remains `backend-dev` at `e9f40524b39b5fee48fd7e94e8f887cb35118584`. The working tree has 72 pre-existing changed/untracked status entries; they were preserved.
- The owner-specified final implementation checkpoint archive SHA-256 matches `c39f3221706978731c49fe018aa50271e08e24704969822f72ae754fcec4a83d`. All 18 files in `source-hashes-after.txt` match the current source, migration, contract and acceptance-record hashes at preflight.
- Current filesystem availability is 19 GiB, below the required 20 GiB database-test start threshold. The `desktop-linux` Docker API is also inaccessible from this execution environment (`permission denied` for `/Users/nbao/.docker/run/docker.sock`); the PostgreSQL image ID therefore could not be re-inspected here. No container, database connection, migration, or database test was attempted.
- Coverage audit found no JHLP/2 grant issuance/consume PostgreSQL integration tests in `backend/tests/migrations.integration.test.mjs`; it currently exercises the Host Agent registration/workspace-authorization mTLS path. Grant crypto and grant-usability unit tests exist, but they do not replace the required database, replay, transaction rollback, concurrency, or grant-route mTLS acceptance.
- This resume attempt is blocked at preflight. Database acceptance remains pending, functional acceptance remains pending, and no TASK 62.2-7 work is authorized.

## 11. TASK 62.2-6B — authorized correctness fix and coverage completion — 2026-12-18

**Database and Docker execution:** NOT RUN. No PostgreSQL connection or migration was made. The acceptance harness retains its 20 GiB start gate and 10 GiB execution floor.

### Verified defect and correction

The approved JHLP/2 contract requires the consume request's 32-byte `permitDigestHex` to equal the persisted grant digest. `consumeHostLaunchGrant()` previously used the decoded input only in the idempotency digest. It now compares it to the locked grant's persisted digest with the existing timing-safe binary helper, after locked identity/binding validation and before replay handling or any consume transition. A mismatch returns the existing `GRANT_AUTHORITY_MISMATCH`; malformed/noncanonical hex remains `REQUEST_INVALID`. This is the only production behavior change in this task.

### Coverage matrix

| Requirement | Test evidence in `backend/tests/migrations.integration.test.mjs` | Execution status |
|---|---|---|
| Valid fresh consume; wrong and malformed digest; no state/receipt mutation; valid consume after rejected requests | JHLP/2 issuance and consume assertions around the digest cases; checks persisted grant fields before the successful consume | Prepared; PostgreSQL integration NOT RUN |
| Conflicting digest replay cannot replace a committed receipt | Conflicting digest replay after consume; asserts the original receipt/request remain unchanged | Prepared; PostgreSQL integration NOT RUN |
| Historical JHLP/1 grant is preserved and rejected by JHLP/2 consume API | Legacy 14→15 fixture compares signed payload/signature/digest/key/expiry; JHLP/2 route test temporarily presents a valid JHLP/1 row and asserts rejection with no receipt | Prepared; PostgreSQL integration NOT RUN |
| Historical receipt replay after Parent closure, grant expiry and Worker lease expiry | Replay cases assert the exact committed receipt and no new grant; revoked certificate and superseded Host Agent incarnation are rejected without changing it | Prepared; PostgreSQL integration NOT RUN |
| Stop commits before consume | Parent row lock queues Stop first and then consume; `pg_stat_activity` confirms both waiters before release; expects closed-gate rejection and unchanged ISSUED grant | Prepared; PostgreSQL integration NOT RUN |
| Consume commits before Stop and Worker lease expiry | Held final grant lock proves consume has acquired the preceding authority locks; Stop and lease expiry are confirmed queued before release; verifies consumed receipt and later replay | Prepared; PostgreSQL integration NOT RUN |
| Host fencing wins before fresh consume; stale incarnation cannot replay old receipt | Host registration row barrier queues activation before consume; verifies new epoch, rejection, no fresh receipt, and rejection of stale historical replay | Prepared; PostgreSQL integration NOT RUN |
| Worker authority versus consume | Fresh consume is rejected for expired owner lease, changed Worker boot identity (fenced lease), and disabled Worker registration; row barriers verify lease-expiry-before-consume and consume-before-expiry orderings | Prepared; PostgreSQL integration NOT RUN |
| Identical and competing consume requests | Worker row lock barrier queues first consume, identical replay, then competing request in order; verifies one fresh result, one replay, one conflict, and one durable receipt | Prepared; PostgreSQL integration NOT RUN |
| Identical and competing grant issuance | Worker row lock barrier waits for both identical requests and both different-request attempts; asserts idempotent replay or one grant/one conflict with one persisted row | Prepared; PostgreSQL integration NOT RUN |
| Issuance/consume transaction rollback; TLS/API validation; bindings and authority rejection | Existing injected trigger, mTLS, strict JSON, stale/expired authority and binding assertions retained | Prepared; PostgreSQL integration NOT RUN |
| Fresh 15-migration and legacy migration deployment/history | Owner harness checks all 15 migration hashes, fresh deployment, first-14 legacy deployment, final upgrade and repeat deployment/history | Harness prepared; NOT RUN |

Race tests use explicit row-lock barriers and bounded observation of PostgreSQL lock waits; they do not use arbitrary sleep as the ordering proof. Historical replay is kept separate from fresh launch authority and never creates a new grant.

### Acceptance harness and static verification

- `scripts/task-62.2-6b-postgres-acceptance.sh` verifies branch/HEAD, the original implementation checkpoint, pinned migration and source hashes, Docker context/image identity, and disk thresholds; creates only a uniquely labeled disposable loopback PostgreSQL container; isolates fresh and legacy databases; preserves raw private logs; and removes only the container whose name and run labels match this invocation.
- For the first-14-migration temporary Prisma project, the harness now symlinks the existing backend `node_modules` into its unique temporary directory so ESM config dependency resolution does not rely on `NODE_PATH`.
- JavaScript syntax, Bash syntax, scoped `git diff --check`, and trailing-whitespace validation pass. Backend typecheck and build passed earlier in this task after the production fix; integration-test-only changes made afterward do not alter TypeScript inputs. No database-backed or Go test is claimed as run in this task.
- Disk availability observed during this continuation: 20 GiB. This report does not claim the owner's 20 GiB database start gate will still pass when the owner runs the harness; the script checks it again immediately before any acceptance work.

### Files changed in this task

- `backend/src/services/host-agent/launch-grant.service.ts` — minimal persisted-digest comparison.
- `backend/tests/migrations.integration.test.mjs` — digest, replay, legacy-version, authority and deterministic concurrency coverage.
- `scripts/task-62.2-6b-postgres-acceptance.sh` — pinned source hashes are required; isolated first-14-migration Prisma module resolution is fixed.
- This acceptance record — superseding status and coverage evidence.

**Owner command for database acceptance, from the repository root:**

```bash
bash scripts/task-62.2-6b-postgres-acceptance.sh
```

Run only after confirming Docker Desktop is available and free space is at least 20 GiB. The harness enforces both conditions before its database work.

**Current milestone status:** `TASK_62.2-6_PERMIT_DIGEST_CORRECTNESS_FIX_IMPLEMENTED`; `TASK_62.2-6B_INTEGRATION_COVERAGE_PREPARED`; `STATIC_TEST_VALIDATION_PASS`; `DATABASE_ACCEPTANCE_PENDING`; `TASK_62.2-6_FUNCTIONAL_ACCEPTANCE_PENDING`; `TASK_62.2-7_NOT_STARTED`.

## 12. TASK 62.2-6D — acceptance harness hardening — 2026-12-18

This is a static-only harness update. No Docker container, PostgreSQL connection, migration, or database test was run.

- The migration test command uses TAP output explicitly. The harness requires the named migration integration test to pass with zero skips and checks a marker emitted after the JHLP/2 transactional scenarios.
- The nested test container and outer acceptance container use the verified image ID with `--pull=never`, the `desktop-linux` context, unique run names/labels, loopback-only random ports, and temporary storage. Cleanup inspects exact container ID, image, name, and run labels before removal.
- The harness verifies the durable TASK 62.2-6 and 6B checkpoints and pinned source, integration-test, acceptance-record, package-script, and migration hashes. It compares fresh and legacy migration history before and after redeployment and compares deterministic legacy business-row snapshots.
- Acceptance subprocesses run with a clean environment. Redis, AWS/SQS, SMTP, AI, Google, and canonical execution flags cannot inherit host settings. Docker override variables are rejected. Go regression uses read-only module mode and checks `go.mod`/`go.sum` hashes.
- Guarded commands have a 900-second ceiling and a disk watcher enforcing the 10 GiB floor. The outer harness still requires at least 20 GiB before acceptance begins.
- `backend/package.json` now runs only `tests/migrations.integration.test.mjs` for `npm run test:migrations` and selects the TAP reporter.

Static checks are recorded in the TASK 62.2-6D checkpoint. At this update, free space was 14 GiB, below the database acceptance start threshold; the owner harness will recheck it before any database work. No database acceptance result is claimed.

**Current milestone status:** `TASK_62.2-6D_ACCEPTANCE_HARNESS_HARDENED`; `DATABASE_ACCEPTANCE_PENDING`; `TASK_62.2-6_FUNCTIONAL_ACCEPTANCE_PENDING`; `TASK_62.2-7_NOT_STARTED`.

**Owner command, from the repository root, after Docker Desktop is available and free disk is at least 20 GiB:**

```bash
bash scripts/task-62.2-6b-postgres-acceptance.sh
```

## 13. Milestone 1 Closure Addendum — Current `backend-dev` Verification (2026-12-23 +07)

- **Branch / Base commit:** `backend-dev` at `26c3b02` (5 commits: `340e60a`, `c8afb64`, `2212712`, `22e59df`, `26c3b02`).
- **Historical script note:** `scripts/task-62.2-6b-postgres-acceptance.sh` was intentionally kept unmodified because it pins `EXPECTED_HEAD=e9f40524b39b5fee48fd7e94e8f887cb35118584` and pre-`62.2-7..9` file SHA-256 digests. All equivalent acceptance gates were executed directly against `HEAD=26c3b02` with disposable PostgreSQL image `sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c` (plus restored test fixture `sandbox/worker/cmd/fake-build-worker/main.go` and 3 `gofmt` fixes).
- **Fresh migration 15/15 + redeploy:** `FRESH_MIGRATION_COUNT=15`, `GATE1_FRESH=PASS` (latest migration: `20261217193000_jhlp2_launch_grant_bindings`).
- **Legacy migration 14 -> 15 + redeploy:** `LEGACY_COUNT_BEFORE_15=14`, `LEGACY_COUNT_AFTER_15=15`, business-row snapshot unchanged before/after migration 15 and redeploy, `GATE2_LEGACY=PASS`.
- **PostgreSQL JHLP/2 integration & TAP 6Q (`npm run test:migrations`):** `ok 1 - BE-2.1 migrations preserve legacy data and enforce persistence primitives`, marker `# \# TASK_62.2-6B_JHLP2_COVERAGE_EXECUTED` verified, `tests 1`, `pass 1`, `fail 0`, `cancelled 0`, `skipped 0`, `GATE3_PG_INTEGRATION_TAP=PASS`.
- **Backend regression (clean env, `--test-concurrency=1`):** `tests 62`, `pass 60`, `fail 0`, `cancelled 0`, `skipped 2` (opt-in PostgreSQL/Redis integration tests; PostgreSQL test separately passed in Gate 3), `GATE4_BACKEND_REGRESSION=PASS`.
- **Go static checks & race tests:** `go vet ./...`, `go test -count=1 ./...`, and `go test -race -count=1 ./...` passed on `26c3b02`; `gofmt -w` applied to `cmd/build-worker/hostagent_client_test.go`, `internal/build/containerd_runtime_test.go`, and `internal/router/router.go`, then re-verified with `GOFMT_UNFORMATTED=NONE`, `GO_VET_RC=0`, `GO_TEST_RACE_RC=0`.
- **Protobuf sync (`scripts/proto-check.sh`):** `Generated protobuf code matches canonical proto.` (`GATE6_PROTO=PASS`).
- **Disposable container cleanup:** `CLEANUP_REMOVED=kltn-m1-pg-20261222175032-70220`, `CLEANUP_REMOVED=kltn-m1-pg-bc6438361cc1a6d239b7d6ccd5c3846f`, `LEFTOVER_GATE3_CONTAINERS=NONE`; existing `judge_postgres` and `judge-system-monorepo-redis-1` remained `Up (healthy)`.
- **Source integrity:** `sandbox/worker/cmd/fake-build-worker/main.go` restored from backup archive `judge-system-monorepo-working-tree.tar.gz` and tracked in Git so `backend/tests/migrations.integration.test.mjs:2093` remains reproducible. No `.env`, `*.key`, `.utm/`, or review tarballs tracked.
- **Closure status:** `MILESTONE_1_CLOSED` (`TASK 62.2-7..10` already recorded as `PASS` in `docs/TASK_62.2-7_ACCEPTANCE.md` through `docs/TASK_62.2-10_ACCEPTANCE.md`).

## 14. Post-close verification (2026-12-25 +07)

- **Stage 3D commit:** `backend-dev @ 0688d57`.
- **Isolated `test:migrations`:** `1/1` pass (`17240.5ms`, `ACCEPTANCE_RUN_ID=bf172004acaaf1bcf46b749f4d617cb9`, marker `# \# TASK_62.2-6B_JHLP2_COVERAGE_EXECUTED`).
- **Isolated `test:redis`:** `1/1` pass (`1227.5ms`).
- **Backend unit regression:** `npm --prefix backend test` passed (`tests 63, pass 61, fail 0, skipped 2`).
