# D2-E1 / D2-E2 Runtime and Manifest Acceptance Evidence

Date: 2026-12-31
Repository: `judge-system-monorepo`
Branch: `backend-dev`
HEAD during verification: `a41acaffa0ee3f9306245b1a89f8b3b821120c81`

## Scope and conclusion

JavaScript/TypeScript build strategies, Node toolchain configuration, Artifact Manifest v2 production verification, and PostgreSQL `ReportBuildResult` acceptance were inspected and exercised. The only code change in this scope adds Backend manifest identity tampering coverage; no production runtime or D2-D behavior changed.

This evidence does **not** establish Linux UTM/containerd acceptance, native AMD64 acceptance, Btrfs quota acceptance, or distributed SQS/worker/Host Agent/S3 end-to-end acceptance.

## Environment evidence

- Host: macOS `Darwin/arm64`.
- Host Node.js: `v24.11.0`; npm `11.6.1`.
- `backend/node_modules/typescript`: `7.0.2` (the Backend compiler dependency; this is distinct from the Node runtime build toolchain).
- Docker Desktop Engine: `29.0.1`, server architecture `linux/aarch64`.
- Existing Node toolchain image: `sha256:56c5cb5493ca0f42183380937e15099195113aff763f3ab88fb5af03c7968c4e`, declared `linux/amd64`, image environment `NODE_VERSION=24.24.0`.
- Running the existing image with `--platform linux/amd64` on this ARM64 Docker Engine is emulation. It is not native AMD64 evidence.

## Actual test evidence

| Area | Command / evidence | Result |
| --- | --- | --- |
| Backend build | `npm --prefix backend run build` | PASS; TypeScript build completed. |
| Backend full regression | `npm --prefix backend test` | PASS: 106 passed, 0 failed, 8 skipped. Skips are opt-in PostgreSQL/Redis suites; relevant PostgreSQL suites below were separately run. |
| Manifest/profile targeted tests | `node --test tests/spv2-artifact-manifest.test.mjs tests/spv2-language-profile-registry.test.mjs tests/build-outbox-publisher.test.mjs` from `backend/` | PASS: 19 passed, 0 failed, 0 skipped. |
| Backend artifact result integration | `RUN_POSTGRES_INTEGRATION=true`, `DOCKER_CONTEXT=desktop-linux`, pinned local PostgreSQL image, fresh `ACCEPTANCE_RUN_ID`; `node --test --test-reporter=tap tests/build-report-result.integration.test.mjs` | PASS: 16 passed, 0 failed, 0 skipped; marker `SPV2_REPORT_RESULT_CASES_EXECUTED`. Uses the production verifier with in-memory S3 object transport, not a live S3/MinIO service. |
| Worker Go unit tests | `go test ./...` from `sandbox/worker/` | PASS after running with loopback permission; all listed packages passed. The first sandbox-only attempt failed because existing loopback/UDS fixtures returned `EPERM`. |
| Worker Go race tests | `go test -race ./...` from `sandbox/worker/` | PASS after running with local listener permission. The first sandbox-only attempt failed on loopback/UDS `EPERM`. |
| Worker static analysis | `go vet ./...` from `sandbox/worker/` | PASS. |
| Node 24 / TypeScript 5.9 toolchain smoke | Existing local pinned Node image, `--pull=never --platform linux/amd64 --network none --read-only`, disposable temp workspace. Observed Node `v24.24.0`, TypeScript `5.9.3`, `linux/x64`. Valid JS syntax and valid TS compilation passed; invalid JS syntax and invalid TS type were rejected; `--noEmitOnError` left no invalid TS artifact. | PASS as ARM-hosted amd64 emulation only. Valid TS output SHA-256: `4078f4df0525269ac460d60bea044804aade11213bb6038d6c0e6d3fbd9f7057`. Temporary files were removed after the check. |
| Linux Host Agent → BuildExecutor → containerd Node integration | Existing opt-in `spv2_node_integration_linux_test.go` inspected. It covers valid/invalid JS/TS, artifact metadata/digest, wrong profile/digest, source checksum and symlink rejection. | NOT RUN here: host is macOS ARM64; test requires Linux and containerd socket. |

## Audit findings

- JavaScript profile is `linux-amd64-node24-js`; TypeScript profile is `linux-amd64-node24-ts59`. Go strategies pin Node 24 and TypeScript `5.9.3`, separate language/profile pairs, source/output paths, arguments, digests, and bounded workspace policy.
- Backend registry keeps both Node profiles disabled until worker acceptance. Node image digest configuration rejects malformed/unpinned digests. Admission remains fail-closed.
- Worker uploader emits Manifest v2 with `artifact_type`, language, platform, ABI profile, toolchain/runtime digests, size, SHA-256, attempt/generation/artifact identity, and completion event ID; payload is uploaded before manifest.
- Backend independently reads the manifest and payload bytes, enforces size limits, recomputes SHA-256, and compares expected identity and profile-derived type/ABI against Backend-owned records. Legacy v1 manifests are not accepted for Node profiles.
- Added a test that tampers each Node manifest identity field and completion-event binding; every case fails before Backend reads the payload. No production defect was demonstrated, so no production source changed.
- Profile identity is represented by the Backend registry mapping `(language, platform)` to its unique image profile plus ABI and image digests; the v2 manifest does not carry a separate `toolchainProfile` string.

## Status by acceptance layer

- Implementation: **EXISTS**; no additional production change required in this scope.
- Unit acceptance: **PASS** (Backend and Go unit suites above).
- PostgreSQL acceptance: **PASS** for `ReportBuildResult` transaction and verifier path; object-store transport is in-memory.
- UTM Linux runtime acceptance: **NOT VERIFIED** in this environment.
- Native AMD64 acceptance: **NOT VERIFIED**; the local image run used ARM64-hosted emulation.
- Distributed E2E acceptance: **NOT VERIFIED**; no live SQS + worker + Host Agent + S3/MinIO pipeline was run.

## Next acceptance plan

1. On a dedicated native Linux AMD64 host, record kernel, containerd, cgroup v2, filesystem, and CPU architecture; confirm the exact toolchain image digest and Node/TypeScript versions without emulation.
2. Run the existing opt-in Host Agent/containerd Node integration suite and retain TAP output, image digest, emitted artifact digest, and cleanup evidence.
3. Run per-language resource cases for JS and TS: wall time, CPU quota versus cumulative CPU time, memory, PID, output, disk, cancellation and cleanup; compare profile limits with host caps.
4. Verify Btrfs qgroup quota enforcement on the actual build host and prove failure is fail-closed; do not treat tmpfs size as disk quota.
5. Only after these pass, run the distributed SQS → Build Worker → Host Agent → private object store → Backend verification E2E and record each gate separately.
