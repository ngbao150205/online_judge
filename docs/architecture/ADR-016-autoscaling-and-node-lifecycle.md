# ADR-016 — Autoscaling and Node Lifecycle

- **Date:** 2026-12-16
- **Status:** SELECTED DIRECTION — IMPLEMENTATION PENDING
- **Parent baseline:** D-01 through D-10 (FROZEN)

## Decision
Two independent scaling layers (Backend remains sole business authority):
1. **KEDA (Worker scaling):** Scales Worker Deployment replicas using Backend metrics (`build_pending_count`, `build_oldest_pending_seconds`, `build_available_capacity`, `build_active_count`).
2. **Karpenter (Node scaling):** Provisions/terminates EC2 Build Nodes using dedicated labels, taints, disruption budgets, and controlled consolidation.

Node drain must transition Host Agent/Worker to `DRAINING`, stop new work/reservations, settle or cancel active attempts, verify termination, settle runtime evidence, close `WorkspaceUseLease`, release Btrfs workspace/qgroup, reconcile journal, and only then allow termination. ACK or disconnect never proves termination.
