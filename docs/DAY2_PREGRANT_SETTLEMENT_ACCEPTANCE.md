# Day 2 D2-E.2 pre-grant settlement

Mac and UTM started at `d8b21bac844a69d85713275fb6dfc2a93cf3f70a` on `backend-dev` with D2-E changes preserved. D2-E.1 passed the real source staging quota case. The SHA-256 values and post-test evidence are recorded alongside the historical UTM results. [Durable UTM evidence](evidence/day2-utm-runtime-20270101.txt)

## Lifecycle and trust boundary

Previously, a claimed Worker acquired a Btrfs workspace and detected a source-write failure before requesting a JHLP launch grant. Its local cleanup had no grant ID for the Backend settlement API. Lease reclaim could mark the attempt unresolved after finding an existing workspace authorization. The result and the reservation could therefore remain disconnected from successful local cleanup.

```mermaid
flowchart LR
    A["Claim slot and authorize workspace"] --> B["Stage immutable source"]
    B -->|Verified EDQUOT| C["Worker reports SYSTEM_ERROR"]
    C --> D["Artifact FAILED, reservation CLAIMED"]
    B -->|Worker or report interrupted| H["Release during cleanup or Host Agent recovery"]
    D --> H
    H --> I["Host Agent verifies removal and commits SQLite RELEASED"]
    I --> J["Private mTLS settlement with workspace authorization"]
    J --> K["Lock attempt, exclude JHLP grant, fence"]
    K --> L["Record evidence and release slot atomically"]
    J -->|Existing JHLP grant| M["Use existing grant settlement or reclaim"]
```

Worker result reporting cannot settle or release capacity. An artifact success now requires a consumed JHLP grant. The private settlement transaction authenticates the active Host Agent incarnation and certificate. It matches the stable host and immutable authorization to the workspace, execution, job, attempt, generation, Worker lease identity, and claimed reservation. It derives an evidence digest from those identities and the durable cleanup reference.

Issuance and pre-grant settlement take the same authority locks. If issuance wins, pre-grant settlement fails and preserves the reservation. If settlement wins, the attempt fence and settled state make new issuance ineligible. The legacy `BuildAttempt.launchGrantedAt` field records Claim, so the absence of a JHLP grant comes from the grant table under lock. The evidence satisfies the existing legacy fence and termination guards. No PostgreSQL migration, protobuf change or synthetic grant is required.

For each authorized workspace, the existing runtime evidence table stores a deterministic receipt. Release evidence, attempt settlement, the artifact failure, and capacity release commit in one PostgreSQL transaction. An exact replay returns the stored receipt without changing the reservation or release counter. A changed cleanup reference conflicts. Metrics increment after commit, including when transaction work is retried. If cleanup arrives first, the transaction writes a conservative generic failure. If an authenticated Worker result was already accepted, it preserves the original outcome and quota code.

## Recovery

The Host Agent's verified SQLite `RELEASED` row supplies a durable pending message. A small additive local receipt table suppresses delivered rows after the Backend acknowledges them. Network failure, Backend restart or a lost response leaves the entry available for retry. A new authenticated incarnation of the same stable host can resume from the host-owned journal. Btrfs recovery can confirm that the attempt-owned paths, ownership metadata and original qgroup are all absent when a crash interrupted journal persistence after physical removal.

A Worker crash before any verified cleanup leaves the reservation held. The existing Host Agent startup reconciler can release a journaled workspace after restart and resume publication. A Worker-only crash with a live Host Agent and an abandoned workspace-use lease can still require restarting the Host Agent to run this reconciliation. When the journal lacks a verified workspace identity or cleanup cannot be proved, the attempt remains unresolved. The source-staging test, PostgreSQL transaction tests and the isolated cross-process crash/recovery rehearsal (`2c32657`, using `rehearsalScratchProvider` and `SIGKILL`) are separate acceptance surfaces. Real Btrfs power-loss recovery and Worker-only crash recovery without a Host Agent restart remain separate open gates.

## Interactive UTM staging command

The existing historical privileged test remains valid at its recorded scope. To re-run the real Btrfs staging fixture after syncing the Worker files:

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
set -o pipefail
metadata="$(sudo mktemp -d /var/tmp/spv2-pregrant-staging.XXXXXX)"
sudo env JUDGE_SPV2_QUOTA_INTEGRATION=true \
  KLTN_BTRFS_ROOT=/mnt/btrfs-lab/workspaces \
  KLTN_BTRFS_META="$metadata" \
  "$(command -v go)" test -v ./cmd/build-worker \
  -run '^TestStageSourceWithRealScratchQuota$' -count=1 2>&1 |
  tee "/tmp/spv2-pregrant-staging-$(date +%Y%m%d-%H%M%S).log"
```

## Day 2 gates

- D2-E.1 live source staging and cleanup: PASS on UTM with the linked historical evidence.
- D2-E.2 disposable PostgreSQL and guest Go outcomes are listed below.
- Remaining local work: Worker-only crash recovery without a Host Agent restart, trusted compiler-side quota attribution, per-language resource gaps and distributed local acceptance.
- Native AMD64 runtime and resource acceptance on AWS remains pending.

## D2-E.2 regression outcomes

- Backend `npm run typecheck` and `npm test` passed on macOS (`108 pass`, `0 fail`, `10` opt-in skips).
- Disposable PostgreSQL `backend/tests/build-report-result.integration.test.mjs` passed `20/20` TAP tests (`0 fail`, `0 skipped`, `0` leftover containers; `ACCEPTANCE_RUN_ID=f4a5f722f66c975265e5c6f01f4c6001`), covering all 3 `PG-PRE` cases (`capacity=1` reuse/replay/late grant, issuance & reclaim races, `Stop`/rollback/lost-ack replay), `BR-D2E`, and `BR-01..BR-15`.
- Go verification passed on both macOS and Ubuntu ARM64 UTM (`go vet ./...`, `go test -race -count=1 ./internal/build ./internal/hostagent ./cmd/build-worker`, plus `GOOS=linux GOARCH=amd64` test compilation).
- Privileged UTM staging fixture log `/tmp/spv2-d2e-source-staging-20270101-074525.log` (`sha256: e876dde9fd660f117b9b00d2a44081609d49a86a0a0b54f5576dcc4ecc5f0f58`) verified real kernel `EDQUOT` -> `BUILD_SCRATCH_QUOTA_EXCEEDED` and clean workspace removal.
- Cross-process crash/recovery rehearsal (`2c32657`): fixed `reconcile.go:105` to sanitize Btrfs qgroup slashes (`0/341` -> `0-341`) before persisting `cleanupReference` so it satisfies the Backend `OPAQUE` constraint. `backend/tests/pregrant-crash-rehearsal.integration.test.mjs` passed `1/1` (`5.31s`, `0` fail, `0` skipped, `0` leftover containers) across real `createHostAgentPrivateServer` (mTLS TLS 1.3), disposable PostgreSQL and `SIGKILL`ed Go `hostagent` binaries (Scenario 1: `READY` -> `SIGKILL` -> lost ACK commit/replay `+1` -> `409 STALE_AGENT_INSTANCE`/`409 PREGRANT_EVIDENCE_CONFLICT` -> no-op `phase3`; Scenario 2: `RELEASING` -> `ConfirmReleased` fallback `+1`). Go `go test -race -count=1 ./internal/hostagent/...` passed on macOS (`2.050s`) and Ubuntu ARM64 UTM (`1.600s`); UTM `host-agent` rebuilt at `2c32657` (`sha256: 30b19b8e6ff89f47078fd6643e38985cd6d09c4931fa6beb9275b396b6e4630d`). Scope note: uses `rehearsalScratchProvider` (not real Btrfs power-loss recovery).
