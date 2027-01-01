# Day 2 Resource Acceptance Matrix

**Environment:** Ubuntu UTM ARM64 (`nb`, kernel `6.8.0-155-generic`) with QEMU 8.2.3 user-mode emulation for `linux/amd64` toolchain images. Emulation results do **not** substitute for native Linux AMD64 acceptance on AWS. See [local ARM64 runtime evidence](DAY2_LOCAL_ARM64_ACCEPTANCE.md) and sanitized logs in [docs/evidence/day2-utm-runtime-20270101.txt](evidence/day2-utm-runtime-20270101.txt).

## Shared mechanism evidence (non-language-specific)

- **Btrfs provider 32/64 MiB (`043518`):** PASS — `EDQUOT`, qgroup accounting (`33,538,048 / 33,554,432` and `67,059,712 / 67,108,864` bytes), subvolume cleanup, qgroup cleanup, ownership metadata cleanup.
- **CPU quota acceptance (`044917`, `045013`):** PASS — `cpu.max="25000 100000"` throttled (`nr_throttled=30/31`, `throttled_usec=2203399/2294964`). Unresolved emulation diagnostic (`044838`): GNU `timeout` 9.1 signal expiry reproduced target signal 11 under QEMU; natural completion passed.
- **Containerd B1 (`045159`, regression `104902` at `0c65bbb`):** 14 PASS, 0 FAIL, 0 SKIP (`15.378 s` at `045159`; `15.99 s` post-eBPF/dep-bump at `104902`, `qgroup=0/367`), including `d1_s1_host_cpu_quota`, seccomp/AppArmor, cross-workspace isolation, CPU time limit, wall timeout, cancellation, output cap 1 MiB, PID limit (with QEMU thread warning), OOM classification, symlink rejection, and Btrfs 64 MiB `EDQUOT` (`TestSPV2CContainerdEndToEnd` also passed `2/2`, `1.50 s`, in `104902`).
- **Node/TS containerd E2E (`045309`):** 10 PASS, 0 FAIL, 0 SKIP (`77.822 s`, `RequireScratchQuota: false`).

## Per-language matrix

| Build language | CPU quota | Cumulative CPU | Wall time | Memory (`memory.peak`) | PIDs | Output | Scratch disk (bind + release) | Scratch disk (`EDQUOT`) | Cancellation | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C | `070223` PASS (`cpu.max=10000 100000`, `cpuMs=45`) | `115134` PASS (`BUILD_CPU_TIME_LIMIT_EXCEEDED`, 100 ms, `cpuMs=112`, `durMs=159`, `peakMiB=39.24`) | `070223` PASS (`BUILD_WALL_TIMEOUT`, 300 ms, `325 ms`) | `070223` baseline `61.08 MiB` (`64049152 B`), throttled `8.93 MiB`, EDQUOT `127.63 MiB`; `115134` OOM `16 MiB` PASS (`BUILD_OOM_KILLED`, `exit=1`, `peakMiB=16.00`) | `164614` PASS* (`pids.max=1`, `exit=133`, `qemu_thread_create`⁵) | `164614` PASS (`4096 B` cap, `stderr=4096`, `BUILD_OUTPUT_LIMIT_EXCEEDED`, `exit=137`) | `061012` strict `fcf82631` PASS (`qgroup=0/307`, 32 MiB, `usage=32768`, `cpuMs=469`, `0.72s`) | `104402` eBPF PASS (`BUILD_SCRATCH_QUOTA_EXCEEDED`, `sysEDQUOT=1`, `sysENOSPC=0`, `btrfsData=1`, `btrfsMeta=2`, `exit=1`, `0.79s`); hist. `070811`² | `115134` PASS (`CANCELLED`, `started=true`, `cpuMs=93`, `durMs=808`) | `061012` + `070223` + `070811` + `104402` + `115134` + `164614` (`0` left) |
| C++ | Shared B1 | Shared B1 | Shared B1 | `070223` baseline `49.47 MiB` (`51871744 B`), EDQUOT `170.92 MiB`; B1 GCC OOM fixture | Shared B1 | Shared B1 | `061012` strict `fcf82631` PASS (`qgroup=0/305`, 32 MiB, `usage=32768`, `cpuMs=585`, `0.95s`) | Shared B1 (64 MiB) + `104402` eBPF PASS (`BUILD_SCRATCH_QUOTA_EXCEEDED`, `sysEDQUOT=1`, `sysENOSPC=0`, `btrfsData=1`, `btrfsMeta=2`, `exit=1`, `0.95s`) + `105153` `/tmp` `ENOSPC` negative PASS (`sysENOSPC=1`, `rejected=true`, `infra=""`, `0.84s`); hist. `070811`² | Shared B1 | B1 + `061012` + `070223` + `070811` + `104402` + `105153` |
| Python | `070223` PASS (`cpu.max=10000 100000`, `cpuMs=43`) | `115134` PASS (`BUILD_CPU_TIME_LIMIT_EXCEEDED`, 200 ms, `cpuMs=208`, `durMs=227`, `peakMiB=32.53`) | `070223` PASS (`BUILD_WALL_TIMEOUT`, 300 ms, `317 ms`) | `070223` baseline `36.07 MiB` (`37822464 B`), throttled `6.04 MiB`, EDQUOT `35.63 MiB`; `115134` OOM `16 MiB` PASS (`BUILD_OOM_KILLED`, `exit=137`, `peakMiB=16.00`) | `164614` PASS* (`pids.max=1`, `exit=133`, `qemu_thread_create`⁵) | `164614` PASS (`4096 B` cap, `stderr=4096`, `BUILD_OUTPUT_LIMIT_EXCEEDED`, `exit=137`) | `061012` strict `fcf82631` PASS (`qgroup=0/306`, 32 MiB, `usage=16384`, `cpuMs=823`, `1.04s`) | `104402` eBPF PASS (`BUILD_SCRATCH_QUOTA_EXCEEDED`, `sysEDQUOT=1`, `sysENOSPC=0`, `btrfsData=0`, `btrfsMeta=5`, `pre=post=33538048`, `exit=1`, `1.40s`); hist. `070811`² | `115134` PASS (`CANCELLED`, `started=true`, `cpuMs=84`, `durMs=774`) | `061012` + `070223` + `070811` + `104402` + `115134` + `164614` (`0` left) |
| JavaScript | `070223` PASS (`cpu.max=10000 100000`, `cpuMs=44`) | `115134` PASS (`BUILD_CPU_TIME_LIMIT_EXCEEDED`, 100 ms, `cpuMs=103`, `durMs=148`, `peakMiB=67.09`) | `070223` PASS (`BUILD_WALL_TIMEOUT`, 300 ms, `315 ms`) | `070223` baseline `56.98 MiB` (`59748352 B`), throttled `18.79 MiB`, near-full `48.71 MiB`; `115134` OOM `24 MiB` PASS (`BUILD_OOM_KILLED`, `exit=137`, `peakMiB=24.00`) | `164614` PASS* (`pids.max=2`, `uv_thread_create`, `exit=137` 45s QEMU hang⁵) | `164614` PASS (`4096 B` cap, `stderr=4096`, `BUILD_OUTPUT_LIMIT_EXCEEDED`, `exit=137`) | `061012` strict `fcf82631` PASS (`qgroup=0/308`, 32 MiB, `usage=16384`, `cpuMs=404`, `0.60s`) | `104402` eBPF PASS (staging `disk quota exceeded` `usage=33312768`; read-only near-full `btrfsMeta=1`, `sysEDQUOT=0`, no false positive, `pre=post=33505280`, `1.25s`); hist. `070811`³ | `115134` PASS (`CANCELLED`, `started=true`, `cpuMs=83`, `durMs=780`) | `061012` + `070223` + `070811` + `045309` + `104402` + `115134` + `164614` (`0` left) |
| TypeScript | `115134` PASS (throttled `BUILD_WALL_TIMEOUT`, `cpuMs=305`, `durMs=2975`, `peakMiB=66.43`) | `070223` PASS (`BUILD_CPU_TIME_LIMIT_EXCEEDED`, 2000 ms, `cpuMs=2016`, `1976 ms`) | `070223` PASS (`BUILD_WALL_TIMEOUT`, 2000 ms, `cpuMs=2003`, `1969 ms`) | `070223` minimal **`535.76 MiB`** (`561782784 B`), realistic imports **`506.11 MiB`** (`530690048 B`), EDQUOT `523.62 MiB`, wall/cpu/cancel `121.99–142.48 MiB`⁴; `115134` OOM `256 MiB` PASS (`BUILD_OOM_KILLED`, `exit=137`, `peakMiB=256.00`) | `164614` PASS* (`pids.max=2`, `uv_thread_create`, `exit=137` 45s QEMU hang⁵) | `164614` PASS (`4096 B` cap, `stdout=4096`, `BUILD_OUTPUT_LIMIT_EXCEEDED`, `exit=137`, `peakMiB=529.00`) | `061012` strict `fcf82631` PASS (`qgroup=0/309`, 32 MiB, `usage=16384`, `cpuMs=22295`, `22.52s`) | `104402` eBPF PASS (`BUILD_SCRATCH_QUOTA_EXCEEDED`, `sysEDQUOT=2`, `sysENOSPC=0`, `btrfsData=0`, `btrfsMeta=5`, `TS5033` `-122`, `pre=post=33538048`, `exit=2`, `22.77s`); hist. `071213`² | `070223` PASS (`CANCELLED`, `cpuMs=1472`, `durMs=1470`, `removed=true`) | `061012` + `070223` + `071213` + `045309` + `104402` + `115134` + `164614` (`0` left) |

¹ **Caveat on `051158`:** `TestSPV2QuotaBackedBuilds` passed 5/5 in `27.923 s` (`/tmp/spv2-quota-matrix-20270101-051158.log`, SHA-256 `502c51e014dac335a9f6c74658669d6b20aba37cc64d8cae4b6976699b83999c`) using `RequireScratchQuota: true` against real 32 MiB Btrfs workspaces. That run executed before syncing the stricter assertion revision of `sandbox/worker/internal/hostagent/spv2_scratch_integration_linux_test.go` (SHA-256 `fcf826313cd4e433bfd7fbbe44fa8591a078f4b70eff0ca3528431b6004575cf`) which locks the exact `BUILD_SCRATCH_QUOTA_UNENFORCED` rejection code. The fixture invokes `BuildRunner` directly with immutable test input, so Host Agent UDS launch-grant behavior and Backend delivery are outside this test.

## Tests still using `RequireScratchQuota: false`

- `sandbox/worker/internal/hostagent/build_runner_integration_linux_test.go:90`
- `sandbox/worker/internal/hostagent/d2b5_python_integration_linux_test.go:145`
- `sandbox/worker/internal/hostagent/spv2_c_integration_linux_test.go:146`
- `sandbox/worker/internal/hostagent/spv2_node_integration_linux_test.go:83`

Do not flip `RequireScratchQuota` to `true` in these suites without wiring a real quota-enforced workspace provider.

## Privileged Ubuntu command — strict `fcf82631` quota matrix rerun

```bash
cd /home/nb/judge-system-monorepo-utm/sandbox/worker
set -o pipefail
sudo ctr -n kltn-build images ls
metadata="$(sudo mktemp -d /var/tmp/spv2-quota-matrix.XXXXXX)"
sudo env \
  JUDGE_SPV2_QUOTA_INTEGRATION=true \
  KLTN_BTRFS_ROOT=/mnt/btrfs-lab/workspaces \
  KLTN_BTRFS_META="$metadata" \
  JUDGE_SPV2_GCC_IMAGE='docker.io/library/gcc@sha256:a689e29bc3adf4663ef9a141d23081252764d1319c63f591a027bd6fd676f4c1' \
  JUDGE_SPV2_PYTHON_IMAGE='docker.io/library/python@sha256:c0f2c86bffc717a7b42cb53ff6022ff5f51f25f355ef496fca4b06b316e78fcd' \
  JUDGE_SPV2_NODE_IMAGE='docker.io/library/judge-spv2-node24-ts59@sha256:a0cb6cc94007dc0dec00c69d3208a270bab44aea2071639115ae200023bbc983' \
  "$(command -v go)" test -v ./internal/hostagent \
  -run '^TestSPV2QuotaBackedBuilds$' -count=1 2>&1 |
  tee "/tmp/spv2-quota-matrix-strict-$(date +%Y%m%d-%H%M%S).log"
```

## Remaining gates for resource acceptance

1. ~~Re-run `TestSPV2QuotaBackedBuilds` with `fcf82631`~~ — **DONE (`061012`, 5/5 PASS).**
2. ~~Per-language `EDQUOT` 32 MiB, cgroup v2 `memory.peak`, reduced CPU quota / wall timeout / cumulative CPU / cancel / OOM / PIDs / output cap~~ — **DONE on ARM64/UTM (`070223`, `070811`, `071213`, `115134`, `164614`).** Re-run native `linux/amd64` PIDs checks (avoiding QEMU `qemu_thread_create` and 45s `SIGABRT` hang⁵); shared B1 (`045159`, `104902`) retains the 1 MiB combined-stream cap check while `164614` exercised `4096 B` per language.
3. Repeat full resource matrix and benchmark TypeScript (`tsc --noEmitOnError`, `memory.peak`) natively on AWS `linux/amd64` without increasing production timeouts to mask QEMU overhead.
4. ~~**D2-E debt — `EDQUOT` classification consistency²**~~ — **Resolved on local/ARM64 by D2-E.3 (`0c65bbb`).** Pure-Go `cilium/ebpf v0.22.0` classifies verified compiler-side Btrfs `EDQUOT` as `BUILD_SCRATCH_QUOTA_EXCEEDED` across `cpp`/`c`/`python`/`typescript` while keeping near-full read-only JS, spoofed stderr, and `/tmp` tmpfs `ENOSPC` (`-28`) free of false positives. Re-verify the observer on the native `linux/amd64` kernel before enabling JS/TS.

## Phụ lục Part 5 — Per-language `memory.peak`, `EDQUOT` 5/5 & timeout/cancel (`070223`, `070811`, `071213`)

- **Telemetry bổ sung:** `ContainerdTaskResult.MemoryPeakBytes` và `ContainerEvidence.MemoryPeakBytes` đọc từ cgroup v2 `<cgroupDir>/memory.peak` trước khi `task.Delete` xóa leaf cgroup (`sandbox/worker/internal/build/containerd_linux.go`, `containerd_runtime.go`, `executor.go`). Unit test: `TestReadCgroupV2MemoryPeakBytes` (`d2b4_cgroup_linux_test.go`).
- **Logs & SHA-256** (đã trích xuất vào `docs/evidence/day2-utm-runtime-20270101.txt`):
  - `/tmp/spv2-res-matrix-20270101-070223.log` (`e0db230fd453db2b6f96c5cceb2e27be6ccc30b16d7b1481646b9386cc30c851`) — `memory_peak_baseline` 6/6 PASS, `timeout_cancel_limits` 6/6 PASS, `javascript_staging_and_readonly` PASS.
  - `/tmp/spv2-res-edquot-20270101-070811.log` (`88e4a83efb749c93bca5ba63ac7b43f807b2161d027ee883d016dfa080085fe1`) — `edquot_32mib` 4/5 PASS (`cpp`, `c`, `python`, `javascript_staging_and_readonly`); `/dev/loop0` còn trống `1.8G / 2.0G` (`1%` used) xác nhận lỗi đến từ qgroup 32 MiB chứ không phải đầy filesystem.
  - `/tmp/spv2-res-ts-edquot-20270101-071213.log` (`27c284a5a91ae714b9e42609295b1cf16cc0e756bd49b7dc2d1de7683342e1c1`) — `edquot_32mib/typescript` PASS (`22.15s`, siết assert `exit=2`, `CONTAINERD_PROCESS_EXIT_NONZERO`, `TS5033`, `error -122`).
- **Ghi chú nguồn & giới hạn:** `input.go:18` khóa `maxSourceBytes = 64 * 1024`; fixture Python (`27088 B`) và TypeScript (`28707 B`) nằm dưới ngưỡng này. Hậu kiểm cả 3 lượt: `CONTAINERS_LEFT=0`, `TASKS_LEFT=0`, chỉ còn `qgroup 0/5` (`16.00KiB`), `BTRFS_INCONSISTENT=0`.
- **³ JavaScript:** `node --check main.js` chỉ kiểm cú pháp (read-only), không phát sinh file output nên kiểm chứng cả staging write trúng `disk quota exceeded` lẫn read-only pass khi workspace còn ~48 KiB trống.
- **⁴ TypeScript memory floor:** dưới QEMU 8.2.3, `tsc` đạt `506.11–535.76 MiB` `memory.peak` ở `070223` (và `511.39–520.95 MiB` baseline, `515.05 MiB` ở `edquot_32mib/typescript` trong `104402`, `529.00 MiB` ở `typescript_output_limit` trong `164614`) — **giữ `MemoryLimitMiB: 1024`** và giữ JS/TS `enabled: false` tới khi đo lại trên native `linux/amd64` (`#52`).
- **Sai khác môi trường `binfmt_misc` ghi nhận ngày 2027-01-01:** `/proc/sys/fs/binfmt_misc/qemu-x86_64` trên VM `nb` hiện trỏ trực tiếp tới `/usr/local/libexec/qemu-x86_64-static-8.2.3` (`enabled`, `flags: POF`), không phải handler gốc Debian `/usr/libexec/qemu-binfmt/x86_64-binfmt-P`. Chưa thay đổi/rollback trong Phần 5.

## Phụ lục kiểm chứng bản chặt fcf82631 (061012)

- Log bền vững: `docs/evidence/day2-utm-runtime-20270101.txt` (chứa `/tmp/spv2-quota-matrix-strict-20270101-061012.log`, SHA-256 `fcf4e4ff7c219291e83bc66b214e36d4efdb580468bbcefbf77f62efcabffe15`).
- Test source SHA-256: `fcf826313cd4e433bfd7fbbe44fa8591a078f4b70eff0ca3528431b6004575cf` (`sandbox/worker/internal/hostagent/spv2_scratch_integration_linux_test.go`).
- Kết quả trên VM `nb` (QEMU 8.2.3, Btrfs qgroup `33554432` bytes / 32 MiB): `PASS` 5/5 trong `25.83s` (`cpp` 0.95s `qgroup=0/305` `usage=32768` `cpuMs=585`, `python` 1.04s `qgroup=0/306` `usage=16384` `cpuMs=823`, `c` 0.72s `qgroup=0/307` `usage=32768` `cpuMs=469`, `javascript` 0.60s `qgroup=0/308` `usage=16384` `cpuMs=404`, `typescript` 22.52s `qgroup=0/309` `usage=16384` `cpuMs=22295`).
- Hậu kiểm cleanup: `kltn-build` trống container/task, không còn subvolume, chỉ còn `qgroup 0/5` (`16.00KiB`), `qgroups/inconsistent=0`.
- Hậu kiểm bổ sung (2027-01-01): thư mục tạm `/var/tmp/spv2-quota-matrix.MXc0Pa` đã không còn (`NO_OLD_LOCK_DIR`).

## D2-E interpretation

Direct ARM64/UTM runs cover C, Python, JS and TS for CPU quota / cumulative CPU, wall-time, cancellation, OOM kill (`115134`), output cap at `4096 B`, and PIDs limit (`164614`). Shared B1 (`045159`, `104902`) remains the C++ baseline and the `1 MiB` combined-stream output-cap fixture. All five have measured memory peak and verified scratch-backed cleanup. A memory peak is telemetry. Native `linux/amd64` PIDs checks remain mandatory because QEMU user-mode intercepted C/Python at `qemu_thread_create` and hung 45 s after Node `SIGABRT`⁵. Earlier `070811`/`071213` fixtures could not authenticate compiler errno from final usage samples or stderr alone; D2-E.3 (`0c65bbb`) closes that gap on ARM64 via the fail-closed eBPF observer (`104402`, `105153`). Worker source staging retains its separate kernel-errno test (`TestStageSourceWithRealScratchQuota`, qgroup `0/341`, `33,538,048/33,554,432` bytes, `BUILD_SCRATCH_QUOTA_EXCEEDED`). Native `linux/amd64` verification remains open. [D2-E scope and blockers](DAY2_E_RESOURCE_CLASSIFICATION.md)

## Phụ lục Part 7 — D2-E.3 eBPF compiler EDQUOT & containerd regression (`0c65bbb`)

- **Durable logs (`/home/nb/spv2-day2-logs/`):**
  - `spv2-d2e3-live-20270101-104402.log` (`6282 B`) — `TestSPV2PerLanguageResourceMatrix` `12/12 PASS` (`78.18s`, `memory_peak_baseline` `50.20s`, `edquot_32mib` `27.56s`).
  - `spv2-d2e3-tmpfs-20270101-105153.log` (`1028 B`) — `tmpfs_enospc_negative` `PASS` (`0.84s`, suite `1.26s`).
  - `spv2-d2e3-regress-20270101-104902.log` (`11571 B`) — `TestContainerdIntegrationB1` `14/14 PASS` (`15.99s`) & `TestSPV2CContainerdEndToEnd` `2/2 PASS` (`1.50s`).
- **Baseline `memory_peak_baseline` (`104402`):** `cpp` `60.64 MiB` (`63590400 B`, `cpuMs=852`, `qgroup=0/354`), `c` `36.89 MiB` (`38678528 B`, `cpuMs=642`, `qgroup=0/355`), `python` `36.45 MiB` (`38219776 B`, `cpuMs=1128`, `qgroup=0/356`), `javascript` `48.58 MiB` (`50941952 B`, `cpuMs=472`, `qgroup=0/357`), `typescript_minimal` `520.95 MiB` (`546254848 B`, `cpuMs=22384`, `qgroup=0/358`), `typescript_realistic_imports` `511.39 MiB` (`536231936 B`, `cpuMs=22606`, `qgroup=0/359`).

| Subtest (`104402` / `105153`) | `ok` | `sysEDQUOT` | `sysENOSPC` | `btrfsData` | `btrfsMeta` | `exit` / Result | Notes |
| --- | :---: | ---: | ---: | ---: | ---: | --- | --- |
| `edquot_32mib/cpp` | `true` | 1 | 0 | 1 | 2 | `1` / `BUILD_SCRATCH_QUOTA_EXCEEDED` | `ld` `"No space left on device"` (`quotaMsg=false`, `peakMiB=173.92`, `cpuMs=676`) |
| `edquot_32mib/c` | `true` | 1 | 0 | 1 | 2 | `1` / `BUILD_SCRATCH_QUOTA_EXCEEDED` | `ld` `"No space left on device"` (`quotaMsg=false`, `peakMiB=128.79`, `cpuMs=556`) |
| `edquot_32mib/python` | `true` | 1 | 0 | 0 | 5 | `1` / `BUILD_SCRATCH_QUOTA_EXCEEDED` | `[Errno 122] Disk quota exceeded: '__pycache__'` (`peakMiB=35.62`, `cpuMs=828`) |
| `edquot_32mib/typescript` | `true` | 2 | 0 | 0 | 5 | `2` / `BUILD_SCRATCH_QUOTA_EXCEEDED` | `TS5033: Unknown system error -122, mkdir '/workspace/out'` (`peakMiB=515.05`, `cpuMs=22173`) |
| `javascript` read-only near-full | `true` | 0 | 0 | 0 | 1 | `0` / Valid artifact | `pre=post=33505280`, `peakMiB=48.91`, `cpuMs=349`; confirms `btrfsMeta > 0` alone does not trip |
| `spoofed_stderr_live` | `true` | 0 | 0 | 0 | 0 | `CompilerRejected` | `#error -122: Disk quota exceeded` ignored |
| `tmpfs_enospc_negative` | `true` | 0 | 1 | 0 | 0 | `1` / `rejected=true`, `infra=""` | `as` filled `/tmp` (`size=64m`) `/tmp/cc87HI0p.o` (`peakMiB=75.82`, `cpuMs=486`, `usageBytes=16384`) |

- **Post-check (all 3 runs):** Only qgroup `0/5` (`16384`/`16384`, `none`), `inconsistent=0`, zero leftover `kltn-build` tasks or containers.

## Phụ lục Part 8 — D2-E.4 per-language CPU, cancel, OOM, output cap & PIDs (`115134`, `164614`)

- **Durable logs (`/home/nb/spv2-day2-logs/`):**
  - `spv2-d2e4-live-20270101-115134.log` (`SHA-256: 1f2eb9987e758a3c9ac46ffaa74f502a274b98612059ce878016e772cac7ea6f`) — `per_language_cpu_cancel_oom` `11/11 PASS` (`16.35s`, suite `16.55s` / `16.702s`, commit `d26ad80`).
  - `spv2-d2e4-pids-out-20270101-164614.log` (`SHA-256: 6153628ffae8e380baffa7f725c39894e2c358395801eecad71d3503b354ceb4`) — `per_language_output_and_pids` `8/8 PASS` (`115.08s`, suite `115.17s` / `115.171s`).

| Subtest (`115134` / `164614`) | Duration | Key result |
| --- | ---: | --- |
| `c_cpu_limit` (`100 ms`) | `0.71s` | `BUILD_CPU_TIME_LIMIT_EXCEEDED`, `cpuMs=112`, `durMs=159`, `peakMiB=39.24`, `removed=true` |
| `python_cpu_limit` (`200 ms`) | `0.78s` | `BUILD_CPU_TIME_LIMIT_EXCEEDED`, `cpuMs=208`, `durMs=227`, `peakMiB=32.53`, `removed=true` |
| `javascript_cpu_limit` (`100 ms`) | `0.57s` | `BUILD_CPU_TIME_LIMIT_EXCEEDED`, `cpuMs=103`, `durMs=148`, `peakMiB=67.09`, `removed=true` |
| `c_cancel` | `1.01s` | `CANCELLED`, `started=true`, `cpuMs=93`, `durMs=808`, `peakMiB=15.14`, `removed=true` |
| `python_cancel` | `0.95s` | `CANCELLED`, `started=true`, `cpuMs=84`, `durMs=774`, `peakMiB=13.62`, `removed=true` |
| `javascript_cancel` | `0.96s` | `CANCELLED`, `started=true`, `cpuMs=83`, `durMs=780`, `peakMiB=27.87`, `removed=true` |
| `typescript_cpu_quota_throttled` | `3.54s` | `BUILD_WALL_TIMEOUT`, `cpuMs=305`, `durMs=2975`, `peakMiB=66.43`, `removed=true` |
| `c_oom_kill` (`16 MiB`) | `0.54s` | `BUILD_OOM_KILLED`, `exit=1` (`gcc` caught `cc1` killed), `rejected=false`, `peakMiB=16.00`, `cpuMs=116`, `removed=true` |
| `python_oom_kill` (`16 MiB`) | `0.87s` | `BUILD_OOM_KILLED`, `exit=137`, `rejected=false`, `peakMiB=16.00`, `cpuMs=156`, `removed=true` |
| `javascript_oom_kill` (`24 MiB`) | `0.49s` | `BUILD_OOM_KILLED`, `exit=137`, `rejected=false`, `peakMiB=24.00`, `cpuMs=70`, `removed=true` |
| `typescript_oom_kill` (`256 MiB`) | `5.68s` | `BUILD_OOM_KILLED`, `exit=137`, `rejected=false`, `peakMiB=256.00`, `cpuMs=5277`, `removed=true` |
| `c_output_limit` (`4096 B`) | `0.65s` | `BUILD_OUTPUT_LIMIT_EXCEEDED`, `stderr=4096(true)`, `exit=137`, `peakMiB=22.45`, `removed=true` |
| `python_output_limit` (`4096 B`) | `0.94s` | `BUILD_OUTPUT_LIMIT_EXCEEDED`, `stderr=4096(true)`, `exit=137`, `peakMiB=37.38`, `removed=true` |
| `javascript_output_limit` (`4096 B`) | `0.55s` | `BUILD_OUTPUT_LIMIT_EXCEEDED`, `stderr=4096(true)`, `exit=137`, `peakMiB=70.65`, `removed=true` |
| `typescript_output_limit` (`4096 B`) | `21.60s` | `BUILD_OUTPUT_LIMIT_EXCEEDED`, `stdout=4096(true)`, `exit=137`, `peakMiB=529.00`, `removed=true` |
| `c_pids_limit` (`pids.max=1`) | `0.34s` | `exit=133`, `CONTAINERD_PROCESS_EXIT_NONZERO`, `qemu: qemu_thread_create: Resource temporarily unavailable`, `removed=true` |
| `python_pids_limit` (`pids.max=1`) | `0.36s` | `exit=133`, `CONTAINERD_PROCESS_EXIT_NONZERO`, `qemu: qemu_thread_create: Resource temporarily unavailable`, `removed=true` |
| `javascript_pids_limit` (`pids.max=2`) | `45.27s` | `exit=137`, `infra=""`, `timeout=""`, `durMs=44975`, `cpuMs=104`, `uv_thread_create` assert + `SIGABRT` QEMU hang, `removed=true` |
| `typescript_pids_limit` (`pids.max=2`) | `45.29s` | `exit=137`, `infra=""`, `timeout=""`, `durMs=44969`, `cpuMs=131`, `uv_thread_create` assert + `SIGABRT` QEMU hang, `removed=true` |

- **⁵ Caveat PIDs/QEMU (`164614`):** `c_pids_limit` and `python_pids_limit` (`pids.max=1`) were blocked inside QEMU (`qemu_thread_create`) rather than compiler `fork`/`clone`. `javascript_pids_limit` and `typescript_pids_limit` (`pids.max=2`) reached Node's `uv_thread_create` assertion and printed `qemu: uncaught target signal 6 (Aborted) - core dumped`, then hung until the 45 s context timeout killed them (`exit=137`). Because `RLIMIT_CORE=0:0` is already enforced (`sandbox/worker/internal/build/containerd_linux.go:311`), the 45 s hang is QEMU user-mode `SIGABRT` handling rather than core-dump I/O. Re-verify all four on native `linux/amd64` to confirm real compiler `EAGAIN` errors and prompt `SIGABRT` (`134`) exit.
- **Post-check (`164614`):** Only qgroup `0/5` (`16.00KiB`), `INCONSISTENT=0`, `CONTAINERS_LEFT=0`, `TASKS_LEFT=0`.
