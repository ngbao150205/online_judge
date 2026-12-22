# ADR-011 — Dedicated EKS Build Infrastructure

- **Date:** 2026-12-16
- **Status:** SELECTED DIRECTION — IMPLEMENTATION PENDING
- **Parent baseline:** D-01 through D-10 (FROZEN)

## Decision
1. Run Build Pool workloads on a dedicated AWS EKS cluster with dedicated EC2 Build NodePools (taints + labels; no Backend, DB, or Legacy Worker workloads).
2. Run exactly one root-owned Host Agent per Build Node as a Linux `systemd` service in the initial implementation.
3. Host Agent communicates with Backend via dedicated private mTLS and exposes only a permissioned local UDS interface to Build Worker.
4. Track node incarnation attributes (`stableHostIdentity`, EC2 Instance ID, Kubernetes Node UID, `hostBootId`, `agentInstanceId`, `fencingEpoch`) without trusting caller-supplied identity.
