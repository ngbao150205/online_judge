# Submission Pipeline V2 — Day 2 Language Profile Alignment & Admission Acceptance

Date: 2027-01-01
Repository: `judge-system-monorepo`
Branch: `backend-dev`
HEAD: `ba575a7440a3167e92be794e3011ca6232290786` (with uncommitted consolidation changes preserved on MacBook and Go worker parity confirmed on Ubuntu UTM `nb`)

## Status

**Alignment and fail-closed unit verification: PASS.** Production admission remains restricted to `linux/amd64` with `EXECUTION_BUILD_MAX_ATTEMPTS=1` and `EXECUTION_NODE_BUILDS_ENABLED=false` (JS/TS `enabled: false` in the trusted registry) until strict quota rerun, distributed E2E, and native `linux/amd64` gates close.

## Trusted language profile catalog

Source: `backend/src/services/build/language-profile-registry.ts`

| Language | Platform | `imageProfile` | `abiProfile` | Capability | `digestSetting` | `artifactType` | Registry `enabled` | New build admission |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `cpp` | `linux/amd64` | `linux-amd64-cpp-gcc14` | `gcc-14-linux-amd64` | `cpp.gcc14` | `cppImageDigest` | `elf_binary` | `true` | Allowed (digest required) |
| `cpp` | `linux/arm64` | `linux-arm64-cpp-gcc14` | `gcc-14-linux-arm64` | `cpp.gcc14` | `cppImageDigest` | `elf_binary` | `true` | Blocked (`findAdmissibleBuildProfile` requires `linux/amd64`) |
| `python` | `linux/amd64` | `linux-amd64-python312` | `python-3.12-linux-amd64` | `python.3.12` | `pythonImageDigest` | `python_bundle` | `true` | Allowed (digest required) |
| `python` | `linux/arm64` | `linux-arm64-python312` | `python-3.12-linux-arm64` | `python.3.12` | `pythonImageDigest` | `python_bundle` | `true` | Blocked (`findAdmissibleBuildProfile` requires `linux/amd64`) |
| `c` | `linux/amd64` | `linux-amd64-c-gcc14` | `gcc-14-linux-amd64` | `c.gcc14` | `cppImageDigest` | `elf_binary` | `true` | Allowed (digest required) |
| `javascript` | `linux/amd64` | `linux-amd64-node24-js` | `node-24-linux-amd64` | `javascript.node24` | `nodeImageDigest` | `node_bundle` | `false` | Opt-in only (`EXECUTION_NODE_BUILDS_ENABLED=true` + pinned digest) |
| `typescript` | `linux/amd64` | `linux-amd64-node24-ts59` | `node-24-linux-amd64` | `typescript.tsc59` | `nodeImageDigest` | `node_bundle` | `false` | Opt-in only (`EXECUTION_NODE_BUILDS_ENABLED=true` + pinned digest) |

## Cross-boundary contract alignment (Backend ↔ Worker)

- **Request schemas & types:** `backend/src/types/execution.ts` and `backend/src/validation/request.schemas.ts` accept `buildLanguages` (5 languages); `legacyLanguage = z.enum(['python', 'cpp'])` remains intact for legacy endpoints.
- **Environment & Compose:** `.env.example` and `docker-compose.yml` declare `EXECUTION_TARGET_PLATFORM=linux/amd64`, `EXECUTION_NODE_BUILDS_ENABLED=false`, and empty `EXECUTION_NODE_IMAGE_DIGEST`. `backend/src/config/env.ts:172` rejects `EXECUTION_NODE_BUILDS_ENABLED=true` when `EXECUTION_NODE_IMAGE_DIGEST` is absent.
- **Admission separation:** `selectNewBuildPlan` (`acceptance.service.ts:106–114`) calls `findAdmissibleBuildProfile`, rejecting `linux/arm64` and unenabled `node_bundle` profiles with `400 EXECUTION_LANGUAGE_UNSUPPORTED`, and missing/non-lowercase SHA-256 digests with `503 EXECUTION_TOOLCHAIN_NOT_CONFIGURED`.
- **Legacy ARM64 compatibility:** `resolveLanguageProfiles` (`acceptance.service.ts:116`), `evaluateOutboxCandidate` (`build-outbox-publisher.service.ts:160`), `requiredBuildCapability` (`build-control.service.ts:213`), `fetchBuildInput` (`build-control.service.ts:591–609`), and `artifact-storage.service.ts:403` resolve registered/active profiles so historical persisted ARM64 `cpp`/`python` records remain readable without opening new ARM64 admission.
- **Build Control fetch guard:** `fetchBuildInput` verifies `job.profile === parent.targetProfile`, `artifact.platform === profile.platform`, `artifact.abiProfile === profile.abiProfile`, and for `node_bundle` requires lowercase `^sha256:[a-f0-9]{64}$` with `artifact.runtimeDigest === artifact.toolchainDigest`.
- **Manifest v2 & `artifact_type` mapping:** Go `sandbox/worker/internal/build/node_strategy.go:7` emits internal kind `NODE_BUNDLE`; `sandbox/worker/cmd/build-worker/artifact_upload.go:95` maps it to lowercase `node_bundle`. Backend `artifact-storage.service.ts:209–215,403–407` accepts `elf_binary`, `python_bundle`, and `node_bundle` strictly on `schemaVersion === 2`, rejects `artifact_type` on v1, rejects v1 for `node_bundle` or `!profile.enabled`, and rejects trimmed-mismatch/uppercase values (including `NODE_BUNDLE`).

## Verified checks in this consolidation

- **Backend (`npm run typecheck`, `npm test` on MacBook):** `typecheck` PASS; `116` tests — **`108` PASS, `0` FAIL, `8` SKIP** (`3799.673083 ms`; 8 skipped are opt-in PostgreSQL/Redis integration tests, not counted as PASS).
- **Covered unit suites:** `spv2-language-profile-registry.test.mjs`, `d2b5-toolchain-security.test.mjs`, `spv2-artifact-manifest.test.mjs`, `build-outbox-publisher.test.mjs`, `spv2-c-contract.test.mjs`, `build-slot-metrics.test.mjs`.
- **Go Worker parity (MacBook ↔ Ubuntu UTM `nb`):** Aggregate SHA-256 across `sandbox/worker/{internal/build,internal/hostagent,cmd}` (`maxdepth 3`, `*.go`) matched identically: `54356597e310e16cad8c2262eea7e1788a036434204ded6f59dd66409b7e2b46`.
- **Go Worker checks (MacBook):** `gofmt` clean (`GOFMT_OK`), `go vet ./...` clean, `GOOS=linux GOARCH=amd64 go build ./...` clean (`AMD64_CROSS_BUILD_OK`), `go test ./... -count=1` PASS (7/7 test packages), `go test -race ./... -count=1` PASS (7/7 test packages, including `cmd/build-worker/slot_lifecycle_test.go` and `spv2_artifact_manifest_test.go`).
- **Diff hygiene:** `git diff --check` clean on both MacBook and `nb`.

## Remaining gaps and open gates

1. **Dedicated JS/TS PostgreSQL integration test:** Only C (`backend/tests/spv2-c.integration.test.mjs`) currently has a dedicated disposable PostgreSQL admission/claim/fetch/release integration test. Adding equivalent JS/TS disposable PG coverage remains pending.
2. **Ubuntu UTM Linux ARM64 Go regression:** Pending confirmation output (`go vet`, `go test ./... -count=1`, `go test -race ./... -count=1`) on `nb`.
3. **Strict `fcf82631` quota matrix rerun:** `051158` passed 5/5 with real 32 MiB Btrfs workspaces prior to syncing `fcf82631`; re-run to confirm exact `BUILD_SCRATCH_QUOTA_UNENFORCED` rejection across all 5 languages.
4. **Native `linux/amd64` (D2-E) & Distributed E2E (Step 3):** Keep `enabled: false` for JS/TS until native AMD64 resource benchmarks (`memory.peak`, `tsc` timing, B1 14/14, GNU `timeout` diagnostic comparison) and 2-worker SQS/MinIO/PG E2E pass.

## Legacy image & platform warnings (#63)

Tracked in [DAY2_LOCAL_ARM64_ACCEPTANCE.md](DAY2_LOCAL_ARM64_ACCEPTANCE.md#legacy-image-and-platform-mismatch-notes-63) and [DAY2_NATIVE_AMD64_ACCEPTANCE.md](DAY2_NATIVE_AMD64_ACCEPTANCE.md).

## Phụ lục kiểm chứng PostgreSQL disposable & bad-digest Python

- 7/7 bộ PostgreSQL disposable hiện có đã chạy lại tuần tự sau batch consolidation (`desktop-linux`, `OVERALL_RC=0`, `56/56` TAP pass, `0` fail, `0` skip, `leftover_containers=0`): `migrations` (1/1), `build-reclaim` (15/15), `build-report-result` (16/16), `parent-lifecycle-fairness` (2/2), `parent-lifecycle-terminal` (6/6), `stop-cancellation` (15/15), `spv2-c` (1/1).
- `backend/tests/spv2-c.integration.test.mjs:115-146` đã xác minh admission cho cả 5 ngôn ngữ (gồm từ chối `nodeBuildsEnabled: false`, từ chối `linux/arm64`, `buildJob.profile`/`retryBudget=0` và `executionOutbox`).
- `backend/tests/spv2-node.integration.test.mjs` đã PASS trên PostgreSQL disposable (`leftover_containers=0`), khóa trọn luồng JS/TS: từ chối disabled/ARM64/missing/uppercase digest, admission + replay, `artifact.toolchainDigest`/`runtimeDigest` đúng `nodeImageDigest`, mTLS `claimBuildAttempt`, `fetchBuildInput` (`immutableConfig`), và `reclaimExpiredBuildLeases`.
- `backend/tests/d2b5-toolchain-security.test.mjs` đã bổ sung kiểm thử bad/uppercase/missing digest cho `python` và PASS.
- Chưa rerun `backend/tests/redis.integration.test.mjs` (`RUN_REDIS_INTEGRATION=true`) sau batch uncommitted; `enabled: false` vẫn giữ nguyên cho JS/TS trong `language-profile-registry.ts` cho tới khi qua gate native AMD64.

## Phụ lục hoàn tất đối xứng 5/5 PG disposable mTLS (Phần 4)

- `backend/tests/spv2-cpp-python.integration.test.mjs` đã PASS trên PostgreSQL disposable (`desktop-linux`, `leftover_containers=0`), phủ đối xứng `cpp` (`linux-amd64-cpp-gcc14`, `cpp.gcc14`) và `python` (`linux-amd64-python312`, `python.3.12`): từ chối `linux/arm64` và missing/uppercase digest, admission + replay, `executionArtifact`, `executionOutbox`, mTLS `claimBuildAttempt`, `fetchBuildInput` (`immutableConfig`), và `reclaimExpiredBuildLeases`.
- Tổng cộng **5/5 ngôn ngữ** (`cpp`, `c`, `python`, `javascript`, `typescript`) đã có đủ bằng chứng PG disposable mTLS (`spv2-c`, `spv2-cpp-python`, `spv2-node`) và `9/9` suite PostgreSQL disposable PASS (`0` fail, `0` skip, `0` leftover); cờ `enabled: false` vẫn giữ nguyên cho JS/TS tại `language-profile-registry.ts` tới khi qua gate native AMD64 (D2-E).
