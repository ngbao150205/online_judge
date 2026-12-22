# ADR-017 — Sandbox Security and Isolation

- **Date:** 2026-12-16
- **Status:** BASELINE SELECTED — STRONGER ISOLATION EVALUATION MANDATORY
- **Parent baseline:** D-01 through D-10 (FROZEN)

## Decision
1. Enforce baseline hardening on every Build sandbox: non-root, unprivileged, dropped capabilities, `no_new_privs`, seccomp, AppArmor/equivalent, read-only rootfs where feasible, restricted network egress, no EC2 metadata/AWS credentials/admin sockets, immutable image digests, and resource limits.
2. Before production approval, evaluate **AWS Nitro**, **Kata Containers**, and **Firecracker** across kernel isolation, escape resistance, startup latency, memory overhead, throughput, Btrfs/mount identity, CPU accounting, cancellation/recovery, network isolation, EKS/Karpenter integration, complexity, and cost.
