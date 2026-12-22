# STEP 63 — EKS Build Pool Architecture Extension & Migration Plan

- **Updated:** 2026-12-19
- **Governance:** Architecture Extension (D-01 through D-10 remain **FROZEN**; D-11 through D-17 extend to EKS).

## Current Status (2026-12-19)

| Phase | Scope | Status | Evidence / Notes |
| --- | --- | --- | --- |
| **P0** | Architecture Freeze (`ADR-011..017`, `STEP-63-IMPLEMENTATION-PLAN.md`) | **DONE** | `docs/architecture/` initialized; addendum preserved. |
| **P1** | Host Agent Authority (`TASK 62.2-5` → `62.2-10`) | **IN PROGRESS (Wiring & E2E left)** | `62.2-5..10` pass individually (DB/mTLS backend + Go client). Remaining: Go `CANCEL_BUILD` loop + journal, backend `settleHostAgentCommand` reconciliation caller, live E2E test. |
| **P2** | Build Dispatcher & Production Build Worker | **PENDING** | `build-dispatcher.service.ts`, `cmd/build-worker`, UDS integration. |
| **P3** | `SandboxRuntime` & `ContainerdSandboxRuntime` | **PENDING** | Keep `DockerSandboxRuntime` for dev/compatibility. |
| **P4** | Static EKS Integration (1 node, 1 Host Agent, 1 Worker Pod) | **PENDING** | Requires P1–P3. |
| **P5** | Autoscaling (KEDA + Karpenter + Drain/Interruption) | **PENDING** | Requires P4. |
| **P6** | Isolation Evaluation (Nitro / Kata / Firecracker) | **PENDING** | Mandatory before production cutover. |
| **P7** | Production Acceptance (Linux AMD64, G1–G10, D-10 amendment) | **PENDING** | UTM ARM64 is dev-only. |

## Non-Goals
- Do not modify Worker gRPC/protobuf, Legacy Coordinator, retry orchestration, `BuildAttempt.launchGrantedAt`, or canonical feature flags.
- Do not move launch authority into Kubernetes or treat KEDA/Karpenter as Build Dispatcher.
- Do not replace PostgreSQL as execution authority or Btrfs qgroups with Containerd snapshots.
