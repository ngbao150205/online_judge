# Host Agent Architecture Decisions Addendum — D-11 through D-17

**Status:** Owner-selected production architecture direction; implementation and runtime acceptance pending.
**Baseline:** Preserves the historical D-01 through D-10 record in `HOST_AGENT_ARCHITECTURE_DECISIONS.md`. This addendum does not rewrite that file or claim the decisions below are implemented.

## Purpose and status boundary

The project owner has selected a Host-centric Hybrid direction for the production Build Pool: long-running Build Worker Pods orchestrate work, while a node-local Host Agent exclusively owns per-attempt host resources and sandbox lifecycle. EKS deployment, Containerd integration, isolation selection and production acceptance remain future work.

The decisions below establish architecture direction. They do not settle detailed Kubernetes scheduling, Containerd API, privilege, storage or node-loss recovery design. Those details require implementation design and environment validation before production approval.

## D-11 — Dedicated EKS Build Infrastructure

Production Build execution targets dedicated AWS EKS Build Nodes. Build execution must be separated from general application workloads through workload-placement boundaries and dedicated node capacity. EKS manifests, node provisioning, networking, IAM and infrastructure acceptance remain future work.

## D-12 — Long-running Build Worker Pod

Build Workers are long-running Worker Pods. Do not create a Kubernetes Job or a Worker Pod for each BuildAttempt. The Worker Pod is trusted orchestration infrastructure, not the untrusted-code sandbox. User code runs only inside a per-attempt sandbox managed by the Host Agent.

## D-13 — Initial One Worker Pod per Build Node

The initial topology targets one Build Worker Pod per Build Node. The eventual deployment must enforce and verify this placement, identity binding and capacity registration. Deployment versus DaemonSet or another scheduling mechanism remains open; choose it only after evaluating its interaction with KEDA and Karpenter. No Kubernetes controller is selected here.

## D-14 — Host Agent Resource Ownership

Host Agent is the node-local owner and reconciler for each BuildAttempt's:

- Workspace, Btrfs subvolume and qgroup lifecycle.
- Sandbox lifecycle and runtime identity.
- Resource accounting and cancellation execution.
- Durable local journal and runtime-settlement evidence.
- Cleanup and reconciliation.

Build Worker must not directly control Docker Engine or Containerd sockets. Preserve attempt-level serialization, fencing, generation validation, durable identity and fail-closed behavior. Worker Pod restart must not cause duplicate BuildAttempt execution; recovery consults durable Backend and Agent state.

## D-15 — Containerd and cgroup v2 Production Baseline

Containerd and cgroup v2 are the production EKS runtime direction. Host Agent continues to own Btrfs workspaces, its SQLite local journal, sandbox lifecycle, cgroup accounting/enforcement, cleanup and reconciliation. Containerd snapshotter storage does not replace the independently managed Btrfs workspace filesystem.

SQLite durability across Agent process restarts is distinct from durability across EC2 node loss or replacement. Node-loss reconciliation, journal storage requirements and fencing require explicit design and acceptance.

The exact Containerd interface, namespace strategy, filesystem/mount arrangement, cgroup ownership and privilege model remain implementation decisions. No Containerd adapter is implemented or accepted by this addendum.

## D-16 — KEDA and Karpenter Autoscaling

Use KEDA as the Build Worker Pod autoscaling direction and Karpenter as the Build Node capacity-scaling direction. Backend remains authoritative for Worker selection, admission, capacity reservation, BuildAttempt ownership, leases, fencing, retry and settlement. Autoscaling must not bypass reservations or create duplicate attempts.

Future acceptance must cover scale-up/down, node drain, Worker Pod restart, Agent restart, node interruption and replacement, and unresolved runtime settlement. Node termination alone does not prove a runtime settled. KEDA/Karpenter configuration and scaling policies are not implemented here.

## D-17 — Production Isolation Evaluation

Before production approval, evaluate Nitro, Kata Containers and Firecracker for untrusted-code isolation. Compare isolation boundaries, security threat model, escape resistance, resource accounting, startup latency, build compatibility, EKS compatibility, operational complexity, cost and performance.

No one of these isolation technologies is selected or accepted here. Containerd and cgroup v2 are runtime-direction choices; they do not by themselves prove sufficient isolation for production untrusted code.

## Compatibility and supersession: D-01, D-07 and D-10

The approved logical Build/Artifact protocol and reliability contract in `BE-1.3.2_BUILD_ARTIFACT_PROTOCOL_DESIGN.md` remains unchanged. Its Docker sandbox references describe the existing implementation and legacy/development adapter scope. For production EKS, the separately reviewed Containerd adapter must preserve that contract; this addendum does not implement or accept the adapter.

### Legacy and development compatibility

The existing Docker Engine implementation remains available for development and compatibility testing. Docker-specific D-01, D-07 and D-10 language remains a historical decision for that scope. Preserve the existing Docker adapter and its accepted tests; this addendum does not change them.

### Production EKS target

D-15 supersedes Docker Engine as the **production EKS runtime direction** with Containerd. It does not erase the original D-01 through D-10 record. The original correctness and security requirements continue to apply across the runtime change:

- Host Agent is the sole owner of per-attempt host resources; Build Worker has no direct runtime socket access.
- Attempt-level serialization, lease/generation checks and fencing prevent duplicate work.
- Lifecycle transitions are durable, and runtime identity is verified and independently reconciled.
- Uncertain state fails closed; cleanup and settlement require evidence.
- Cancellation and settlement semantics remain in force.

Docker CLI behavior is not equivalent to Containerd behavior. The Docker Engine portions of D-01, D-07 and D-10 apply to legacy/development scope and must not be used as proof of production Containerd acceptance. Preserve the Linux amd64 requirement unless explicitly superseded in a separate approved decision. Revalidate the D-10 kernel, Btrfs, cgroup v2 and systemd floors for the EKS/Containerd environment before claiming compatibility; no EKS host versions are accepted here. Containerd runtime implementation and Linux/EKS acceptance remain pending.

## Future implementation roadmap

The following sequence is future work, not functionality completed by TASK 62.2-5:

1. **TASK 62.2-6** — JHLP/2 grant issuance and consume.
2. **TASK 62.2-7** — Cancellation authority and durable cancellation command creation.
3. **TASK 62.2-8** — Command delivery, settlement and recovery, including journal and reconciliation.
4. **TASK 62.2-9** — Build Dispatcher and production Build Worker integration.
5. Host Agent production runtime composition and resource ownership integration.
6. Containerd adapter implementation and acceptance.
7. S3 Artifact upload and Artifact READY verification.
8. Interactive and Checker dispatch integration.
9. Result aggregation and finalization.
10. EKS infrastructure and autoscaling integration.
11. Linux amd64, security isolation and production acceptance.

TASK 62.2-6 is awaiting explicit owner authorization. This addendum does not start it.
