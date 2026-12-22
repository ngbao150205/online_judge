Host Agent — Lifecycle and Recovery
Durable workspace record
SQLite is the recovery authority for Host Agent-owned resources. Store its database and WAL on a local root-owned durable filesystem separate from scratch; directory mode 0700, database 0600. Use WAL and synchronous=FULL; commit every intent before the associated external side effect, then commit observed evidence after it. Keep a schema version and integrity check. Backups must use SQLite's consistent backup mechanism; do not copy a live DB file without its WAL.
Field	Purpose
workspace_id	Random opaque 128-bit identifier, unique
execution_id, build_attempt_id, generation	Immutable attempt identity; unique composite
worker_id, worker_boot_id, peer_uid, peer_gid	Authenticated owner and originating boot
request_id, idempotency_digest, policy_digest	Deduplicate requests and reject policy conflicts; no raw idempotency key
sandbox_uid, sandbox_gid	Agent-derived run-as identity
filesystem_uuid, root_device, root_inode	Anchor the configured scratch root
subvolume_id, subvolume_uuid, qgroup_id, qgroup_relation	Exact Btrfs resource identity and relationship
requested_quota_bytes, effective_quota_bytes, observed_usage_bytes, quota_verified	Requested and verified hard quota evidence
worker_path, docker_host_path, workspace_device, workspace_inode	Namespace mapping and physical object evidence
lifecycle_state, state_version, created_at, updated_at	CAS transitions and recovery ordering
container_id, container_labels, container_state, container_mount_evidence	Agent-owned Docker identity and latest independent inspect
termination_evidence, resource_cleanup_evidence	Distinct process stop and physical cleanup facts
last_reconciliation_at, last_reconciliation_result, last_safe_error_code	Restart recovery/audit outcome without raw host output
run_id, grant_id, grant_state, run_state, last_event_sequence	One BuildRun per attempt generation; durable permit and replay cursor
result_digest, result_state, result_acknowledged_at	Durable final Build result and Worker acknowledgement
workspace_use_lease_id, peer_pid, peer_start_time, peer_cgroup, use_lease_state	Active Worker file-access lease and independently verifiable peer process identity


Encrypt the volume at host level if required by deployment policy. Journal transitions are append-auditable by monotonically increasing state version; do not use wall-clock timestamps to decide a race. CAS/version and transaction serialization decide ordering.
Backend-side launch/cancellation authority
The Agent journal cannot be the authority for whether a Parent cancellation gate is open. Backend durably persists exactly one HostLaunchGrant per (buildAttemptId, generation), with unique grant ID, execution/job/attempt/generation, Worker/boot, Host ID, workspace ID, immutable policy digest, permit key ID/digest, issued/expiry, status, consume request ID and state version. Backend creates the grant in the same transaction that checks current lease, reservation, generation, deadline, no fence and open Parent gate. The signed permit is scoped to the exact host, Worker/boot, attempt generation, workspace and policy digest. Before Docker create, Agent calls ConsumeHostLaunchGrant; Backend atomically changes ISSUED → CONSUMED only while the Parent gate and lease remain valid. The consume request is idempotent only for the same consume request ID and exact grant digest. A consumed grant is never reused to create another container. Stop/deadline closes the gate and adds a cancellation command to the transactional Host Agent command table in the same transaction. Commands have a unique command ID, grant/attempt identity, monotonic cursor, delivery/ACK/settlement state and evidence digest/reference. ACK means the Agent durably accepted the command; it is not process-termination evidence.

The existing BuildAttempt.launchGrantedAt is currently written when Claim commits. It is not evidence that Host Agent consumed a one-shot launch permit. Keep that field's existing meaning and persist Host Agent launch grant separately; reconcile Claim/launch terminology in code during the approved implementation milestone.
State machine and evidence
```mermaid
stateDiagram-v2
  [*] --> ALLOCATING
  ALLOCATING --> SUBVOLUME_CREATED: intent committed, subvolume identity read
  SUBVOLUME_CREATED --> QUOTA_CONFIGURING: ownership metadata durable
  QUOTA_CONFIGURING --> READY: quota + path + owner independently verified
  READY --> IN_USE: RunBuild admitted under attempt lock
  IN_USE --> RELEASING: build finished/cancel requested/recovery
  READY --> RELEASING: release before container creation
  RELEASING --> SUBVOLUME_DELETED: no container ref; delete verified
  SUBVOLUME_DELETED --> QGROUP_CLEANUP_PENDING: deletion observed; exact qgroup remains/stale
  QGROUP_CLEANUP_PENDING --> RELEASED: exact qgroup cleanup and accounting verified
  SUBVOLUME_DELETED --> RELEASED: qgroup absent and accounting consistent
  ALLOCATING --> UNRESOLVED: side-effect ownership cannot be recovered
  SUBVOLUME_CREATED --> UNRESOLVED: identity or metadata mismatch
  QUOTA_CONFIGURING --> UNRESOLVED: limit/state ambiguous
  IN_USE --> UNRESOLVED: termination/daemon state unknown
  RELEASING --> UNRESOLVED: cleanup evidence incomplete
  QGROUP_CLEANUP_PENDING --> UNRESOLVED: qgroup ownership/consistency ambiguous
  UNRESOLVED --> RELEASING: reconciler obtains sufficient evidence
```
BuildRun lifecycle
```mermaid
stateDiagram-v2
  [*] --> AUTHORIZED
  AUTHORIZED --> CREATE_PENDING: Backend consume committed + journal intent
  CREATE_PENDING --> CONTAINER_CREATED: exact Engine create observed
  CREATE_PENDING --> UNRESOLVED: create outcome ambiguous
  CONTAINER_CREATED --> RUNNING: start verified
  RUNNING --> CANCEL_REQUESTED: CancelBuild / Backend command
  RUNNING --> EXITED: process exit observed
  CANCEL_REQUESTED --> EXITED: exact process stopped
  EXITED --> RESULT_READY: bounded result and final evidence journaled
  RESULT_READY --> RESULT_ACKNOWLEDGED: Worker confirms result/artifact staging
  RESULT_READY --> UNRESOLVED: result/evidence unavailable
  UNRESOLVED --> RESULT_READY: reconciliation proves exact result
```
Backend HostLaunchGrant lifecycle
```mermaid
stateDiagram-v2
  [*] --> ISSUED
  ISSUED --> CONSUMED: one-shot consume transaction
  ISSUED --> CANCEL_REQUESTED: Stop/deadline wins before consume
  ISSUED --> EXPIRED: permit expiry
  CONSUMED --> CANCEL_REQUESTED: Stop/deadline after consume
  CONSUMED --> SETTLED: exact run settlement reported and verified
  CANCEL_REQUESTED --> SETTLED: Agent proves no launch or process settled
  CONSUMED --> UNRESOLVED: ambiguous create/termination
  CANCEL_REQUESTED --> UNRESOLVED: command or runtime evidence unavailable
  UNRESOLVED --> SETTLED: later reconciliation proves disposition
```
RELEASED means Agent-owned container removed, subvolume deletion verified, and qgroup/accounting disposition verified. It does not by itself claim that a parent execution is terminal or that every remote runtime reservation has been released. Fencing, process termination, Docker resource removal, subvolume removal and qgroup cleanup are separate evidence axes.
Operation ordering
AcquireWorkspace sequence
```mermaid
sequenceDiagram
  participant W as Build Worker
  participant A as Host Agent
  participant J as SQLite journal
  participant B as Btrfs
  W->>A: Acquire(tuple, capability, quotaPolicy)
  A->>A: SO_PEERCRED + fixed policy validation
  A->>A: mTLS Backend check: current lease/gate/deadline
  A->>A: reject if authorization unavailable or denied
  A->>J: lock tuple; read existing attempt/policy
  alt existing same policy
    J-->>A: durable workspace state
    A-->>W: same workspace or current pending state
  else new attempt
    A->>J: commit ALLOCATING + generated workspace ID/path
    A->>B: create exact subvolume
    B-->>A: subvolume ID + UUID
    A->>J: commit SUBVOLUME_CREATED identity
    A->>B: set owner/mode + qgroup hard limit
    A->>B: read back FSID/status/limit/usage
    A->>J: commit READY + verified evidence
    A-->>W: workspace ID + WorkerPath + verified quota
  end
```
InspectWorkspace sequence
```mermaid
sequenceDiagram
  participant W as Build Worker
  participant A as Host Agent
  participant J as SQLite journal
  participant D as Docker Engine
  participant B as Btrfs
  W->>A: Inspect(workspaceId, tuple, capability)
  A->>A: verify SO_PEERCRED, lease and owner scope
  A->>J: read current row/version
  A->>D: inspect recorded container + mount references
  A->>B: inspect exact subvolume and qgroup state
  A->>J: append sanitized observation with CAS/version
  A-->>W: state/quota/container summary (no host paths)
```
ReleaseWorkspace sequence
```mermaid
sequenceDiagram
  participant W as Build Worker
  participant A as Host Agent
  participant J as SQLite journal
  participant D as Docker Engine
  participant B as Btrfs
  W->>A: Release(workspaceId, tuple, capability)
  A->>J: acquire attempt lock; CAS to RELEASING; close use-lease admission
  A->>J: verify no active WorkspaceUseLease
  A->>D: enumerate relevant containers + mount sources
  alt engine unknown or workspace referenced
    A->>J: preserve row as UNRESOLVED/pending
    A-->>W: DOCKER_STATE_UNKNOWN or CONTAINER_STILL_REFERENCES_WORKSPACE
  else no reference / owned container removed
    A->>B: delete exact journal-owned subvolume
    A->>B: verify deletion completion and exact qgroup disposition
    alt qgroup stale/pending/ambiguous
      A->>J: QGROUP_CLEANUP_PENDING or UNRESOLVED
      A-->>W: pending state; do not claim cleanup complete
    else fully verified
      A->>J: commit RELEASED + cleanup evidence
      A-->>W: RELEASED
    end
  end
```
Operation	Durable order	Crash/retry rule
Acquire	Commit ALLOCATING with tuple/policy and deterministic reserved path; create subvolume; read subvolume ID+UUID; commit SUBVOLUME_CREATED; apply ownership; create/verify exact qgroup limit and usage; commit READY.	On restart, inspect only the reserved path and exact tuple. If no record exists, never adopt a pre-existing path. If a subvolume exists but identity cannot be proven, mark UNRESOLVED; do not delete it. Identical Acquire returns current record; policy mismatch conflicts.
RunBuild admission	Lock the attempt tuple; verify workspace READY, current policy and deadline; consume the exact Backend grant; persist BuildRun and container-create intent before Engine create/start. One BuildRun is allowed per attempt generation.	A timeout after create is unknown. Reconcile exact grant/attempt/workspace labels. Never re-consume the grant or create a second container while the first identity is unresolved.
Stop/remove	Persist CancelBuild intent and command ID; serialize with create/start; ask Engine to stop/kill within bounded grace; independently inspect exact container; record exit and cgroup evidence; remove; verify absent and no mount source reference.	Engine unreachable or inspect ambiguous means UNRESOLVED, not stopped. ACK is not termination. Keep capacity/reservation and workspace. Do not retry process creation.
Release	Under the attempt lock, CAS state to RELEASING; deny new WorkspaceUseLease and RunBuild; wait for active Worker leases to end or prove their exact peer process identity gone; enumerate containers and verify no mount references; delete exact subvolume; wait for deletion completion; classify exact qgroup; remove only verified exact leaf qgroup if safe; verify consistent accounting; persist RELEASED.	Every step can repeat. Active or ambiguous Worker use, Docker state, subvolume deletion or qgroup accounting keeps the durable record pending/unresolved; never treat caller timeout as failed side effect.


Attempt lock and lock order
The canonical serialization key is (executionId, buildAttemptId, generation), because it exists before workspace allocation. The Agent uses a durable journal version/CAS and a process-level lock for each state-changing critical section. The lock covers the intent commit and corresponding short external transition (for example, Docker create/start), but is not held while the Build process runs. The durable IN_USE/BuildRun state prevents another RunBuild while the process is active. Release commits RELEASING under the same attempt lock before inspecting Docker or Btrfs.

Lock order is fixed and must be followed by every code path:
1. attempt tuple;
2. workspace record;
3. BuildRun / launch-grant record;
4. command and evidence rows.
No SQLite transaction is held open across a long-running Build, network wait, or process wait. External side effects are always preceded by a committed intent and followed by a committed observation. A process crash releases the OS lock, while the durable state remains for reconciliation.
Workspace-use lease and quiescence
The Worker is trusted host-side code, not a tenant security boundary. Every Worker operation that reads or writes a workspace is bracketed by BeginWorkspaceUse and EndWorkspaceUse. The Agent records a random lease ID, purpose, authenticated peer UID/GID/PID, /proc/<pid>/stat start time, Worker boot and cgroup identity. The lease is bound to that exact process identity, not merely to the Worker ID.

Source staging acquires a use lease while the workspace is READY and releases it before RunBuild. During Build execution the code container is the only expected writer. Artifact staging acquires a use lease only after BuildRun reaches RESULT_READY; the Worker acknowledges the final result after ArtifactStager completes or determines that no artifact is required. Release first commits RELEASING, which rejects new use leases, then requires all existing leases to be ended or independently proven abandoned. A disconnected UDS request is not proof of process exit. PID existence alone is insufficient because of PID reuse; compare PID plus start time and the provisioned Worker cgroup. If any identity is ambiguous, keep the workspace UNRESOLVED.

BuildRun events use a monotonic per-run sequence. Each bounded stdout/stderr chunk and terminal event is committed to SQLite before it is sent over UDS. ResumeBuild(afterSequence) replays events after the supplied cursor; GetBuildResult returns the same persisted terminal result. Retain run events and result until the Worker has acknowledged result consumption and Release has reached a durable terminal disposition. If persistence fails, stop/quarantine the exact container and mark the run unresolved.
Docker cleanup and create/release race
Agent-generated container identity includes immutable labels for execution, attempt, generation, workspace ID, and an unguessable container ID recorded before the next externally visible transition. All state-changing operations use the same attempt-level journal-backed lock key. The lock is held across each state transition and the Docker create/start critical section, not for the full Build duration. RELEASING is a durable gate, not a best-effort mutex alone: after restart, the gate remains closed.

Before deleting scratch, Agent queries the local Engine for every relevant state (created, running, paused, restarting, exited, dead, and removal-in-progress as the API exposes them), inspects recorded container IDs and any container whose bind mount source canonically resolves to the workspace. It checks exact daemon identity (local socket configured for this host), labels, configured source path, and the recorded device/inode/subvolume identity. Worker-provided inspect data is ignored. A stopped container still referencing the workspace must be removed and independently verified absent. If Docker is unavailable, query fails, path resolution differs, identity is ambiguous, or any container still references the path: retain workspace and mark pending/unresolved.

Container creation cannot race with deletion because the Agent, not Worker, has exclusive Engine access and serializes RunBuild and Release. No separate Docker broker participates. Docker socket is root-only and never mounted into Worker or code sandbox. The Worker API does not accept arbitrary image, command, host path, mount, device, network mode, capability, or Engine request.
BuildRun reconnect and crash recovery
Crash point	Required reconciliation	Forbidden behavior
Permit issued; response lost before Agent receives it	Same request may retrieve the same still-ISSUED grant/permit; consume remains one-shot	Mint a second grant for the same attempt generation
Agent received permit but has not consumed it	Verify expiry and current gate; consume or cancel using the exact grant	Docker create before Backend consume
Backend consume committed; Agent crashes before Docker create	Inspect exact deterministic container identity and journal; if no side effect is provable, settle as no-launch or leave UNRESOLVED and retry only in a new generation	Re-consume or silently create a second container
Docker create succeeds; Agent crashes before container ID commit	Enumerate by exact grant/attempt/workspace labels; adopt only one exact match	Adopt by container name alone or start another container
More than one or mismatched container matches	Preserve all evidence and mark UNRESOLVED	Delete an ambiguous container or workspace
Worker disconnects while Build is running	Keep run alive; Worker reconnects using InspectBuild/ResumeBuild/GetBuildResult	Treat disconnect as CancelBuild or launch another run
Stop races with launch	Parent row lock decides order; Stop-first denies consume; consume-first creates durable cancel command	Decide ordering using timestamps or in-memory flags
Cancel command delivered more than once	Deduplicate by command ID; persist receipt before ACK; report settlement separately	Treat ACK as proof of process termination
Worker dies during source/artifact staging	Keep workspace until exact peer process identity is proven gone and all container references are removed	Release based only on socket close or lease timeout


Exact qgroup stale cleanup
Observation type must explicitly encode PRESENT, STALE, MISSING, INCONSISTENT, or UNKNOWN; a row that cannot be parsed is never absence. Before any per-workspace qgroup destroy, require all of:
1. Current mount resolves to the journal's filesystem UUID.
2. The exact recorded subvolume ID and UUID are the workspace's; no replacement/reuse is confused with it.
3. Journal owner tuple, peer, generation, and workspace path match.
4. Qgroup ID is exactly the level-0 group 0/<recorded-subvolume-id>.
5. Its relationships are enumerated; no unapproved parent/child relationship exists. Remove only expected, journal-recorded relationships after verifying their endpoints.
6. Subvolume delete has completed according to Btrfs subvolume enumeration and filesystem sync/commit evidence; path absence alone is not enough.
7. Exact qgroup row is classified, and referenced/exclusive usage values are valid and consistent; stale marker remains an explicit STALE state.
8. Filesystem quota mode is full qgroup, enabled, rescan complete, and consistent before and after operation.
If qgroup is already absent, report absence only after confirming subvolume is absent, filesystem identity matches, and qgroup listing is complete/consistent. If stale, destroy only the exact verified leaf group using the supported per-group command, then re-enumerate and verify. Do not call btrfs qgroup clear-stale, which is broad. A stale or inconsistent qgroup stays QGROUP_CLEANUP_PENDING/`UNRESOLVED`; preserve journal. Btrfs deletion can be asynchronous, so subvolume delete command return alone is not completion evidence. The Btrfs qgroup docs distinguish stale groups and describe clear-stale as clearing all stale level-0 groups; the design intentionally does not use that bulk command.
Path identity
Host Agent has fixed roots, e.g. /var/lib/judge/build-scratch (Btrfs, host/daemon path) and /run/judge/build-scratch (Worker bind-mounted view). Per-workspace names are generated from a cryptographically random ID, not caller strings. At provision time and before container use, verify:
- Both path roots are configured, absolute, non-symlink, and resolve to the expected mount/device.
- stat device+inode and Btrfs FSID/subvolume ID+UUID match the journal.
- Worker namespace mapping is explicitly installed by deployment and has not changed.
- Docker Engine is local; remote DOCKER_HOST/TCP/unix endpoint other than the configured local socket is prohibited.
- Actual container inspect mount source is Agent-generated DockerHostPath, destination exactly /workspace, read-write as required, with no extra host bind mount.
- Host and Worker views resolve to the same recorded subvolume. If bind mapping or identity cannot be proven, do not launch.
The Worker view exposes the Build scratch root only to the trusted Build Worker. The untrusted code container gets only one per-attempt subvolume, with the configured non-root UID/GID and bounded writable storage. This is not a claim that Build Worker is a multi-tenant security boundary; its pool/host remains dedicated and trusted.
Deployment identity and service hardening
- Host Agent: dedicated systemd service running as root because Btrfs administrative operations require host privilege; it alone can access the root-owned Docker socket. Do not package it in the Build Worker container. Bound capabilities to the minimum demonstrated by Btrfs/Docker operations (at least CAP_SYS_ADMIN for Btrfs administration, plus filesystem ownership capabilities only if required); do not use privileged: true. Apply NoNewPrivileges, UMask=0077, strict filesystem protection with explicit writable exceptions for the journal, scratch metadata and runtime socket, and allow only required address families for UDS and outbound mTLS. Do not use a private mount namespace that makes Docker's bind source invisible to the daemon. Memory/CPU/task limits are configurable and must be sized from recovery and concurrent Build tests.
- Build Worker: dedicated non-root UID and GID, one configured UDS group, no Docker socket/group, no CAP_SYS_ADMIN, no privileged mode. It receives only its client identity material and the configured Worker-visible scratch mount; secrets are read-only and never passed to sandbox containers.
- Docker sandbox: non-root profile UID/GID; one attempt subvolume mounted at /workspace; no Docker socket, host PID/network, extra host mounts or devices. Existing sandbox policy (read-only root, no network, dropped capabilities, no-new-privileges, seccomp/AppArmor where supported, memory/PID/CPU/output limits) stays enforced by the Agent's fixed profile.
- Socket and roots: UDS is root-owned root:judge-build, mode 0660; Agent config/journal directories are root-only. Example roots: Btrfs /var/lib/judge/build-scratch, Worker-visible bind /run/judge/build-scratch, and journal /var/lib/judge/host-agent on a separate durable non-scratch filesystem. Docker daemon must be local to the host. Legacy Worker and worker-control remain separate services/pools and receive no Host Agent privilege.
- Startup/shutdown: systemd starts local Docker and mounts the validated Btrfs filesystem before Host Agent; Agent verifies journal, FSID, quota status and Docker identity before opening UDS. Build Worker starts only after Agent readiness. On stop, Agent drains, consumes pending cancellation commands, settles/removes containers where verifiable, and preserves unresolved journal state on timeout. Restart never implies old process termination.
CPU monitoring and shutdown
The Agent obtains the host PID and full container ID from its own Engine inspection, reads host /proc/<pid>/cgroup, requires unified 0:: membership beneath the host cgroup2 mount and exact Docker-ID association, then reads that container's cpu.stat. usage_usec is cumulative actual CPU consumed and drives CPUTimeLimitMs; Docker NanoCpus/`--cpus` is a parallelism quota, not a cumulative budget. Record nr_throttled and throttled_usec separately as quota-throttling diagnostics. Reject namespace-root membership, path traversal/symlink escapes, wrong container ID, missing controller/file, reset/deleted cgroup, or ambiguous systemd/cgroupfs path. Read final usage before container removal when possible; if exceeded, stop the container. If authoritative evidence disappears before it can be recorded, result is unresolved, not assumed under budget.

During shutdown, Agent stops admitting new RunBuild calls, durably marks draining, cancels active builds by attempt identity, independently waits for termination/removal, and retains unresolved workspace records. It exits only after all known child containers are removed or a bounded shutdown deadline expires with unresolved durable state intact. Build Worker shutdown/disconnect does not stop a sandbox unless an explicit authenticated cancellation reaches Agent.
Restart reconciliation
```mermaid
sequenceDiagram
  participant S as systemd
  participant A as Host Agent
  participant J as SQLite journal
  participant D as Docker Engine
  participant B as Btrfs
  S->>A: restart
  A->>J: load + integrity/schema check
  A->>D: inspect Agent-owned labels/IDs and mount references
  A->>B: verify FSID, subvolumes, UUIDs, qgroups, rescan/status
  A->>J: append observed evidence with CAS/stateVersion
  alt all evidence conclusive
    A->>A: resume idempotent pending cleanup
    A->>J: persist RELEASED or READY/IN_USE actual state
  else any evidence unknown or inconsistent
    A->>J: persist UNRESOLVED/QGROUP_CLEANUP_PENDING
    A-->>S: remain serving only safe operations; alert operator
  end
```
Deployment topology
```mermaid
flowchart TB
  subgraph DedicatedBuildHost[Dedicated Linux amd64 Build host]
    subgraph RootTCB[Root-owned Host Agent TCB]
      UDS[Permissioned UDS]
      HA[Host Agent: Btrfs + Docker + cgroup authority]
      J[(SQLite journal on durable non-scratch filesystem)]
      BTRFS[(Local Btrfs scratch, full qgroups)]
      CG[cgroup v2 + host /proc]
      SOCK[/var/run/docker.sock root-only/]
      UDS --> HA
      HA --> J
      HA --> BTRFS
      HA --> CG
      HA --> SOCK
    end
    DW[Docker Engine]
    BW[Build Worker: unprivileged, no Docker socket]
    SANDBOX[Ephemeral non-root Build container]
    SOCK --> DW
    DW --> SANDBOX
    BW -->|UDS, attempt capability| UDS
    BW -->|attempt scratch mount only| BTRFS
    BTRFS -->|single subvolume mount| SANDBOX
  end
  BE[Backend Build Control over existing mTLS] --> BW
  LEGACY[Legacy Worker pool: separate host/identity] -. no shared Host Agent privilege .-> DedicatedBuildHost
```
Recovery rules:
- Journal corruption or unsupported schema: do not initialize a blank journal over it; stop admission and require recovery.
- Orphan subvolume without record: never auto-delete/adopt. Quarantine and require operator investigation.
- Record without subvolume and no Docker reference: reconcile exact qgroup; only then mark released.
- Record with container ID but daemon unavailable: retain UNRESOLVED; do not free reservation or workspace.
- READY with no container: verify quota/path before allowing launch.
- IN_USE after restart: inspect exact recorded container; if running, monitor it under existing attempt and preserve BuildRun event sequence; if stopped, collect evidence and persist/recover the same result; never automatically start a replacement.
- CREATE_PENDING after restart: inspect exact grant/attempt/workspace labels. Adopt only one exact match; if no side effect is conclusively present, do not reuse a consumed grant.
- RESULT_READY after Worker disconnect: allow the same authorized Worker/recovery principal to resume events and fetch the persisted result; do not rerun Build.
- Active WorkspaceUseLease after restart: compare exact peer PID, process start time and Worker cgroup; if the process is alive or evidence is ambiguous, retain workspace and mark unresolved.
- RELEASING/`QGROUP_CLEANUP_PENDING`: continue exact idempotent reconciliation; do not broaden to filesystem-wide cleanup.
- Worker lease expiration, process disconnect, or lost heartbeat is not proof that Docker process terminated or resources were freed.
Distinct lifecycle evidence
Evidence axis	Meaning	Cannot be inferred from
Attempt fencing	Old attempt cannot be accepted for new work/results	Worker disconnect or lease expiry
Process termination	Exact container process stopped; exit/cgroup evidence captured	Fencing, Stop request, lost connection
Container cleanup	Exact container removed, no daemon record/mount reference	Process stopped
Scratch cleanup	Exact Btrfs subvolume gone and qgroup accounted/removed	Container removed or path missing
Runtime settlement	All required runtime evidence axes meet approved state-machine rules	Any single one of the above


Host Agent must report each axis separately. It cannot label cleanup complete because an attempt was fenced, and it cannot release capacity while container state is unknown.