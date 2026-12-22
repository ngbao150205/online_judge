Host Agent — UDS Contract
Protocol: HTTP/1.1 + JSON over Unix Domain Socket, /run/judge/build-host-agent.sock, API version 1. The socket is local-only, mode 0660, owned by root:judge-build; only the provisioned Build Worker account is a member of judge-build. The Agent verifies kernel peer credentials on every accepted connection. There is no TCP listener.
Authentication and authorization
1. Accept only AF_UNIX connections to the configured socket. Read SO_PEERCRED and authorize an allowlisted numeric UID/GID pair from root-owned configuration. Map it to one provisioned workerId, stableHostIdentity, and pool BUILD; never accept identity mapping from request JSON.
2. For every attempt-scoped operation, validate UUID syntax and positive generation, and require request workerId to equal the peer's provisioned identity. The raw lease token is never logged or stored in the Host Agent journal. For launch, Agent calls Backend's private mTLS AuthorizeHostBuildLaunch API; an offline-valid HMAC alone is not launch authorization. Backend validates the current gate/lease/generation/reservation in a database transaction and returns a one-shot signed permit. Before Docker create, Agent calls Backend ConsumeHostLaunchGrant and receives an idempotent consume receipt; a consumed grant cannot authorize another create. Backend's private command-poll API delivers durable cancellation/deadline commands to Agent. This avoids sharing Backend's HMAC key with the root Host Agent and adds no protobuf/gRPC changes.
3. Every workspace lookup is scoped to (peer worker, executionId, buildAttemptId, generation, workspaceId). A random 128-bit workspaceId is an opaque locator, not a credential. Paths, UID/GID, qgroup identifiers, filesystem identifiers and quota-effective flags are Agent-owned data. Every Worker file-access period is represented by a WorkspaceUseLease bound to the exact SO_PEERCRED PID plus process start time and Worker cgroup; Release closes lease admission and refuses deletion while a lease is active or uncertain.
4. AcquireWorkspace performs an online Backend authorization check for current attempt/generation/gate/lease before allocation. RunBuild requires a one-shot signed launch permit and a successful Backend consume receipt. InspectWorkspace, InspectBuild, ResumeBuild, GetBuildResult, AcknowledgeBuildResult, BeginWorkspaceUse, EndWorkspaceUse and ReleaseWorkspace are scoped by peer identity and the durable workspace owner tuple; Release remains available for cleanup after lease expiry or cancellation, but can only remove that exact recorded workspace after Worker-use, Docker and Btrfs guards pass. A pending cleanup may be inspected/reconciled by the same owner or a separately configured recovery principal, never by an arbitrary Worker.
Host Agent has a separate mTLS service identity and Backend permit-verification public key. Backend's Ed25519 signing private key is never delivered to Worker or Host Agent. Permit signing key IDs are versioned and rotated with overlap for outstanding permit expiry. UDS Inspect and Release are restricted to the recorded owner/attempt and are read/cleanup operations; RunBuild always requires a fresh Backend-signed permit.
Common envelope
Requests are UTF-8 JSON, max 64 KiB, one JSON object, reject duplicate keys, unknown fields, trailing values, invalid UTF-8, NULs, path separators in opaque IDs, and integers outside declared ranges. IDs are UUID strings; generation and event cursors are decimal strings to avoid JSON 64-bit precision loss. Build event streams use bounded NDJSON records with a per-run monotonic sequence. Each output event is journaled before emission. Request deadline is enforced by the Agent; caller timeout or UDS disconnect does not cancel a side effect whose result is unknown.
{
  "apiVersion": 1,
  "requestId": "c9ba8d8e-86a7-4da4-b97b-932d1c503f65",
  "operation": "AcquireWorkspace",
  "executionId": "uuid",
  "buildAttemptId": "uuid",
  "generation": "7",
  "workerBootId": "uuid",
  "lease": {
    "leaseId": "uuid",
    "leaseToken": "version.base64url-mac"
  }
}
requestId is unique for tracing; it is not an authorization token. Lease fields are required only for AcquireWorkspace/RunBuild; Inspect/Release are authorized by the recorded workspace owner tuple so cleanup still works after lease expiry. Idempotency identity is the attempt tuple plus operation and immutable policy digest. One BuildRun is permitted per attempt generation; retrying RunBuild returns its existing run/state and never starts another container. Repeating the same request/policy returns the recorded result. Repeating an attempt with different quota, run-as identity, policy revision or toolchain returns ATTEMPT_CONFLICT. Operation deadlines, retry intervals and long-poll duration are configurable/TBD pending benchmark; the Build operation is bounded by the Parent deadline and fixed host policy. An HTTP client disconnect never implies process termination.
Operations
AcquireWorkspace
Additional request fields:
{
  "quotaPolicy": "build-scratch-v1",
  "requestedLimitBytes": "1073741824",
  "toolchainPolicy": "cpp-gcc14-v1"
}
The policy key resolves to Agent configuration. The Worker cannot select arbitrary UID/GID, host root, qgroup, filesystem, mode, mount flags or effective quota. Agent derives sandbox UID/GID from the allowlisted profile. The quota must be nonzero and within host policy; overflow and unknown policies reject.

Successful response:
{
  "apiVersion": 1,
  "requestId": "c9ba8d8e-86a7-4da4-b97b-932d1c503f65",
  "workspaceId": "base64url-128-bit-random",
  "state": "READY",
  "workerPath": "/run/judge/build-scratch/opaque-id",
  "quota": {"requestedBytes": "1073741824", "effectiveBytes": "1073741824", "usageBytes": "0", "verified": true},
  "policyRevision": "build-scratch-v1",
  "stateVersion": "4"
}
workerPath is the configured Worker namespace path, not an arbitrary host path. Host filesystem path, UUID, inode, qgroup and raw host output are never returned. Before allocation, Agent asks Backend to validate the current lease/gate over mTLS. For Docker Build execution, Worker uses the same workspace ID and attempt tuple with RunBuild; it does not call Docker directly.
InspectWorkspace
Request adds workspaceId. Response includes owner-scoped tuple, lifecycle state, state version, quota verified/effective/observed values, and sanitized container state (NONE, CREATED, RUNNING, STOPPED, REMOVED, UNKNOWN). No host path or raw daemon/Btrfs output is exposed. Inspection is read-only except updating an observation record with a new state version.
ReleaseWorkspace
Request adds workspaceId and releaseReason (BUILD_COMPLETE, BUILD_FAILED, CANCELLED, RECOVERY). Agent persists RELEASING, excludes new containers, verifies/removes any owned stopped container, deletes the exact journal-owned subvolume, and performs exact qgroup cleanup. Response is RELEASED only after all configured deletion and accounting checks are complete. Otherwise it returns a pending/unresolved state while preserving the journal and reservation evidence. Repeating Release is safe and returns current durable state.
BeginWorkspaceUse / EndWorkspaceUse — Worker filesystem access lease
BeginWorkspaceUse request adds workspaceId, purpose (SOURCE_STAGING, ARTIFACT_STAGING, INSPECTION) and the attempt tuple. Agent derives the peer PID/start-time/cgroup from SO_PEERCRED and host /proc; caller-supplied process identity is forbidden. It returns a random workspaceUseLeaseId and expiry/renewal policy. Only one incompatible write lease may be active for a workspace. SOURCE_STAGING is allowed while workspace is READY; ARTIFACT_STAGING is allowed only after BuildRun is RESULT_READY. No Worker workspace-use lease may remain active while Build container writes to the workspace.

EndWorkspaceUse request contains the exact workspaceUseLeaseId and attempt tuple. It is idempotent and must come from the same authenticated peer process identity. Agent persists the end before acknowledging. If the Worker disconnects, Agent does not infer that file access ended; it verifies exact PID plus process start time and Worker cgroup before marking a lease abandoned. Release closes new lease admission and returns WORKSPACE_IN_USE/pending while any lease is active or uncertain.
InspectBuild
Request adds runId and the attempt tuple. Response returns the durable BuildRun state, lastEventSequence, sanitized container state, cancellation state and whether a final result is available. It does not expose host paths, raw Docker inspect data or permit contents.
ResumeBuild
Request adds runId and afterSequence (decimal string). Response is bounded NDJSON: each record contains apiVersion, runId, sequence, eventType and payload. The Agent replays persisted events with sequence > afterSequence, then streams newly committed events. Supported event types are started, stdout, stderr, state and finished. Output bytes are base64 encoded; each chunk and the cumulative output obey the fixed host resource policy. Sequence numbers are strictly increasing per run. A reconnect does not create a new run.
GetBuildResult
Request adds runId. It returns the final payload only after RESULT_READY. If the run is UNRESOLVED, the Agent returns a safe BUILD_RUN_UNRESOLVED response with the current state/version and no fabricated result. A ready response contains the persisted result digest, disposition/failure classification, exit code/signal, bounded stdout/stderr, CPU time, duration and sanitized termination/container evidence. It never returns a host path. Repeated calls return the same result digest and payload.
AcknowledgeBuildResult
Request adds runId, resultDigest and artifactDisposition (STAGED, NOT_REQUIRED, STAGING_FAILED). Agent verifies the digest against the journal and records the acknowledgement. STAGING_FAILED does not permit workspace deletion; the Worker/recovery principal must retain and reconcile the workspace. Acknowledgement is a Worker workflow fact, not proof of Docker or Btrfs cleanup.
RunBuild — constrained Docker lifecycle
This operation is required by D-01 so Worker cannot bypass Agent's create/release lock. It is not Docker API forwarding. Request contains workspaceId, attempt tuple, lease ID/token, fixed toolchainProfile, resourcePolicyId, source relative path and expected SHA-256, and bounded execution deadline. Agent resolves image digest and all security settings from allowlisted host configuration; rejects arbitrary image, command, environment, mount, device, network, capability, host path and Docker flags. Agent obtains a short-lived permit from Backend AuthorizeHostBuildLaunch, verifies it, journals the grant and calls ConsumeHostLaunchGrant before Docker create. It then hashes the source file beneath the workspace, creates a deterministic attempt/generation/grant-labeled container with only that workspace mounted at /workspace, runs/attaches it, monitors cumulative CPU and output bounds, and persists BuildRun events/result before emission. The Agent-generated runId is unique per attempt generation. The artifact remains in the workspace for the existing stager. Worker disconnect does not stop the Build; it reconnects through InspectBuild, ResumeBuild and GetBuildResult. A second RunBuild for the same generation returns the existing run or a conflict; it never starts a replacement container.
CancelBuild
Request contains runId, attempt tuple, cancellationId and a bounded reason enum (USER_STOP, PARENT_DEADLINE, WORKER_ABORT, RECOVERY). It is authenticated by SO_PEERCRED and scoped to the exact recorded owner/run. Agent persists CANCEL_REQUESTED before asking Docker to stop/kill the exact recorded container. Duplicate cancellationId returns the current durable state. Response ACCEPTED means cancellation intent was journaled; it is not termination evidence. Agent independently inspects process/container state, captures final evidence where available, removes the container and emits a terminal finished event. If Docker is unavailable or state is ambiguous, the run becomes UNRESOLVED and workspace/reservation are retained.

The Backend transaction that inserts the grant is the launch-authorization linearization point. The Backend consume transaction is the one-shot execution linearization point. If Stop wins before authorization/consume, launch is denied. If consume wins first, Stop creates a durable cancellation command. Agent journals command receipt before ACK; ACK means accepted, not terminated. Parent remains nonterminal until BE-1.3 settlement rules are satisfied. No existing Worker gRPC/protobuf changes are allowed.

Private Backend control API (not the Worker gRPC/protobuf contract):
- POST /internal/build-hosts/v1/workspace-authorizations: Agent mTLS identity; request includes attempt/job/execution/generation, WorkerID/boot, lease ID/token, quota policy digest and request ID. Backend checks current lease, generation, gate, deadline and reservation transactionally before workspace allocation.
- POST /internal/build-hosts/v1/launch-authorizations: Agent mTLS identity; request includes attempt/job/execution/generation, WorkerID/boot, lease ID/token, workspace ID, immutable policy digest and request ID. Backend validates the current durable lease and gate under transaction, inserts one unique launch grant for the attempt generation, signs a short-lived Ed25519 permit, and returns permit+key ID+expiry.
- POST /internal/build-hosts/v1/launch-authorizations/{grantId}/consume: Agent mTLS identity; request includes the exact permit digest, workspace ID, attempt tuple and unique consume request ID. Backend atomically changes ISSUED to CONSUMED only if gate, lease, generation, host and expiry still match. Duplicate identical consume is idempotent; any different replay is rejected.
- GET /internal/build-hosts/v1/{hostId}/commands?after={cursor}: authenticated Agent long-polls durable cancel/deadline commands. {hostId} must match the mTLS certificate identity, not just the URL. Commands bind attempt/generation/grant. Agent journal-commits receipt before ACK; delivery is at least once and deduplicated by command ID.
- POST /internal/build-hosts/v1/{hostId}/commands/{commandId}/ack: Agent reports durable receipt of the command; {hostId} must match certificate identity. Backend deduplicates. ACK means accepted only.
- POST /internal/build-hosts/v1/{hostId}/commands/{commandId}/settle: Agent reports the exact grant disposition and evidence digest/reference after independent process/container observation. Backend deduplicates and validates the evidence shape; settlement is not inferred from ACK.
Backend persists grants and commands in transactional state/outbox; add an additive persistence migration in the later implementation milestone. Current BuildAttempt.launchGrantedAt is set by Claim in source, so it cannot be silently reinterpreted as a one-shot Host Agent launch grant. Add a distinct durable HostLaunchGrant record and update claim/Stop transaction integration. These are required implementation changes, not completed facts.
Errors
HTTP status carries broad class; JSON carries stable code, safe message, requestId, and durable state/version when known. Never include source text, token, paths, raw shell output, Docker inspect JSON, host usernames or secrets.
Code	Meaning	Retry guidance
UNAUTHORIZED_PEER	UDS peer UID/GID not provisioned	No retry
INVALID_IDENTITY	malformed attempt tuple/generation/boot ID	No retry
LEASE_CAPABILITY_INVALID	Backend rejected lease token/key-version/current attempt	Reclaim through Backend; do not allocate
ATTEMPT_CONFLICT	same attempt requested with different immutable policy	No retry; investigate
QUOTA_UNAVAILABLE	Btrfs/quota status cannot be proved	Retry only after host remediation
QUOTA_INCONSISTENT	quota accounting says inconsistent or rescan incomplete	Keep journal; operator/reconciler action
WORKSPACE_NOT_FOUND	no matching durable owner record	No path adoption
OWNERSHIP_MISMATCH	peer/tuple/workspace mismatch	No retry
DOCKER_STATE_UNKNOWN	daemon/inspect evidence unavailable or ambiguous	Preserve workspace and attempt reservation
CONTAINER_STILL_REFERENCES_WORKSPACE	exact workspace has a live or nonremoved container mount	Continue reconcile; do not delete workspace
QGROUP_CLEANUP_PENDING	subvolume deleted but exact qgroup/accounting cleanup not proven	Retry exact reconciliation only
CLEANUP_UNRESOLVED	ownership/termination/deletion cannot be established	Keep journal/reservation; operator action
BUILD_RUN_EXISTS	this attempt generation already has a BuildRun	Inspect/resume the existing run; never relaunch
BUILD_RESULT_NOT_READY	run has no durable terminal result yet	Resume/inspect; do not create another run
BUILD_RUN_UNRESOLVED	create/termination/result evidence is ambiguous	Preserve run/workspace and reconcile
LAUNCH_GRANT_CONSUMED	one-shot grant has already been consumed	Reconcile exact run; never replay create
CANCEL_ACCEPTED	cancellation intent is durable but termination is not yet verified	Inspect until independent settlement
WORKSPACE_IN_USE	one or more WorkspaceUseLease records remain active/uncertain	End lease or verify exact peer process exit
WORKSPACE_USE_LEASE_MISMATCH	lease belongs to a different peer process/attempt	No retry; investigate identity
REQUEST_TOO_LARGE, INVALID_JSON, UNSUPPORTED_API_VERSION, DEADLINE_EXCEEDED	protocol validation/deadline error	Correct request; timeout outcome may be unknown


Security and compatibility tests
Test real SO_PEERCRED with allowed and denied UIDs/GIDs; reject forged identity fields, cross-worker and cross-attempt workspace IDs, stale generation, invalid/expired lease at Backend, permit replay and duplicate consume, cancellation/launch ordering, Worker disconnect/reconnect, event replay after sequence, result digest stability, active/abandoned WorkspaceUseLease, replay with conflicting policy, duplicate request, traversal payload, symlink replacement, duplicate JSON keys, oversized request and unsupported version. Confirm output events are persisted before emission and safe errors omit host paths/tokens. These are implementation acceptance criteria, not claims of completion.