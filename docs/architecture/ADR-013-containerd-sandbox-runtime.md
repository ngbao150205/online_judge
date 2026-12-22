# ADR-013 — Containerd Sandbox Runtime

- **Date:** 2026-12-16
- **Status:** SELECTED FOR EKS INTEGRATION — PRODUCTION CUTOVER BLOCKED (requires D-10 amendment)
- **Parent baseline:** D-01, D-07, D-10 (FROZEN)

## Decision
1. Introduce a `SandboxRuntime` interface inside Host Agent with `DockerSandboxRuntime` (preserved for dev/compatibility) and `ContainerdSandboxRuntime` (EKS integration baseline).
2. Host Agent exclusively owns `Create`, `Start`, `Inspect`, `Attach`, `Stop`, `Kill`, `Remove`, identity verification, mount verification, and reconciliation.
3. Containerd uses a dedicated namespace (e.g., `judge-build`), separate from `k8s.io`.
4. Containerd snapshots manage sandbox rootfs only; Btrfs workspaces remain Host Agent-managed resources.
5. Do not replace Docker Engine in production until Linux AMD64 acceptance, Containerd runtime acceptance, security isolation evaluation, and a separate D-10 amendment are approved.
