# Submission Pipeline V2 — Day 2 Local ARM64 Acceptance

Date: 2027-01-01
Repository: `judge-system-monorepo`
Branch: `backend-dev`
Baseline HEAD: `a41acaffa0ee3f9306245b1a89f8b3b821120c81`

## Status

**Day 2 acceptance remains open.** The production Btrfs provider passed on Ubuntu UTM. The existing containerd B1 run passed 12 of 14 cases. Isolation passed in a targeted retest after the operator restored QEMU 8.2.3. The original CPU quota workload still failed. The replacement CPU test passed twice, the next full B1 run passed 14/14, and Node/TypeScript containerd E2E passed 10/10 on UTM. Quota-backed compiler runs and per-language resource cases remain open. See the [resource matrix](DAY2_RESOURCE_ACCEPTANCE_MATRIX.md).

## D2-B1 CPU quota investigation

The operator ran the privileged tests. The acceptance logs below were read directly from the guest over SSH.

| Evidence | Result |
| --- | --- |
| `/tmp/spv2-day2-btrfs-20270101-043518.log` | **PASS** at both 32 MiB and 64 MiB. The kernel returned EDQUOT. Referenced bytes after rejection were 33,538,048 of 33,554,432 and 67,059,712 of 67,108,864. Both cases verified Release and cleanup. |
| `/tmp/spv2-day2-b1-20270101-044045.log` | **12 PASS, 2 FAIL**. CPU quota workload and isolation failed. Cancellation, wall timeout, cumulative CPU limit, output cap, PID limit, OOM and the container Btrfs case passed. |
| `/tmp/spv2-day2-b1-retest-20270101-044239.log` | Isolation **PASS** after the QEMU registration change. Original CPU quota workload **FAIL** again. Across the two runs, 13 distinct cases passed. |
| `/tmp/spv2-cpu-{natural,signal-sleep,original}-20270101-044838.log` | Natural completion **PASS**. The two expiry workloads **FAIL** with target signal 11, including the sleeping child. |
| `/tmp/spv2-cpu-acceptance-20270101-044917.log` and `/tmp/spv2-cpu-acceptance-20270101-045013.log` | Both **PASS**. The 250m group recorded 30 and 31 throttles, and 2,203,399 and 2,294,964 µs throttled. Control recorded 0 and 1 throttles. |
| `/tmp/spv2-b1-full-20270101-045159.log` | **14 PASS, 0 FAIL, 0 SKIP** in one run, package duration 15.378 s. |
| `/tmp/spv2-node-ts-e2e-20270101-045309.log` | **10 PASS, 0 FAIL, 0 SKIP**, package duration 77.822 s. Valid JS/TS, invalid JS/TS syntax and TS type, wrong profile/digest, source checksum, path traversal and symlink artifact cases passed. |

[Sanitized guest evidence and test hashes](evidence/day2-utm-runtime-20270101.txt) records results obtained at guest HEAD `a41acaffa0ee3f9306245b1a89f8b3b821120c81`, with the dirty CPU and Btrfs test versions shown in the evidence.

The original workload hit target signal 11 with an empty stdout in both runs. Accounting was 1,954 ms over 7.863 s and 1,869 ms over 7.459 s, approximately 24.85% and 25.06% of end-to-end time. These observations are consistent with throttling. They neither establish why the process failed nor prove CPU quota enforcement by themselves. The guest interpreter is `/usr/local/libexec/qemu-x86_64-static-8.2.3` with verified SHA-256 `55da779cf1719c8579252b5cc5d6c6e1e906dd397da1299585f3f6c3456b3451`.

The runtime derives 25,000 µs per 100,000 µs from the 250m policy and writes both fields into the OCI Linux CPU spec. The native client resolves the task cgroup from its host PID and reads `cpu.stat` to enforce cumulative CPU time separately. The recorded failure occurred on the GNU `timeout` workload path. The sleeping-child control reproduces the same signal failure without a busy loop. The natural-completion control passes. The expiry path remains an emulation compatibility diagnostic for native comparison.

The new test compiles a trusted C fixture in the pinned GCC container and runs the same binary with 1000m and 250m limits. The single thread performs a volatile recurrence for 750 ms of thread CPU time and exits naturally under a 15-second external Go deadline. A host-side sampler resolves each task PID and reads live `cpu.max`, `usage_usec`, `nr_throttled` and `throttled_usec`. The assertion checks the exact quota and period, positive accounting consistent with the final runtime measurement, and increased throttling at 250m. The 250 ms differential leaves room for startup, scheduling, and sample timing across roughly 750 ms of CPU work. Exit status, termination evidence, container removal, cgroup population, and test workspace removal also have assertions. The original reproduction and two controls stay available under the diagnostic setting.

Mac and guest now share HEAD `ba575a7440a3167e92be794e3011ca6232290786`. The guest fast-forward added the Build Worker slot lifecycle commit. All 145 tracked Worker and protobuf files had matching SHA-256 across Mac and guest after reconciliation, including the earlier dirty CPU and Btrfs tests. Go unit, race, vet, and AMD64 cross-build for Build Worker and Host Agent passed on UTM. The live runtime results above are historical results at the earlier baseline. Noninteractive sudo still requires operator input for the new quota-backed compiler matrix.

### Privileged CPU acceptance on Ubuntu UTM

Run these commands in Bash. Each run writes a separate log to `/tmp` and retains the test exit code through the pipe.

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
set -o pipefail
gcc_ref='docker.io/library/gcc@sha256:a689e29bc3adf4663ef9a141d23081252764d1319c63f591a027bd6fd676f4c1'
go_bin="$(command -v go)"
stamp="$(date +%Y%m%d-%H%M%S)"

for diagnostic in natural signal-sleep original; do
  sudo env JUDGE_CONTAINERD_INTEGRATION=true JUDGE_CONTAINERD_IMAGE_REF="$gcc_ref" \
    JUDGE_B1_CPU_DIAGNOSTIC="$diagnostic" "$go_bin" test -v ./internal/build \
    -run '^TestContainerdIntegrationB1$' -count=1 2>&1 |
    tee "/tmp/spv2-day2-b1-cpu-$diagnostic-$stamp.log"
  printf '%s exit=%s\n' "$diagnostic" "$?"
done

sudo env -u JUDGE_B1_CPU_DIAGNOSTIC JUDGE_CONTAINERD_INTEGRATION=true \
  JUDGE_CONTAINERD_IMAGE_REF="$gcc_ref" "$go_bin" test -v ./internal/build \
  -run '^TestContainerdIntegrationB1$/^d1_s1_host_cpu_quota$' -count=1 2>&1 |
  tee "/tmp/spv2-day2-b1-cpu-acceptance-$stamp.log"

sudo env -u JUDGE_B1_CPU_DIAGNOSTIC JUDGE_CONTAINERD_INTEGRATION=true \
  JUDGE_CONTAINERD_IMAGE_REF="$gcc_ref" "$go_bin" test -v ./internal/build \
  -run '^TestContainerdIntegrationB1$' -count=1 2>&1 |
  tee "/tmp/spv2-day2-b1-full-$stamp.log"

sudo ctr -n kltn-build tasks ls
sudo ctr -n kltn-build containers ls
sudo btrfs subvolume list -o /mnt/btrfs-lab/workspaces
sudo btrfs qgroup show --sync --raw -r /mnt/btrfs-lab
```

The tests remove their own workspaces and tasks. If the inventory shows a leftover, capture its exact ID, process state and qgroup row before any manual removal. Shared resources require ownership verification.

## Environment and repository

The following was observed from the Ubuntu UTM guest over SSH:

| Item | Evidence |
| --- | --- |
| OS / architecture | Ubuntu 24.04.4 LTS, `aarch64` |
| Kernel | `6.8.0-155-generic` |
| Go | `go1.27.5 linux/arm64` |
| containerd | `2.2.1`, systemd service active |
| runc | `1.3.4-0ubuntu1~24.04.1` |
| QEMU | `qemu-x86_64` reports 8.2.2; binfmt interpreter is `qemu-x86_64-static-8.2.3` |
| cgroups | cgroup v2 (`cgroup2fs`); controllers include `cpuset cpu io memory hugetlb pids rdma misc` |
| Btrfs | `/mnt/btrfs-lab` mounted from `/dev/loop0`; 2.0 GiB, 5.9 MiB used, 1.8 GiB available at preflight |
| Containerd socket | `/run/containerd/containerd.sock`, mode `0660`, owner/group `root:root`; `nb` cannot connect directly |
| Repository | `backend-dev`, HEAD `a41acaffa0ee3f9306245b1a89f8b3b821120c81` |

The installed `btrfs` CLI does not support `btrfs quota status`. The provider uses its sysfs fallback. The privileged provider log above supplies the actual quota and cleanup evidence.

Initial guest status preserved five modified tests and three untracked evidence reports. The initial Btrfs test change was `sandbox/worker/internal/build/scratch_btrfs_release_linux_test.go`. The existing five test edits and the three evidence documents were preserved. The earlier runtime-only acceptance was test-only. The subsequent backend admission and Compose changes are documented in the [language profile report](DAY2_LANGUAGE_PROFILE_ACCEPTANCE.md). No commit or push was made.

## Btrfs test change

The misleading `TestBtrfsReleaseHeavyWriteAndCancelRegression` name was changed to `TestBtrfsReleaseHeavyWriteQuotaEnforcement`; cancellation is covered by the separate containerd `cancel_kills_and_removes` case.

The production-provider integration test now runs sequential 32 MiB and 64 MiB cases and checks:

- `Acquire` returns verified quota evidence and the requested exact limit.
- The qgroup ID matches the actual Btrfs subvolume ID.
- Initial accounting is readable and within the limit.
- A half-limit write completes, `Sync`/`Close` succeed, and real qgroup accounting increases while staying below the limit.
- The above-limit write records `Write`, `Sync`, and `Close` errors and requires `syscall.EDQUOT`. `ENOSPC` and unrelated errors fail the test.
- Post-failure qgroup accounting remains readable and at or below the hard limit.
- The real provider `Release` removes the subvolume, qgroup row, and ownership metadata. `t.Cleanup` attempts `Release` on earlier assertion failures.

The real provider test passed on the guest. See the privileged log and byte counts above.

## Earlier non-privileged test evidence

Commands ran from `/home/nb/judge-system-monorepo-utm/sandbox/worker` unless noted:

| Command | Result |
| --- | --- |
| `go test ./internal/build ./internal/hostagent` | PASS |
| `go test ./... -count=1` | PASS |
| `go test -race ./... -count=1` | PASS |
| `go vet ./...` | PASS |
| `gofmt -d internal/build/scratch_btrfs_release_linux_test.go` | PASS; no diff |
| `git diff --check -- sandbox/worker/internal/build/scratch_btrfs_release_linux_test.go` | PASS |
| `go test -v ./internal/build -run '^(TestBtrfsReleaseHeavyWriteQuotaEnforcement|TestContainerdIntegrationB1)$' -count=1` | Both integration tests SKIPPED: their opt-in env vars were absent; no privileged test was run |
| `go test -v ./internal/hostagent -run '^TestSPV2NodeContainerdEndToEnd$' -count=1` | SKIPPED: `JUDGE_CONTAINERD_INTEGRATION` was absent; no Node container was run |
| `GOOS=linux GOARCH=arm64 go test -c ... ./internal/build` on Mac | PASS; Linux ARM64 test binary compiled, not executed |

A separate Mac-host attempt at `go test ./internal/build ./internal/hostagent` had `internal/build` PASS and `internal/hostagent` fail because the sandbox denied the `httptest` loopback listener (`listen tcp6 [::1]:0: bind: operation not permitted`). The authoritative non-privileged regression commands above passed on the Ubuntu guest.

## Btrfs rerun and Node/TypeScript acceptance commands

An interactive operator must first inspect the local containerd image references:

```bash
cd /home/nb/judge-system-monorepo-utm
sudo ctr -n kltn-build images ls
```

To reproduce the passing Btrfs result, run the production scratch-provider test. It uses an isolated metadata directory and the existing Btrfs workspaces directory:

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
sudo install -d -o root -g root -m 0700 /var/tmp/spv2-day2-btrfs-metadata
sudo env \
  KLTN_BTRFS_STRESS=1 \
  KLTN_BTRFS_ROOT=/mnt/btrfs-lab/workspaces \
  KLTN_BTRFS_META=/var/tmp/spv2-day2-btrfs-metadata \
  "$(command -v go)" test -v ./internal/build \
  -run '^TestBtrfsReleaseHeavyWriteQuotaEnforcement$' -count=1
```

After confirming the digest-pinned GCC and Node references in the image list, run the containerd security/resource/cancellation suite with the GCC manifest reference:

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
sudo env \
  JUDGE_CONTAINERD_INTEGRATION=true \
  JUDGE_CONTAINERD_IMAGE_REF='docker.io/library/gcc@sha256:a689e29bc3adf4663ef9a141d23081252764d1319c63f591a027bd6fd676f4c1' \
  "$(command -v go)" test -v ./internal/build \
  -run '^TestContainerdIntegrationB1$' -count=1
```

The separate Node 24 / TypeScript 5.9 end-to-end test uses the previously recorded image digest. Confirm that the local image name matches `ctr images ls` before running:

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
sudo env \
  JUDGE_CONTAINERD_INTEGRATION=true \
  JUDGE_CONTAINERD_IMAGE_REF='docker.io/library/judge-spv2-node24-ts59@sha256:a0cb6cc94007dc0dec00c69d3208a270bab44aea2071639115ae200023bbc983' \
  "$(command -v go)" test -v ./internal/hostagent \
  -run '^TestSPV2NodeContainerdEndToEnd$' -count=1
```

If an image reference differs from the one above, use the exact locally loaded digest-pinned reference. Do not pull an unpinned image or change security/resource policy to make a test pass. Report full test output so real quota accounting, cancellation, container removal, and scratch cleanup can be recorded. Do not delete any leftover subvolume/qgroup if a test reports cleanup failure; preserve it for reconciliation.

## Acceptance gates

| Gate | Status | Evidence / remaining work |
| --- | --- | --- |
| Btrfs provider test strengthened | **IMPLEMENTED** | Test source changed and Linux ARM64 compile passed |
| Btrfs 32/64 MiB hard quota, below/above write, EDQUOT and accounting | **PASS** | Both hard limits and EDQUOT verified in the privileged provider log |
| Btrfs provider Release and cleanup | **PASS** | Both cases verified subvolume, qgroup row and metadata removal |
| Containerd cancellation/resource/security cases | **PASS** | Full 14/14 under UTM emulation at the historical baseline |
| Node/TS containerd E2E on UTM ARM64 | **PASS** | 10/10 containerd build cases under UTM emulation, scratch quota off in this older suite |
| UTM non-privileged Go regression, race, vet | **PASS** | Commands above; opt-in integration is not included in this PASS |
| Quota-backed compiler and per-language resource gates | **OPEN** | See [resource matrix](DAY2_RESOURCE_ACCEPTANCE_MATRIX.md) |
| Native AMD64 | **NOT VERIFIED** | UTM is ARM64 with QEMU; AWS native host remains a separate gate |
| Distributed E2E and Day 2 completion | **NOT VERIFIED** | Mandatory gates remain open |

Earlier D2-E1/E2 evidence is retained in [DAY2_E1_E2_RUNTIME_MANIFEST_ACCEPTANCE.md](DAY2_E1_E2_RUNTIME_MANIFEST_ACCEPTANCE.md). Native AMD64 requirements remain in [DAY2_NATIVE_AMD64_ACCEPTANCE.md](DAY2_NATIVE_AMD64_ACCEPTANCE.md).

## Quota-backed compiler builds (`051158`) and consolidation appendix

Consolidation date: 2027-01-01. Current repository HEAD on both MacBook and Ubuntu UTM `nb` is `ba575a7440a3167e92be794e3011ca6232290786` (historical runtime logs `043518`–`051158` reflect the guest state recorded above prior to committing uncommitted test/alignment edits). Aggregate SHA-256 across `sandbox/worker/{internal/build,internal/hostagent,cmd}` (`maxdepth 3`, `*.go`) matches on both hosts: `54356597e310e16cad8c2262eea7e1788a036434204ded6f59dd66409b7e2b46`.

### Quota-backed compiler run (`051158`)

| Log | SHA-256 | Result |
| --- | --- | --- |
| `/tmp/spv2-quota-matrix-20270101-051158.log` | `502c51e014dac335a9f6c74658669d6b20aba37cc64d8cae4b6976699b83999c` | **5/5 PASS** (`27.923 s`, `RequireScratchQuota: true`, 32 MiB Btrfs workspaces): `cpp` `qgroup=0/300` (`0.97s`, `usage=32768`, `cpuMs=630`), `python` `qgroup=0/301` (`1.13s`, `usage=16384`, `cpuMs=863`), `c` `qgroup=0/302` (`0.70s`, `usage=32768`, `cpuMs=475`), `javascript` `qgroup=0/303` (`0.54s`, `usage=16384`, `cpuMs=359`), `typescript` `qgroup=0/304` (`24.56s`, `usage=16384`, `cpuMs=24322`). Ran before syncing strict assertion revision `fcf82631`; strict rerun remains open. |

### Verified worker source and test SHA-256

| File | SHA-256 |
| --- | --- |
| `sandbox/worker/internal/build/input.go` | `c6179c5b7f0537e1eb419cd016ada483f9a49b6af3e5b2046d3b4d27d426acd3` |
| `sandbox/worker/internal/build/input_test.go` | `7810b5cf000045847737d960781541acf56a6d97185ab17fc955e1c4c0032111` |
| `sandbox/worker/internal/build/containerd_integration_linux_test.go` | `b0ad1c6d05dfd2fbe8bcf3b0d1b6876dc90ce48d9b1dfc1a2c3853d5ebe9f6e3` |
| `sandbox/worker/internal/build/scratch_btrfs_release_linux_test.go` | `9530f5746ccc60f6ce670d6f6205848d5d5bb5b1c3c05c9e6ce9f4aac85c501e` |
| `sandbox/worker/internal/hostagent/spv2_scratch_integration_linux_test.go` | `fcf826313cd4e433bfd7fbbe44fa8591a078f4b70eff0ca3528431b6004575cf` |
| `sandbox/worker/internal/hostagent/spv2_node_integration_linux_test.go` | `84dc4e09eb735c6882b394c4b4a8b4e81d2bb34ae11167546d4a344087d1c17e` |
| `sandbox/worker/internal/hostagent/spv2_c_integration_linux_test.go` | `dc87022de0c1302db38dd7ba9d188aeaea30774058a90b2e216bf2f0046243fc` |
| `sandbox/worker/internal/hostagent/d2b5_python_integration_linux_test.go` | `c5f4f3a3460ebfe0988509d25d0892ea06a518a8b0cb88bc5e02a851f70e172b` |

### Legacy image and platform mismatch notes (#63)

- **`:lab-v1` manifest platform warning:** The local D2-E1/E2 image tag `judge-spv2-node24-ts59:lab-v1` (image ID `sha256:56c5cb5493ca0f42183380937e15099195113aff763f3ab88fb5af03c7968c4e`, declared `linux/amd64` on ARM64 Docker Desktop) emitted `no match for platform in manifest: not found`, re-observed during UTM `051158`. It must not be treated as native `linux/amd64` acceptance.
- **Legacy references (`node:24-bookworm-slim`, `entrypoint.sh`, `:lab-v1`):** Scanned during consolidation — sandbox/worker/Dockerfile:13:COPY worker/entrypoint.sh /usr/local/bin/judge-entrypoint
- **Action:** Keep production images digest-pinned per target platform on AWS `linux/amd64`; audit and retire any unpinned or legacy script references separately before D2-E closure.
- **Cross-reference:** See [DAY2_LANGUAGE_PROFILE_ACCEPTANCE.md](DAY2_LANGUAGE_PROFILE_ACCEPTANCE.md) for registry, admission, outbox, and Manifest v2 verification.

## Phụ lục consolidation cuối Local + ARM64 (061012 & PG disposable)

- `TestSPV2QuotaBackedBuilds` bản chặt `fcf82631`: PASS 5/5 trong `25.83s` (`/tmp/spv2-quota-matrix-strict-20270101-061012.log`, SHA-256 `fcf4e4ff7c219291e83bc66b214e36d4efdb580468bbcefbf77f62efcabffe15`, đã sao lưu vào `docs/evidence/day2-utm-runtime-20270101.txt`). Cleanup `kltn-build` và Btrfs (`qgroup 0/5`, `inconsistent=0`) sạch; còn 5 file `.lock` 0 byte trong `/var/tmp/spv2-quota-matrix.MXc0Pa`.
- Kho image containerd `kltn-build` trên VM `nb` vẫn chứa hai tham chiếu legacy cần lưu ý khi chuyển sang D2-E: `docker.io/library/judge-spv2-node24-ts59:lab-v1` (cảnh báo `no match for platform in manifest: not found`) và `docker.io/library/node:24-bookworm-slim` (`sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202`).
- Giải thích chênh working tree giữa 2 máy: `nb` có 9 file `M` (Go parity hoàn toàn ở `HEAD ba575a7`), MacBook có 23 file `M` gồm batch Backend Language Profile / Admission / Outbox / Docs. Riêng `backend/tests/migrations.integration.test.mjs`: cả 2 máy chung hunk reconciler/metric (`21` dòng diff trên `nb`), MacBook có thêm hunk `buildMaxAttempts: 1` (`37` dòng diff).
- MacBook PostgreSQL disposable: 7/7 suite cũ (`56/56` TAP pass) + `spv2-node.integration.test.mjs` PASS, `leftover_containers=0`.

## Phụ lục đóng Phần 4 — Git Baseline + Language Profile Alignment

- Đã bổ sung `backend/tests/spv2-cpp-python.integration.test.mjs` PASS (`0` leftover) để đối xứng hóa 5/5 ngôn ngữ trên PostgreSQL disposable mTLS cùng `spv2-c` và `spv2-node`.
- Đã kiểm tra secret guard toàn bộ thay đổi (xác nhận `spv2-node:40` là `randomBytes` runtime, `d2b5:121` là fixture test, `.env.example` chỉ chứa giá trị mặc định không nhạy cảm) và tách thành 4 commit local trên `backend-dev` (chưa `git push`).

## Phụ lục Part 5 — Per-language Resource Enforcement (2027-01-01)

- Hoàn tất kiểm chứng `memory.peak` 6/6, `edquot_32mib` 5/5 (`cpp`/`c`/`python`/`javascript`/`typescript`), và `timeout_cancel_limits` 6/6 trên VM `nb` (`070223`, `070811`, `071213`). Xem bảng đầy đủ tại `docs/DAY2_RESOURCE_ACCEPTANCE_MATRIX.md` và log trích xuất tại `docs/evidence/day2-utm-runtime-20270101.txt`.
- **`tsc` `memory.peak` dưới QEMU 8.2.3:** `506.11–535.76 MiB` → giữ `MemoryLimitMiB: 1024` và JS/TS `enabled: false` cho tới khi đo native `linux/amd64`.
- **Sai khác `binfmt_misc` hiện hành trên `nb`:** đang trỏ `/usr/local/libexec/qemu-x86_64-static-8.2.3` (`enabled`, `flags: POF`) thay vì `/usr/libexec/qemu-binfmt/x86_64-binfmt-P`.
- **Nợ kỹ thuật `EDQUOT` cho D2-E:** Đã khép trên local + ARM64 ở D2-E.3 (`0c65bbb`, eBPF observer fail-closed); giữ mở bước xác minh lại trên kernel `native linux/amd64`.

## D2-E classification checkpoint

The historical runtime, language, disposable PostgreSQL, and resource evidence above remains accepted at its recorded scope. The Worker distinguishes kernel `EDQUOT` during verified source staging (D2-E.1), D2-E.2 covers pre-grant workspace cleanup settlement (`2c32657`, doc `0bb10e8`), and D2-E.3 closes compiler-side Btrfs `EDQUOT` attribution on ARM64 (`0c65bbb`). Native `linux/amd64` verification remains open. [D2-E classification, exact staging command and distributed plan](DAY2_E_RESOURCE_CLASSIFICATION.md)

## D2-E.2 pre-grant settlement

D2-E.1 live Worker staging passed on UTM with the 32 MiB Btrfs hard limit. The SSH-verified log reports qgroup `0/341`, 33,538,048 used bytes and the expected quota code. The new pre-grant settlement path uses an authenticated Host Agent's durable cleanup journal. PostgreSQL acceptance exercises competition with grant issuance and reclaim, plus capacity reuse with a one-slot worker. Distributed and native AMD64 gates remain separate. [Guest evidence](evidence/day2-utm-runtime-20270101.txt) · [Pre-grant acceptance and remaining cases](DAY2_PREGRANT_SETTLEMENT_ACCEPTANCE.md)

## D2-E.3 compiler Btrfs scratch quota classification (eBPF)

- **Git sync (Mac ↔ UTM `nb`):** Both hosts are aligned cleanly on `backend-dev` at `0c65bbb` (`0c65bbb84446f0269f8eadf866f08faa58ce08c7`, 10 files `+1065/-24`), fast-forwarded from `2c32657` via bundle `/tmp/d2e3-ebpf-from-2c32657.bundle` (SHA-256 `008f5713d76c2d5d54265636cbd4b3f2729bc36c7ccbfd831344f1e2885a7688`, includes `0bb10e8`). Not pushed. `docs/TASK_62.2-6_FINAL_ACCEPTANCE.md` remains modified/uncommitted on MacBook outside D2-E.3.
- **Test parity & unit/cross-build:** `sandbox/worker/internal/hostagent/spv2_resource_matrix_linux_test.go` SHA-256 `7c8095234b344f827defca03d3e5c34bc5fec06c38bf775ddd289a81ae19fead` matches Mac ↔ `nb`. `go test -race -count=1 ./internal/build ./internal/hostagent` passed on Mac (`5.168s` / `2.189s`) and `nb` (`4.676s` / `1.890s`); `linux/amd64` and `linux/arm64` cross-builds passed.
- **Binary rebuilt on `nb`:** `/home/nb/spv2-ba575a7/bin/host-agent` (`34228493 B`, SHA-256 `3aa20e9d86b2795ee92420bab9465323c4489ef32fe796cc96473dc0655e089c`, pure-Go `cilium/ebpf v0.22.0`); prior binary `30b19b8e6ff89f47078fd6643e38985cd6d09c4931fa6beb9275b396b6e4630d` (`32323384 B`) backed up at `/home/nb/spv2-ba575a7/bin.bak-20270101T105156Z/host-agent`. `build-worker` remains at `ca85349` (`290ab340...`).
- **Live evidence (durable in `/home/nb/spv2-day2-logs/`):** `spv2-d2e3-live-20270101-104402.log` (`12/12 PASS`, `78.18s`), `spv2-d2e3-tmpfs-20270101-105153.log` (`tmpfs_enospc_negative PASS`, `0.84s`), and `spv2-d2e3-regress-20270101-104902.log` (`TestContainerdIntegrationB1` `14/14 PASS` `15.99s`, `TestSPV2CContainerdEndToEnd` `2/2 PASS` `1.50s`). Post-check: only qgroup `0/5` (`16384`/`16384`, `none`), `inconsistent=0`, zero leftover `kltn-build` tasks or containers.
- **Open items:** Native `linux/amd64` re-verification (eBPF observer, TS `memory.peak`/`cpuMs`, B1 / GNU `timeout` 9.1 `SIGSEGV 139`, `pids_limit`), expanding beyond the isolated 1-VM Step 3 `PLAYGROUND` C++ run (`d26ad80`; `redis.integration.test.mjs` PASS `1/1`, `1214.22 ms`), separating Backend build limits from runtime testcase limits, `nb` `binfmt_misc` drift (`qemu-x86_64-static-8.2.3`), worker-only crash without Host Agent restart, and physical power-loss Btrfs testing. See [D2-E classification](DAY2_E_RESOURCE_CLASSIFICATION.md) and [resource matrix](DAY2_RESOURCE_ACCEPTANCE_MATRIX.md).

## D2-E.4 per-language CPU, cancel, OOM, output cap & PIDs (`115134`, `164614`)

- **Binary & repo state (`d26ad80`):** Mac and `nb` are aligned on `backend-dev` at `d26ad80` (not pushed); `build-worker` was rebuilt at `c44bbe51...` (`36341061 B`). `docs/TASK_62.2-6_FINAL_ACCEPTANCE.md` was backed up and restored to `HEAD`.
- **Durable logs (`/home/nb/spv2-day2-logs/`):**
  - `spv2-d2e4-live-20270101-115134.log` (`SHA-256: 1f2eb9987e758a3c9ac46ffaa74f502a274b98612059ce878016e772cac7ea6f`): `per_language_cpu_cancel_oom` `11/11 PASS` (`16.35s`, suite `16.55s` / `16.702s`) — cumulative CPU (`c`/`python`/`javascript`), cancel (`c`/`python`/`javascript`), TS CPU quota throttle (`BUILD_WALL_TIMEOUT`), and OOM kill (`c` 16 MiB `exit=1`, `python` 16 MiB / `javascript` 24 MiB / `typescript` 256 MiB `exit=137`, all `BUILD_OOM_KILLED`, `removed=true`).
  - `spv2-d2e4-pids-out-20270101-164614.log` (`SHA-256: 6153628ffae8e380baffa7f725c39894e2c358395801eecad71d3503b354ceb4`): `per_language_output_and_pids` `8/8 PASS` (`115.08s`, suite `115.171s`) — `4096 B` output cap (`c`/`python`/`javascript` `stderr`, `typescript` `stdout`, all `BUILD_OUTPUT_LIMIT_EXCEEDED`, `exit=137`, `removed=true`); PIDs limit (`c`/`python` `pids.max=1` hit `qemu: qemu_thread_create`, `exit=133`; `javascript`/`typescript` `pids.max=2` hit Node `uv_thread_create` assert and hung until the 45 s context timeout despite `RLIMIT_CORE=0:0` at `sandbox/worker/internal/build/containerd_linux.go:311`, `exit=137`, `removed=true`). Re-verify PIDs behavior on native `linux/amd64`.
- **Follow-up cleanup & Step 3 notes:** Old `/var/tmp/spv2-quota-matrix.MXc0Pa` lock dir is already gone (`NO_OLD_LOCK_DIR`); post-check on `nb` showed only qgroup `0/5` (`16.00KiB`), `inconsistent=0`, zero leftover tasks or containers. On MacBook, `redis.integration.test.mjs` passed `1/1` (`1214.22 ms`, `REDIS_INTEGRATION_RC=0`). Isolated 1-VM Step 3 (`step3-d26`, 2 `PLAYGROUND` C++ runs) exposed the `BUILD_WALL_TIMEOUT` chain when `problemId` is absent (`acceptance.service.ts:326-337,389` → `build-outbox-publisher.service.ts:285` → `build-control.service.ts:620`, constrained by `withinPolicy` in `toolchain_registry.go:290-298`).

## Closeout Step 3 Live Stack (#54b/#54c), Cleanup (#54a/#16/#39) & Final Git Sync (#55a)

- **Baseline before `#54c`:** `04b12e6` (`backend-dev`, ahead `67` vs `origin/backend-dev`).
- **Migration added (`#54c`):** `20270102000000_host_agent_command_cleanup_verified` (`ALTER TABLE "host_agent_commands" ADD COLUMN "resourceCleanupVerified" BOOLEAN;`).
- **Pre-push verification & secret audit:**
  - Go (`sandbox/worker`): `go vet ./internal/hostagent/...`, `go test -count=1 ./internal/hostagent/...` (`0.779s`), `linux/amd64` and `linux/arm64` builds passed.
  - Backend: `npx prisma validate`, `npx tsc --noEmit`, `tests/host-agent-settlement-reconciler.test.mjs` (`7/7 PASS`, `74.36ms`).
  - Redacted secret-guard scan across `origin/backend-dev..HEAD`: `10/10` hits verified synthetic test/doc fixtures (`127.0.0.1`/`localhost` port `1` / `sed` template / `dummy` strings, and `TEST-PRIVATE-SECRET` stub in `backend/tests/host-agent-permit.test.mjs:299`).
- **HTTP Stop/reclaim live (`#54b`, `PLAYGROUND` C++):**
  - Execution `f8dda207-4988-47fa-86b7-25d321b05058` (`HTTP 202`, `33ms`; `auth_sessions` `4a18bce8` revoked after `0s`).
  - `STOP_PRIMARY 202` (`USER_STOP`, `cancelGen=1`), `STOP_REPLAY 202` (`replayed=true`), `STOP_CONFLICT 409` (`EXECUTION_GATE_ALREADY_CLOSED`).
  - `CANCEL_BUILD` `3e432363` `SETTLED` (`deliveryCount=1`, ack `235ms`, `run:808cc5c7-...`); grant `ec4d5142` `SETTLED` (`419ms`, `btrfs:0_278:removed`); `build_job` `e51d1314` & exec `CANCELLED` (`1.263s`); `ctr kltn-build` empty, Btrfs `0/5`, `inconsistent=0`.
- **Worker-only crash & startup qgroup recovery (`#54c`, `host-agent` `614428e1...`, `epoch=3`):**
  - Startup recovery `qgroup 0/279` (`quota_policy='default'`): `ws_72a69195` (`72a69195-2d2a-4ac0-99f4-e7508dd1e886`) → `RELEASED` (`cleanup_verified=1`, `recovery:btrfs:0-279:removed`).
  - Worker-only crash (`exec` `6babcb23-d2ac-4845-84a1-9471556ca2f0`, `kill -9` `build-worker` PID `37704`, `host-agent` PID `37673` stayed up `19m46s` with no restart or `409`): after `WORKER_BUILD_LEASE_SECONDS=60`, `fencedAt` `18:54:37.405+00` → `settledAt` `18:54:38.288+00` (`883ms`); `CANCEL_BUILD` `fed0ca30-db2d-4924-b369-a32713df9b2c` `SETTLED` (`RECOVERY`, `cancellationId=lease-expired:0f737cdf-cc94-43d1-b0fa-fbcab3503a4a:g1`, `resourceCleanupVerified=true`, `deliveryCount=1`, `stateVersion=4`, `commandCursor=3`); grant `c26885dc-7114-4c0b-8c0e-14faa44f9e6b` & evidence `0797bbee-94cc-405f-bd9d-d57d9524966e` `SETTLED`; attempt `0f737cdf-cc94-43d1-b0fa-fbcab3503a4a` `SYSTEM_ERROR`/`SETTLED`; job `b168efd4-bbda-4759-9e18-73b8b2fcadff` & artifact `ca199835-b537-4837-b62a-4c2ec6a1bcbe` `FAILED`/`BUILD_CANCELLED_RECOVERY`; `open_non_terminal_grants=0`, `open_commands=0`, Btrfs `0/5`, `inconsistent=0`, `ctr kltn-build` empty.
  - Scope notes: `run 21766668-58ec-4d5b-8221-57425e0b36a2` finished `SUCCEEDED` and cleaned `ws 987539ce-12b3-4bdc-b8f9-7060fd209117` (`btrfs:0/282:removed`) before `CANCEL_BUILD` arrived at `+60s`; legacy `playground_runs` has `0 rows` so `GET /api/submissions/run-status/play-...` and `/playground-history/play-...` returned `404` (`/playground-history?page=1&limit=3` returned `200`).
- **Temporary stack cleanup `#54a` & `binfmt_misc` rollback `#16`/`#39`:**
  - `nb`: stopped `step3-d26` processes, removed `/home/nb/step3-d26`, `/etc/judge-step3-d26`, `/var/lib/judge-step3-d26`, `/run/judge-step3-d26`, `/tmp/host-agent-new`; preserved `/home/nb/judge-system-monorepo-utm`, `/home/nb/spv2-day2-logs`, `/var/lib/judge/journal/state.db` (`102400 B`); Btrfs `0/5`, `inconsistent=0`, `ctr` and `/run/judge` empty.
  - `binfmt_misc`: moved `/etc/binfmt.d/qemu-x86_64.conf` → `/root/etc-binfmt-qemu-x86_64.conf.bak-20270101T190001Z`, reloaded `/usr/lib/binfmt.d/qemu-x86_64.conf` (`enabled`, `/usr/libexec/qemu-binfmt/x86_64-binfmt-P`, `flags: POF`, QEMU `8.2.2`).
  - MacBook: removed `judge-backend-step3-d26ad80`, `judge-backend-step3-d26ad80-prev`, `judge-elasticmq-step3-d26`, `judge-backend-step3-d26ad80-pre-cleanup-20270102-012944`, `/tmp/step3-d26-run`, `/tmp/step3-cleanup-host-agent-linux-arm64`; stopped restart loop on `judge-system-monorepo-backend-1` (`queue.ready.entry.js:13`, awaiting `judge-elasticmq-day1`); preserved `judge_postgres`, `redis-1`, `judge_minio`.
- **Handoff to Checklist 2 (Native Linux AMD64, `0/14`):** `A-01`..`A-14` (`14/14` B1 native, GNU `timeout 9.1`, `pids_limit` clean of QEMU, `tsc` benchmark & `enabled: true` decision for JS/TS, eBPF on native x86_64, `PROBLEM_TRIAL`/`PROBLEM_SUBMIT`/multi-language/HTTP `GET` client paths, Distributed 2-VM E2E).
