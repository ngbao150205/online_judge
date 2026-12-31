# Submission Pipeline V2 — Day 2 C/GCC 14 Acceptance

Date: 2026-12-31

## 1. Scope

This checkpoint introduces C17 support into the trusted
Submission Pipeline V2 build path.

Implementation baseline:

6c12499ad22f1996d716988e5b1ed0c220c39b72

Official deployment target: linux/amd64.

Status: implementation and UTM runtime accepted.
Native AMD64 and distributed acceptance remain pending.

## 2. Trusted C toolchain contract

| Field | Value |
|---|---|
| Language | c |
| Standard | C17 |
| Profile | linux-amd64-c-gcc14 |
| Capability | c.gcc14 |
| ABI | gcc-14-linux-amd64 |
| Target platform | linux/amd64 |
| Artifact kind | EXECUTABLE |
| Maximum build attempts | 1 |

Compiler command:

    gcc -std=c17 -O2 main.c -o solution

The runtime uses an approved digest-pinned GCC image.

Image:

    docker.io/library/gcc@sha256:a689e29bc3adf4663ef9a141d23081252764d1319c63f591a027bd6fd676f4c1

Observed GCC version from the preceding runtime smoke
acceptance: GCC 14.3.0.

## 3. Backend acceptance

- TypeScript typecheck: PASS.
- Backend build: PASS.
- Backend contract tests: 12 passed, 0 failed, 0 skipped.
- Exact C profile and platform validation: PASS.
- Unsupported language fail-closed boundaries: PASS.
- Legacy execution fail-closed boundaries: PASS.

Evidence:

    /Users/nbao/spv2-d2c-backend-retest.LmEMPy/backend.tap

## 4. PostgreSQL acceptance

- C execution admission: PASS.
- Build claim: PASS.
- Immutable build input fetch: PASS.
- Capacity release: PASS.
- Temporary container cleanup: PASS.
- TAP: 1 passed, 0 failed, 0 skipped.

Markers:

    SPV2_C_ADMISSION_CLAIM_FETCH_VERIFIED
    SPV2_C_CAPACITY_RELEASE_VERIFIED
    D2_C_4_POSTGRES_ACCEPTANCE_PASS

Evidence:

    /Users/nbao/spv2-d2c-postgres.D9CDIv

## 5. Worker acceptance

- C strategy: PASS.
- Worker contract: PASS.
- Darwin ARM64 regression: PASS.
- Linux ARM64 regression: PASS.
- Go formatting: PASS.
- Go vet: PASS.
- Linux AMD64 build-worker cross-build: PASS.
- Linux AMD64 host-agent cross-build: PASS.

AMD64 build-worker SHA-256:

    c595aa43fcf39b0c9d469df08c35c2286d78b972992462ccdc5c087ba9272ee4

AMD64 host-agent SHA-256:

    e374ed5ca9c9e0d443c4e8788f691dae57308ca0671ea16a0dd083a77af22980

Evidence:

    /Users/nbao/spv2-d2c-worker.Wk2icY
    /home/nb/spv2-d2c-linux.FI1ngG

## 6. Containerd runtime acceptance

Environment:

- Ubuntu UTM Linux ARM64.
- Go 1.27.5.
- AMD64 GCC container under emulation.
- Digest-pinned GCC 14 image.

Test:

    TestSPV2CContainerdEndToEnd

Cases:

| Case | Result |
|---|---|
| Valid C17 source | PASS |
| Invalid C syntax | PASS |
| AMD64 ELF format | PASS |
| Artifact metadata | PASS |
| Artifact SHA-256 | PASS |
| Invalid source produces no artifact | PASS |

Runtime test duration: 1.02 seconds.

Markers:

    C_SYNTAX_REJECTION_VERIFIED
    C_AMD64_ELF_ARTIFACT_VERIFIED
    C_ARTIFACT_DIGEST_VERIFIED
    D2_C_5D_CONTAINERD_RUNTIME_ACCEPTANCE_PASS

Evidence:

    /home/nb/spv2-d2c-runtime.WdZhVq/c-e2e.log

## 7. Resource cleanup

Reported post-test audit:

- Containerd containers: 0.
- Containerd tasks: 0.
- Btrfs qgroups: root 0/5 only.
- Btrfs subvolumes: 0.
- Quota rescan: not in progress.

The C runtime test uses a temporary workspace with
RequireScratchQuota=false. This does not establish
C-specific Btrfs quota enforcement.

## 8. Remaining mandatory gates

- JavaScript and TypeScript support.
- Centralized language profile registry completion.
- Artifact manifest artifact_type contract.
- Native Linux AMD64 runtime acceptance.
- Per-language resource limit verification.
- Btrfs scratch quota enforcement.
- Independent Backend artifact verification.
- Distributed SQS, worker, host-agent and MinIO acceptance.
- Slot lifecycle and observability.
- HTTP Stop, reclaim and capacity reuse regression.

## 9. Conclusion

C/GCC 14 implementation, PostgreSQL acceptance,
worker regression and UTM containerd runtime pass.

This checkpoint does not declare the entire Day 2
of Submission Pipeline V2 complete.
