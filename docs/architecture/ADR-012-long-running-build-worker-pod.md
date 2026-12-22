# ADR-012 — Long-running Build Worker Pod

- **Date:** 2026-12-16
- **Status:** SELECTED DIRECTION — IMPLEMENTATION PENDING
- **Parent baseline:** D-01 through D-10 (FROZEN)

## Decision
1. Run Build Worker as a long-running Kubernetes Deployment (do not create a Pod/Job per `BuildAttempt`).
2. Initial topology: 1 Worker Pod per eligible Build Node (hard hostname pod anti-affinity), scaled by KEDA.
3. Worker communicates with Backend via existing gRPC/mTLS contract and with Host Agent via HTTP/JSON over permissioned UDS.
4. Worker runs unprivileged, never mounts Docker/Containerd sockets, and never executes untrusted user code.
5. Worker accesses workspace views only inside `BeginWorkspaceUse` / `EndWorkspaceUse` (`WorkspaceUseLease`).
6. Pod restart creates a new incarnation requiring identity reconciliation against host-side evidence.
