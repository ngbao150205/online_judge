# D2-E resource failure classification

## Checklist and baseline

Both repositories started clean on `backend-dev` at `d8b21bac844a69d85713275fb6dfc2a93cf3f70a`. The source for the reported 58/68 count was not found in tracked or untracked workspace documents, local Git checklist history, or available text attachments. This report does not assign IDs or reconstruct the ten original checklist titles.

Use the accepted historical results for B1 (14/14), Node/TS (10/10), Language Profile Alignment (5/5), PostgreSQL (9/9 suites, 58/58 TAP), strict quota-backed builds (5/5), memory peak (6/6), quota exhaustion fixture (5/5), and timeout/cancellation (6/6). Quota exhaustion fixture acceptance covers enforcement and observed behavior. The classification changes below have their own validation. [Resource matrix](DAY2_RESOURCE_ACCEPTANCE_MATRIX.md) · [UTM evidence](evidence/day2-utm-runtime-20270101.txt)

## Boundary audit

| Boundary | Behavior and evidence |
| --- | --- |
| Scratch allocation | Host Agent verifies Btrfs qgroup identity and effective quota. Acquisition returns structured quota evidence to the authorized Worker. Qgroup usage samples show accounted extents. They do not report which syscall failed. |
| Worker source staging | The Worker owns the write, sync and close calls. A kernel `EDQUOT` on the verified workspace now produces the bounded code `BUILD_SCRATCH_QUOTA_EXCEEDED`. Host `ENOSPC`, missing proof, ambiguous errno, and ordinary I/O errors retain the existing infrastructure path. |
| Compiler, bytecode and emit output | Containerd supplies exit status, output, CPU and memory accounting. Previously (D2-E.1), C/C++/Python exit 1 matched `CompilerRejected` and TypeScript exit 2 took `CONTAINERD_PROCESS_EXIT_NONZERO` because stderr and before/after qgroup reads could not prove errno. Under D2-E.3 (`0c65bbb`), a pure-Go `cilium/ebpf v0.22.0` observer (`raw_syscalls:sys_exit` + `btrfs_qgroup_reserve_data`/`meta` hooks with dynamic BTF offsets) authenticates kernel `EDQUOT` per container cgroup and assigns `BUILD_SCRATCH_QUOTA_EXCEEDED` only fail-closed when `WorkspaceQuotaEnforced`, non-zero exit, healthy observer, `SysEDQUOT > 0`, `SysENOSPC == 0`, and Btrfs EDQUOT counter `> 0`. |
| Artifact staging and upload | Failed container executions never stage a successful artifact. Worker artifact staging reads from the workspace and uploads to object storage. Upload or artifact read errors are distinct from a verified local workspace write failure. |
| Build result and settlement | The existing result enum has no disk-specific outcome. ReportBuildResult accepts the quota failure code under `BUILD_RESULT_SYSTEM_ERROR` and rejects inconsistent status before mutating durable state. Existing result replay and Host Agent launch-grant settlement keep outcome and physical release independent. The normal granted result path can release capacity once authenticated cleanup evidence is recorded. |
| Pre-launch cleanup | The Worker still closes the workspace-use lease and asks Host Agent to release the workspace on error. A source staging error occurs before a launch grant exists. The current grant settlement API cannot attest workspace-only cleanup to Backend. The local diagnostic leaves the existing transport backoff/reconciliation unchanged. It does not acknowledge the SQS message as completed or mark the reservation released. |
| Parent and retry | A durably accepted system failure follows the existing Parent system-failure path. New builds still carry one attempt and no retry budget. Queue backoff can redeliver the same attempt independently of build retry policy. |
| Observability | Existing Worker queue logging can distinguish the bounded scratch quota reason. The result API preserves the safe code with a durable job outcome only when a result is accepted. Diagnostic text is never an input to quota inference. |

Both D2-E.1 implementation gaps are now closed on local + ARM64 (`2c32657`, `0c65bbb`). Pre-grant workspace cleanup settlement is covered by D2-E.2 (`DAY2_PREGRANT_SETTLEMENT_ACCEPTANCE.md`). Compiler-side Btrfs scratch quota attribution is now implemented and live-verified on kernel `6.8.0-155-generic` (`aarch64`) by D2-E.3 (`0c65bbb`), including negative controls for spoofed stderr, read-only near-full JavaScript, and `/tmp` tmpfs `ENOSPC` (`-28`). Native `linux/amd64` kernel verification of the eBPF observer (BTF offsets, hooks, and `sys_exit`) remains mandatory before closing D2-E.

## Run the real Worker staging fixture on UTM

The Go fixture stages at most 64 KiB into an isolated, prefilled Btrfs workspace through the production staging function. It requires a real kernel `EDQUOT` and checks workspace removal through the provider.

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
set -o pipefail
metadata="$(sudo mktemp -d /var/tmp/spv2-d2e-staging.XXXXXX)"
sudo env JUDGE_SPV2_QUOTA_INTEGRATION=true \
  KLTN_BTRFS_ROOT=/mnt/btrfs-lab/workspaces \
  KLTN_BTRFS_META="$metadata" \
  "$(command -v go)" test -v ./cmd/build-worker \
  -run '^TestStageSourceWithRealScratchQuota$' -count=1 2>&1 |
  tee "/tmp/spv2-d2e-source-staging-$(date +%Y%m%d-%H%M%S).log"
```

## Distributed Step 3 readiness

The repository already contains canonical execution admission, transactional BuildRequested outbox delivery, the SQS consumer, mTLS claim and immutable fetch, private Host Agent Workspace/RunBuild operations, containerd execution, presigned payload/manifest upload, Backend independent verification, and launch-grant settlement. Disposable PostgreSQL and historical live acceptance exercise parts of this flow. The new resource regression uses fixture cleanup evidence with the production settlement API. It does not substitute for a distributed failure run.

Plan the isolated run on UTM with a disposable PostgreSQL database, a new ElasticMQ queue and local MinIO bucket, test-only identities, a dedicated Host Agent socket and SQLite journal, and isolated Btrfs workspace and metadata roots. Use the local queue configuration in `docker/compose.test.yml` and the MinIO settings documented by Compose. Main Compose forces an empty SQS endpoint. Run the acceptance Backend with a scoped environment or dedicated test override that explicitly selects the local ElasticMQ endpoint, and configure Build Worker with the corresponding `--sqs-endpoint-url`. Give MinIO separate internal and worker-reachable presign endpoints as needed. Use fixture-only credentials and point every AWS client at a local endpoint before enabling dispatch.

Provision Worker and Host Agent identities, the resource policy, test mTLS, permit keys, and verified AMD64 image references. Enable only the selected canonical route, Build outbox/dispatcher, worker claim, Host Agent control and artifact storage for the isolated environment. Submit valid and invalid fixtures, compare durable source and artifact identity through every hop, verify MinIO object digests independently, and assert terminal outcomes, attempt count, duplicate handling, cleanup and exactly one release. Keep JS/TS governed by their local opt-in. Include the resource-failure flow once its authoritative detection and pre-launch settlement are wired. No AWS infrastructure is needed for this local distributed check.

Local/ARM64 now covers pre-launch settlement (D2-E.2, `2c32657`) and the trusted eBPF compiler quota evidence channel (D2-E.3, `0c65bbb`). Remaining local work includes interactive staging acceptance, separating build limits from runtime `problem.timeLimit`/`problem.memoryLimit` (root cause at `acceptance.service.ts:326-337` -> `build-control.service.ts:620`), and expanding beyond the isolated 1-VM Step 3 `PLAYGROUND` C++ run (`d26ad80`). Per-language CPU, cancel, OOM, output-cap (`4096 B`) and PIDs checks passed 19/19 on ARM64/UTM (`115134`, `164614`). Native `linux/amd64` acceptance still requires re-running the eBPF observer, resource/TypeScript benchmarks, B1 (including the GNU `timeout` 9.1 `SIGSEGV 139` diagnostic), and the 2-node distributed E2E.

## Regression evidence

- Backend `npm run typecheck` and `npm test` passed. Build completed inside `npm test`. Full regression recorded 108 pass, 0 fail and 10 opt-in skips.
- The affected ReportBuildResult suite ran against a fresh disposable PostgreSQL container and passed 17 TAP tests with 0 failures and 0 skips. The D2-E case rejected the quota code paired with compile-error status, committed the system outcome with the artifact failed, then used the real post-launch settlement service with fixture evidence. Both result and settlement replays preserved the single evidence row and released reservation. No second build attempt exists.
- On the Ubuntu guest, `go test -p 2 ./... -count=1`, `go test -p 2 -race ./... -count=1`, and `go vet -p 2 ./...` passed. The staging integration is opt-in and needs operator sudo on Linux. It is not counted as a live pass.

## D2-E.1 live staging result and D2-E.2 follow-up

The guest's `074525` log confirms real Worker source staging returned `BUILD_SCRATCH_QUOTA_EXCEEDED` at qgroup `0/341` with 33,538,048 accounted bytes and a 33,554,432-byte hard limit. The two source hashes matched the reported run. The operator verified that tasks, containers and scratch subvolumes were gone and only the root qgroup and a persistent empty lock file remained. [Sanitized guest evidence](evidence/day2-utm-runtime-20270101.txt)

The boundary table reflects the D2-E.1 baseline updated with D2-E.3 (`0c65bbb`). D2-E.2 publishes trusted workspace cleanup by authorization through the private Host Agent API ([Pre-grant settlement acceptance](DAY2_PREGRANT_SETTLEMENT_ACCEPTANCE.md)).

## D2-E.3 live eBPF compiler EDQUOT result (`0c65bbb`)

- **Observer & fail-closed rule:** Pure-Go `github.com/cilium/ebpf v0.22.0` attaches `raw_syscalls:sys_exit` (`-122` `EDQUOT`, `-28` `ENOSPC`) plus `btrfs_qgroup_reserve_data` and `btrfs_qgroup_reserve_meta` hooks using dynamic BTF offsets on kernel `6.8.0-155-generic` (`aarch64`). `BUILD_SCRATCH_QUOTA_EXCEEDED` is assigned only when `WorkspaceQuotaEnforced == true`, exit is non-zero, observer status is healthy (`ok=true`), `SysEDQUOT > 0`, `SysENOSPC == 0`, and at least one Btrfs data/meta `EDQUOT` counter is `> 0`.
- **Dependency changes (`sandbox/worker/go.mod`):** Added direct `github.com/cilium/ebpf v0.22.0`; promoted `github.com/opencontainers/image-spec` (`v1.1.0` → `v1.1.1`, used directly by `kltn-worker/internal/build`) and `github.com/google/uuid v1.6.0` (used directly by `kltn-worker/internal/hostagent`) to direct; bumped indirect `github.com/klauspost/compress` (`v1.16.7` → `v1.18.0`) and `github.com/sirupsen/logrus` (`v1.9.3` → `v1.9.4`).
- **Live UTM `nb` results (durable logs in `/home/nb/spv2-day2-logs/`):**
  - `spv2-d2e3-live-20270101-104402.log` (`6282 B`): `TestSPV2PerLanguageResourceMatrix` `12/12 PASS` (`78.18s`). `cpp`, `c`, `python`, and `typescript` classified as `BUILD_SCRATCH_QUOTA_EXCEEDED` even though `ld` printed `"No space left on device"` (`quotaMsg=false`) and `tsc` printed `TS5033: Unknown system error -122`. Near-full read-only JavaScript (`btrfsMeta=1`, `sysEDQUOT=0`) and `spoofed_stderr_live` (`#error -122: Disk quota exceeded`) did not trigger false positives.
  - `spv2-d2e3-tmpfs-20270101-105153.log` (`1028 B`): `tmpfs_enospc_negative` `PASS` (`0.84s`). A 70 MiB static C++ array overflowed `/tmp` (`tmpfs size=64m`, below `RLIMIT_FSIZE=128 MiB`) in `as` (`/tmp/cc87HI0p.o`, `"No space left on device"`), recording `ok=true sysEDQUOT=0 sysENOSPC=1 btrfsData=0 btrfsMeta=0`, `exit=1`, `rejected=true`, `infra=""`, `staged=false`, `usageBytes=16384`.
  - `spv2-d2e3-regress-20270101-104902.log` (`11571 B`): post-dependency-bump containerd regression passed — `TestContainerdIntegrationB1` `14/14 PASS` (`15.99s`, including `btrfs_qgroup_64mib_enforced` `qgroup=0/367`) and `TestSPV2CContainerdEndToEnd` `2/2 PASS` (`1.50s`).
- **Host Agent binary & cleanup:** Rebuilt `/home/nb/spv2-ba575a7/bin/host-agent` (`34228493 B`, SHA-256 `3aa20e9d86b2795ee92420bab9465323c4489ef32fe796cc96473dc0655e089c`; prior `30b19b8e6ff89f47078fd6643e38985cd6d09c4931fa6beb9275b396b6e4630d` backed up at `/home/nb/spv2-ba575a7/bin.bak-20270101T105156Z/host-agent`). Post-checks on all three live runs confirmed only qgroup `0/5` (`16384`/`16384`, `none`), `inconsistent=0`, and zero remaining `kltn-build` tasks or containers.
- **Still open:** Native `linux/amd64` kernel verification of the eBPF observer, native `linux/amd64` PIDs checks (avoiding QEMU `qemu_thread_create` and the 45 s Node `SIGABRT` hang despite `RLIMIT_CORE=0:0`), separating Backend build limits from runtime testcase limits, 2-node distributed E2E (`PROBLEM_SUBMIT`/`PROBLEM_TRIAL`/other languages/Interactive worker), worker-only crash without Host Agent restart, and physical power-loss Btrfs testing. (`build-worker` is now rebuilt at `c44bbe51...`, `36341061 B`.)

## D2-E.4 live per-language resource results (`115134`, `164614`)

- **Durable logs (`/home/nb/spv2-day2-logs/`):**
  - `spv2-d2e4-live-20270101-115134.log` (`SHA-256: 1f2eb9987e758a3c9ac46ffaa74f502a274b98612059ce878016e772cac7ea6f`): `per_language_cpu_cancel_oom` `11/11 PASS` (`16.35s`, suite `16.55s` / `16.702s`, `d26ad80`) — cumulative CPU (`c`/`python`/`javascript`: `BUILD_CPU_TIME_LIMIT_EXCEEDED`), cancellation (`c`/`python`/`javascript`: `CANCELLED`, `started=true`), TS CPU quota throttle (`BUILD_WALL_TIMEOUT`), and OOM kill (`c` 16 MiB `exit=1`, `python` 16 MiB `exit=137`, `javascript` 24 MiB `exit=137`, `typescript` 256 MiB `exit=137`: all `BUILD_OOM_KILLED`, `rejected=false`, `removed=true`).
  - `spv2-d2e4-pids-out-20270101-164614.log` (`SHA-256: 6153628ffae8e380baffa7f725c39894e2c358395801eecad71d3503b354ceb4`): `per_language_output_and_pids` `8/8 PASS` (`115.08s`, suite `115.171s`) — `4096 B` output cap (`c`/`python`/`javascript` `stderr`, `typescript` `stdout`, all `BUILD_OUTPUT_LIMIT_EXCEEDED`, `exit=137`, `removed=true`); PIDs limit (`c`/`python` `pids.max=1` hit `qemu: qemu_thread_create`, `exit=133`, `CONTAINERD_PROCESS_EXIT_NONZERO`; `javascript`/`typescript` `pids.max=2` hit Node `uv_thread_create` assert and hung until the 45 s context timeout despite `RLIMIT_CORE=0:0` at `containerd_linux.go:311`, `exit=137`, `removed=true`).
- **Post-check (`164614`):** Only qgroup `0/5` (`16.00KiB`), `INCONSISTENT=0`, `CONTAINERS_LEFT=0`, `TASKS_LEFT=0`.
