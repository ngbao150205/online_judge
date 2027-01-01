# Day 2 Resource Acceptance Matrix

**Environment:** Ubuntu UTM ARM64 (`nb`, kernel `6.8.0-155-generic`) with QEMU 8.2.3 user-mode emulation for `linux/amd64` toolchain images. Emulation results do **not** substitute for native Linux AMD64 acceptance on AWS. See [local ARM64 runtime evidence](DAY2_LOCAL_ARM64_ACCEPTANCE.md) and sanitized logs in [docs/evidence/day2-utm-runtime-20270101.txt](evidence/day2-utm-runtime-20270101.txt).

## Shared mechanism evidence (non-language-specific)

- **Btrfs provider 32/64 MiB (`043518`):** PASS — `EDQUOT`, qgroup accounting (`33,538,048 / 33,554,432` and `67,059,712 / 67,108,864` bytes), subvolume cleanup, qgroup cleanup, ownership metadata cleanup.
- **CPU quota acceptance (`044917`, `045013`):** PASS — `cpu.max="25000 100000"` throttled (`nr_throttled=30/31`, `throttled_usec=2203399/2294964`). Unresolved emulation diagnostic (`044838`): GNU `timeout` 9.1 signal expiry reproduced target signal 11 under QEMU; natural completion passed.
- **Containerd B1 (`045159`):** 14 PASS, 0 FAIL, 0 SKIP (`15.378 s`), including `d1_s1_host_cpu_quota`, seccomp/AppArmor, cross-workspace isolation, CPU time limit, wall timeout, cancellation, output cap 1 MiB, PID limit (with QEMU thread warning), OOM classification, symlink rejection, and Btrfs 64 MiB `EDQUOT`.
- **Node/TS containerd E2E (`045309`):** 10 PASS, 0 FAIL, 0 SKIP (`77.822 s`, `RequireScratchQuota: false`).

## Per-language matrix

| Build language | CPU quota | Cumulative CPU | Wall time | Memory | PIDs | Output | Scratch disk (bind + release) | Scratch disk (`EDQUOT`) | Cancellation | Cleanup |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| C | Pending | Pending | Pending | Pending | Pending | Pending | UTM `051158` PASS (`qgroup=0/302`, 32 MiB, `usage=32768`, `cpuMs=475`, `0.70s`)¹ | Pending | Pending | `051158` + historical BuildRunner |
| C++ | Shared B1 | Shared B1 | Shared B1 | B1 GCC-built OOM fixture | Shared B1 | Shared B1 | UTM `051158` PASS (`qgroup=0/300`, 32 MiB, `usage=32768`, `cpuMs=630`, `0.97s`)¹ | Shared B1 (64 MiB) | Shared B1 | B1 + `051158` |
| Python | Pending | Pending | Pending | Pending | Pending | Pending | UTM `051158` PASS (`qgroup=0/301`, 32 MiB, `usage=16384`, `cpuMs=863`, `1.13s`)¹ | Pending | Pending | `051158` + historical BuildRunner |
| JavaScript | Pending | Pending | Pending | Pending | Pending | Pending | UTM `051158` PASS (`qgroup=0/303`, 32 MiB, `usage=16384`, `cpuMs=359`, `0.54s`)¹ | Pending | Pending | `051158` + Node suite `045309` |
| TypeScript | Pending | Pending | Pending | Pending | Pending | Pending | UTM `051158` PASS (`qgroup=0/304`, 32 MiB, `usage=16384`, `cpuMs=24322`, `24.56s`)¹ | Pending | Pending | `051158` + Node suite `045309` |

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

1. Re-run `TestSPV2QuotaBackedBuilds` with `fcf82631` to confirm exact `BUILD_SCRATCH_QUOTA_UNENFORCED` rejection across all 5 languages.
2. Add and run per-language fixtures under reduced test-only CPU quota, cumulative CPU, wall time, memory, PIDs, output cap, cancellation, and isolated Btrfs `EDQUOT` exhaustion.
3. Repeat full resource matrix and benchmark TypeScript (`tsc --noEmitOnError`, `memory.peak`) natively on AWS `linux/amd64` without increasing production timeouts to mask QEMU overhead.

## Phụ lục kiểm chứng bản chặt fcf82631 (061012)

- Log bền vững: `docs/evidence/day2-utm-runtime-20270101.txt` (chứa `/tmp/spv2-quota-matrix-strict-20270101-061012.log`, SHA-256 `fcf4e4ff7c219291e83bc66b214e36d4efdb580468bbcefbf77f62efcabffe15`).
- Test source SHA-256: `fcf826313cd4e433bfd7fbbe44fa8591a078f4b70eff0ca3528431b6004575cf` (`sandbox/worker/internal/hostagent/spv2_scratch_integration_linux_test.go`).
- Kết quả trên VM `nb` (QEMU 8.2.3, Btrfs qgroup `33554432` bytes / 32 MiB): `PASS` 5/5 trong `25.83s` (`cpp` 0.95s `qgroup=0/305` `usage=32768` `cpuMs=585`, `python` 1.04s `qgroup=0/306` `usage=16384` `cpuMs=823`, `c` 0.72s `qgroup=0/307` `usage=32768` `cpuMs=469`, `javascript` 0.60s `qgroup=0/308` `usage=16384` `cpuMs=404`, `typescript` 22.52s `qgroup=0/309` `usage=16384` `cpuMs=22295`).
- Hậu kiểm cleanup: `kltn-build` trống container/task, không còn subvolume, chỉ còn `qgroup 0/5` (`16.00KiB`), `qgroups/inconsistent=0`.
- Ghi nhận tồn lưu nhỏ: 5 file `.lock` 0 byte (flock) được giữ lại trong `/var/tmp/spv2-quota-matrix.MXc0Pa` (`METADATA_PRESERVED`); chưa có bài test chạm `EDQUOT` riêng từng ngôn ngữ (mới có test `EDQUOT` chung của provider ở `043518`).
