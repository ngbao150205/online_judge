# D2-E3 Native AMD64 Acceptance Evidence

Date: 2026-12-31
Repository: `judge-system-monorepo`
Branch: `backend-dev`
HEAD: `a41acaffa0ee3f9306245b1a89f8b3b821120c81`

## Result

**BLOCKED — NATIVE AMD64 HOST REQUIRED.** The current execution host is macOS ARM64. Native AMD64, Linux/containerd, per-language resource, and Btrfs quota acceptance cannot be claimed from this host. Docker `linux/amd64` emulation on ARM64 is not a substitute.

No production source was changed. This report records host qualification, the Linux test contract, and regression commands that were executable on the current macOS host.

## Host qualification

| Check | Observed evidence | D2-E3 result |
| --- | --- | --- |
| `uname -m` / OS | `arm64` / `Darwin` | FAIL for native AMD64 requirement |
| Disk | 460 GiB total, 349 GiB used, 58 GiB available, 86% used | Host has free space, but this is not Linux build-host evidence |
| Docker | Current sandbox query to Docker socket returned permission denied. Earlier same-HEAD D2-E1/E2 evidence records Docker Desktop 29.0.1, server `linux/aarch64`, cgroup v2. | NOT a native Linux AMD64 Docker Engine |
| Linux kernel, distro, containerd, runc, cgroup controllers, filesystem, Btrfs, qgroups, QEMU/binfmt | Not observable as host-native facts from this macOS execution | NOT VERIFIED |

The prior D2-E1/E2 record documents a local image tagged `judge-spv2-node24-ts59:lab-v1`, declared `linux/amd64`, with config/image identifier `sha256:56c5cb5493ca0f42183380937e15099195113aff763f3ab88fb5af03c7968c4e`. The prior Node/TypeScript smoke used `--platform linux/amd64` on an ARM64 Docker Desktop server, so it is emulation evidence only. It must not be promoted to native acceptance. The previously observed Node `v24.24.0` and TypeScript `5.9.3` likewise came from that emulated run.

## Toolchain image and fixtures

The existing D2-E1/E2 record contains a valid/invalid JavaScript and TypeScript fixture smoke result, including a valid TypeScript output digest. That result is retained as **ARM-hosted emulation only**. This D2-E3 run did not verify a registry manifest digest, selected platform manifest digest, or image config digest on a native host; the required image/platform digest chain is therefore **NOT VERIFIED for D2-E3**. Native offline compilation, fail-closed artifact behavior, and no-fallback behavior remain **NOT RUN**.

## Host Agent/containerd integration

Source inspection found the real opt-in test:

- File: `sandbox/worker/internal/hostagent/spv2_node_integration_linux_test.go`
- Test: `TestSPV2NodeContainerdEndToEnd`
- Build constraint: `linux`
- Opt-in: `JUDGE_CONTAINERD_INTEGRATION=true`
- Image input: `JUDGE_CONTAINERD_IMAGE_REF`, which must be digest-pinned and available locally. UTM used `docker.io/library/judge-spv2-node24-ts59@sha256:a0cb6cc94007dc0dec00c69d3208a270bab44aea2071639115ae200023bbc983`.
- Containerd socket/namespace: `/run/containerd/containerd.sock`, `kltn-build`

The test includes valid and invalid JS/TS, artifact metadata and digest checks, wrong profile/digest rejection, source checksum enforcement, symlink artifact rejection, and process/container cleanup evidence. It was **NOT RUN** because this execution host is macOS ARM64 and does not provide the required Linux containerd endpoint.

The test currently constructs `BuildRunnerConfig` with `RequireScratchQuota: false`. Therefore, even a pass on a Linux host would not prove the required Btrfs scratch quota through this test. A separate quota-enabled integration workload and below/above-limit evidence are still required. Existing unit tests of qgroup parsers or generic runtime policy are not proof of real quota enforcement.

## Per-language resource acceptance

Separate native JavaScript and TypeScript runs for wall-clock timeout, CPU quota, cumulative CPU accounting, memory, PID, output, disk, cancellation, kill, and cleanup were **NOT RUN**. Profile registry unit coverage exists, but it does not establish native enforcement. No profile was weakened and no production change was made.

## Regression evidence executed on this host

Commands ran from `sandbox/worker/` on macOS ARM64. They are host regression results, not Linux integration results.

| Command | Result |
| --- | --- |
| `go test ./...` | PASS; all packages passed or had no test files |
| `go test -race ./...` | PASS; all packages passed or had no test files |
| `go vet ./...` | PASS |

The shell emitted existing `.zprofile` warnings for missing Homebrew paths; they did not affect the commands. Go's Linux-only containerd integration tests were not exercised on this host. Existing D2-E1/E2 evidence separately records Backend build/tests, targeted manifest tests, and PostgreSQL ReportBuildResult integration. Those results remain scoped as recorded there and do not satisfy native AMD64 acceptance.

## Acceptance status

| Gate | Status | Evidence / blocker |
| --- | --- | --- |
| Native AMD64 host qualification | **BLOCKED** | Current host is Darwin/arm64; native Linux x86_64 host required |
| Native Node/TS runtime | **NOT RUN** | Prior toolchain smoke was ARM-hosted emulation |
| Native containerd integration | **NOT RUN** | Linux integration test and containerd socket unavailable here |
| Per-language native resource enforcement | **NOT RUN** | Requires native Linux worker execution and observed limits |
| Btrfs qgroup enforcement | **NOT RUN** | No qualified Btrfs Linux host/workload evidence; test path above disables required quota |
| UTM Linux Node/TS acceptance | **PASS** | UTM separately passed 10/10 in [the local ARM64 report](DAY2_LOCAL_ARM64_ACCEPTANCE.md) |
| Distributed SQS → Worker → Host Agent → object store → Backend E2E | **NOT RUN** | Separate later gate |
| Go unit/race/vet on current host | **PASS** | Commands above; host was macOS ARM64 |

## Required next step and commands

Run the native gates on a dedicated Linux `x86_64` host with cgroup v2, the required containerd setup, and a dedicated Btrfs/qgroup scratch filesystem. Capture the host inventory before tests, then run the opt-in test with the pinned local image. The resource suite must include actual limit-exceeding workloads and verified cleanup; the Btrfs suite must demonstrate a below-limit write succeeds, an above-limit write fails, and qgroup usage returns to the expected state after cleanup. Do not use QEMU/binfmt or an ARM64 VM for native AMD64 claims.

No native host was provisioned or contacted by this task. Full Day 2 remains incomplete.
