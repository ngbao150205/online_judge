# Day 3 Acceptance Report — Java/Go Build Toolchains & Execution Orchestrator (`k1`) (Local + ARM64)

- **Branch:** `backend-dev`
- **Scope:** Day 3 of the 10-day plan — complete the final two build languages (**Java / `jvm_jar`** and **Go / `elf_binary`**) for 6/6 language coverage (`c`, `cpp`, `python`, `javascript`/`typescript`, `java`, `go`), harden JVM/JIT AppArmor/Seccomp enforcement, verify Btrfs qgroup quotas on ARM64, and deliver the **Execution Orchestrator (`k1`)** (`DISPATCHING → RUNNING` materialization, `CheckerTask` fan-out, and `ExecutionOutbox` → SQS command emission behind a default-`false` feature flag).
- **Out of scope (deferred to Day 4 / Checklist 2 Native AMD64):** Checker worker pool consumption, comparator/verdict aggregation, final result projection, and enabling `java`/`go`/`javascript`/`typescript` production admission flags (`enabled: false` preserved until native AMD64 parity acceptance).

---

## 1. Deliverables Summary

### 1.1 Java (`jvm_jar`) & Go (`elf_binary`) Build Profiles (Backend + Go Worker)
- **Backend:**
  - `backend/src/services/build/language-profile-registry.ts`: registered `java` (`java.openjdk21`, `artifactType: jvm_jar`, `pidsMax: 96`, `diskLimitMiB: 128`) and `go` (`go.static`, `artifactType: elf_binary`, `pidsMax: 96`, `diskLimitMiB: 192`); kept `enabled: false` fail-closed pending native AMD64 runtime acceptance.
  - `backend/src/services/build/artifact-storage.service.ts` & `build-control.service.ts`: validated typed manifest v2 for `jvm_jar` and `elf_binary`.
  - `backend/src/services/execution/acceptance.service.ts` & `backend/src/config/env.ts`: strict pinned-digest configuration for Java/Go toolchains without opening production admission.
- **Go Worker & Sandbox:**
  - `sandbox/Dockerfile.java` & `sandbox/Dockerfile.go`: reproducible OpenJDK 21 and Go static build toolchain images.
  - `sandbox/worker/internal/build/java_strategy.go`, `go_strategy.go`, `java_go_contract.go`, `toolchain_registry.go`, `containerd_linux.go`, `containerd_runtime.go`, `strategy.go`:
    - **Java (`jvm_jar`):** `javac` + deterministic `jar` packaging (`solution.jar`), `-XX:+UseSerialGC -XX:ActiveProcessorCount=1 -Xms32m -Xmx<limit>`, `pids.max=96`, Btrfs workspace quota `128 MiB`.
    - **Go (`elf_binary`):** `CGO_ENABLED=0`, `GOPROXY=off`, `GOMAXPROCS=1`, `GOCACHE`/`GOPATH` isolated inside Btrfs workspace, `pids.max=96`, Btrfs workspace quota `192 MiB`.
  - `sandbox/worker/deploy/apparmor/judge-build-v1`: minimal JVM/JIT allowance while preserving `network=none`, `CapDrop=ALL`, read-only rootfs, `NoNewPrivs=1`, `Seccomp=2`, non-root `uid/gid=1000`.
  - `sandbox/worker/cmd/build-worker/` & `sandbox/worker/cmd/host-agent/`: wired manifest upload and host-agent platform/profile support.

### 1.2 Execution Orchestrator (`k1`) — Artifact `READY` → `CheckerTask` Fan-out
- `backend/src/services/checker/`:
  - **Materializer (`DISPATCHING → RUNNING`):** idempotently creates `CheckerExecution`, deterministic `CheckerCounterShard` distribution, and `CheckerTask` (`workShare=1n`) from `ExecutionTestcaseSnapshot`; handles `PROBLEM_TRIAL` 0-snapshot case cleanly; uses DB `clock_timestamp()` (ms) for `eligibleAt` and scheduling consistency.
  - **Attempt/Reservation & Outbox Publisher:** schedules `CheckerTaskAttempt` + `ExecutionReservation` preserving admission quota invariants (`auditAdmissionQuotaIntegrity=0`), respects cancellation gates, uses `SELECT ... FOR UPDATE SKIP LOCKED` across concurrent publishers without duplicate dispatches, strips hidden `inputData`/`expectedOutput` from outbound payloads, and enforces retry backoff.
  - **Background Loop & Queue Configuration:** wired in `backend/src/server.ts`, `backend/src/config/env.ts` (feature flag defaults `false`, enforces distinct checker queue URL), and `docker/elasticmq.conf` (8 queues total, `RedrivePolicy` with `maxReceiveCount=3` → `judge-checker-commands-dlq`).

---

## 2. Verification Evidence

### 2.1 Pinned `linux/arm64` Toolchain Images on Ubuntu ARM64 VM (`nb`)
| Toolchain | Pinned OCI Reference (`kltn-build`) | Size |
|---|---|---|
| **Java OpenJDK 21.0.13.1** | `docker.io/local/judge-java-openjdk21@sha256:1eab75df8ce0f1aa6a1c3b8f84b0cda30e2fd380d864b5d9d22826732684f231` | `492.1 MiB` |
| **Go 1.27.5 (static)** | `docker.io/local/judge-go-static@sha256:f6f7014876a1986bacdd9feec3125d60edc68c3883a0809ef7051c2a11e8523e` | `835.4 MiB` |

### 2.2 Containerd E2E, JVM/JIT Security & Btrfs Qgroup Quotas on `nb` (`aarch64`, kernel `6.8.0-155-generic`)
Persistent logs archived on `nb` under `/home/nb/spv2-day3-logs/`:

1. **Java/Go Containerd E2E + AppArmor/Seccomp/JIT (`day3-java-go-20270101T204753Z.log`)**
   - SHA-256: `3f1d4e983a458c3fbeb106b1e8eed82ebb4cf052aba6e42d7acf829a09f9c5bf`
   - `TestSPV2JavaGoContainerdEndToEnd`: **13/13 PASS** (`14.26s`), verified valid artifacts (`solution.jar` `1401 B`, Go ELF `2366545 B`), compile errors, symlink/path rejection, digest enforcement, and zero leftover containers/tasks.
   - Security & JIT probe under `judge-build-v1` (`enforce`): `Seccomp=2`, `NoNewPrivs=1`, `CapEff=0`, `Uid/Gid=1000`, `ROFS_WRITE` blocked, `NET_CONNECT` blocked, `JIT_LOOP_OK elapsed_ms=1`; both `solution.jar` and `solution-go` executed cleanly under `judge-build-v1` (only benign audit `DENIED` on `/proc/*/coredump_filter` write).

2. **Btrfs Qgroup 128 MiB (Java) & 192 MiB (Go) + eBPF EDQUOT (`day3-java-go-quota-20270101T205850Z.log`)**
   - SHA-256: `b5a7504c8682363f99f6fe7810edbbfe6e10e2ee6a0ab937df0e012f57b6810d`
   - `TestSPV2JavaGoQuotaBackedBuilds`: **4/4 PASS** (`14.44s`), `QUOTA_TEST_RC=0`:
     - `java_128mib_quota_and_fail_closed` (`0.78s`, `qgroup=0/283`, `limit=134217728 B`): fail-closed `BUILD_SCRATCH_QUOTA_UNENFORCED` verified; real build PASS (`usageAfter=16384 B`, `peakMiB=66.56`, `cpuMs=535`, `durMs=511`).
     - `go_192mib_quota_and_fail_closed` (`5.55s`, `qgroup=0/284`, `limit=201326592 B`): fail-closed verified; real build PASS (`usageAfter=33869824 B`, `peakMiB=285.52`, `cpuMs=5210`, `durMs=5272`).
     - `java_128mib_edquot_ebpf` (`0.87s`, `qgroup=0/285`, `headroom=16384 B`): eBPF observer `ok=true sysEDQUOT=1 sysENOSPC=0 btrfsMeta=2` → `BUILD_SCRATCH_QUOTA_EXCEEDED`, `staged=false`, `rejected=false`.
     - `go_192mib_edquot_ebpf` (`7.03s`, `qgroup=0/286`, `headroom=262144 B`): eBPF observer `ok=true sysEDQUOT=176 sysENOSPC=0 btrfsMeta=1014` → `BUILD_SCRATCH_QUOTA_EXCEEDED`, `peakMiB=335.55`, `staged=false`, `rejected=false`.
   - Kernel audit: `NO_KERNEL_ERRORS`. Post-check invariants: `CONTAINERS_LEFT=0`, `TASKS_LEFT=0`, `WORKSPACES_LEFT=0`, `BTRFS_INCONSISTENT=0`, only `0/5` qgroup remaining on `/mnt/btrfs-lab`.

### 2.3 Backend & Go Worker Verification (MacBook)
- **Backend TypeScript build & unit/contract suite (`RATE_LIMIT_ENABLED=false`):**
  - Day 3 targeted suite (`spv2-language-profile-registry`, `spv2-artifact-manifest`, `spv2-c-contract`, `middleware`, `checker-orchestrator`): **18/18 PASS** (`384.67ms`).
  - Full non-integration backend unit suite (25 files): **119/119 PASS** (`0` fail, `0` skipped, `3520.94ms`).
- **Orchestrator `k1` Disposable PostgreSQL & ElasticMQ 1.7.1 Integration:**
  - `checker-orchestrator.integration.test.mjs`: PASS (`3032.94ms` materializer — case A 5 snapshots / 2 shards 3+2, A2 idempotent, B `PROBLEM_TRIAL` 0 snapshots; outbox concurrent `SKIP LOCKED` 2 connections → 7 published / 0 duplicate / 2 cancelled, no hidden `inputData`/`expectedOutput` leakage, retry backoff, `auditAdmissionQuotaIntegrity=0`).
  - `checker-orchestrator-sqs.integration.test.mjs`: PASS on ElasticMQ 1.7.1 — 8 queues merged cleanly, `RedrivePolicy` (`maxReceiveCount=3` → `judge-checker-commands-dlq`), `createSqsCheckerCommandSender` round-trip and build-queue isolation verified.
- **Go Worker (`sandbox/worker`):**
  - `go vet ./...` (`darwin/arm64`, `linux/arm64`, `linux/amd64`): PASS.
  - `go test -count=1 ./...` (7/7 test packages): PASS.
  - Cross-compilation `GOOS=linux GOARCH=amd64 go build ./...` and `GOOS=linux GOARCH=arm64 go build ./...`: PASS.

---

## 3. Cleanup & Handoff to Day 4
- Temporary lab directory `/home/nb/day3-java-go-lab` removed from `nb`; persistent logs (`/home/nb/spv2-day3-logs/`) and pinned Java/Go images in `kltn-build` preserved.
- **Next milestone (Day 4):** Checker Worker Pool (consuming `judge-checker-commands` and verified build artifacts), Comparator, Result Aggregator, and Final Verdict projection.
