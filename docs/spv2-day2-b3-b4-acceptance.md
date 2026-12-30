# Submission Pipeline V2 — D2-B3/B4 Acceptance

## 1. Acceptance decision

CONDITIONAL PASS.

UTM ARM64 with AMD64 emulation.

Target platform: linux/amd64.

Native AMD64 acceptance at D2-E remains mandatory.

## 2. Source traceability

- Branch: backend-dev
- Tested baseline: f247162717f296e44c6a028937eeab84114d4291
- Repository baseline: e12d04ad97b71f0a97665f0df2b69a55110b2c64
- D2-B2: 9e45d76
- D2-B3: 4906133
- D2-B4: f247162
- D2-B5: e12d04a

The tested baseline is an ancestor of the current
repository baseline.

This report does not certify D2-B5.

Worker source bundle integrity: 127 files verified
using SHA-256 checksums.

## 3. Environment

- Host: linux/arm64
- Target: linux/amd64
- Kernel: 6.8.0-155-generic
- Go: 1.27.5
- Containerd: 2.2.1
- QEMU: 8.2.2
- GCC: 14.3.0
- Scratch storage: Btrfs

GCC OCI image:

docker.io/library/gcc@sha256:a689e29bc3adf4663ef9a141d23081252764d1319c63f591a027bd6fd676f4c1

## 4. D2-B3 acceptance

- Containerd lifecycle cleanup: PASS
- Started flag tracking: PASS
- Pre-launch timeout: PASS
- Non-root OCI specification: PASS
- Artifact staging regression: PASS
- BuildRunner E2E: PASS

## 5. D2-B4 acceptance

- Memory and swap configuration: PASS
- Image preparation timeout: PASS
- Cancellation handling: PASS
- Uncanceled cleanup context: PASS
- Artifact size boundaries: PASS
- Combined output overflow: PASS
- Cgroup OOM group-kill detection: PASS
- Result classification: PASS

## 6. Regression acceptance

- Full worker regression: PASS
- D2-B3 lifecycle regression: PASS
- D2-B4 resource regression: PASS
- AMD64 containerd smoke test: PASS
- BuildRunner E2E: PASS, 3.00 seconds
- Race Detector: PASS
- Go Vet: PASS

Race Detector covered seven packages with tests.
Containerd integration was disabled for this run.

## 7. Live containerd integration

12 of 14 subtests passed.

Outstanding failures:

- d1_s1_host_cpu_quota
- isolation_user_caps_rofs_noexec_nonet

Both failures involved SIGSEGV under QEMU.
The definitive root cause remains unconfirmed.

Native PID-limit verification is also required.

No acceptance obligation is removed or waived.

## 8. Resource cleanup

Post-BuildRunner audit:

- Containerd containers: 0
- Containerd tasks: 0
- Btrfs qgroups: root 0/5 only
- Btrfs subvolumes: 0
- Quota rescan: not in progress

## 9. Evidence

Ubuntu UTM logs:

- /home/nb/spv2-d2b4-e2e.RWixX3/build-runner-e2e.log
- /home/nb/spv2-d2b4-race.UUTwOg/race.log
- /home/nb/spv2-d2b4-vet.ACUHBt/vet.log

Acceptance markers:

- D2_B4_FULL_WORKER_REGRESSION_PASS
- D2_B3_LIFECYCLE_ACCEPTANCE_PASS
- D2_B4_RESOURCE_ACCEPTANCE_PASS
- D2_B4_CGROUP_ACCEPTANCE_PASS
- D2_B4_CLASSIFICATION_ACCEPTANCE_PASS
- D2_B3_B4_CONTAINERD_AMD64_SMOKE_PASS
- D2_B3_B4_BUILD_RUNNER_E2E_PASS
- D2_B3_B4_RACE_DETECTOR_PASS
- D2_B3_B4_GO_VET_PASS

This report records supplied terminal evidence.

## 10. Remaining acceptance obligations

- D2-B5 source review and acceptance.
- Native AMD64 full runtime integration.
- CPU quota enforcement on native AMD64.
- Isolation/security verification on native AMD64.
- Native PID-limit verification.
- Distributed pipeline acceptance.

## 11. Conclusion

D2-B3/B4 are conditionally accepted at their
tested source baseline.

D2-B5 and subsequent changes require separate
verification.

Day 2 is not yet unconditionally accepted.
