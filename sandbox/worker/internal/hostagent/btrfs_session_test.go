package hostagent

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type fakeScratchProvider struct {
	mu           sync.Mutex
	workerRoot   string
	daemonRoot   string
	acquireErr   error
	releaseErr   error
	acquireCalls int
	releaseCalls int
	lastIdentity string
	lastUID      uint32
	lastGID      uint32
	lastLimit    uint64
	lastReleased build.ScratchWorkspace
}

func (f *fakeScratchProvider) Acquire(_ context.Context, identity string, uid, gid uint32, limitBytes uint64) (build.ScratchWorkspace, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.acquireCalls++
	f.lastIdentity = identity
	f.lastUID = uid
	f.lastGID = gid
	f.lastLimit = limitBytes
	if f.acquireErr != nil {
		return build.ScratchWorkspace{}, f.acquireErr
	}
	sub := "deadbeef-subvol"
	return build.ScratchWorkspace{
		Path:                filepath.Join(f.daemonRoot, sub),
		WorkerPath:          filepath.Join(f.workerRoot, sub),
		OwnerIdentity:       identity,
		AccessUID:           uid,
		AccessGID:           gid,
		QuotaEnforced:       true,
		EffectiveLimitBytes: limitBytes,
		QgroupIdentity:      "0/257",
		ObservedUsageBytes:  4096,
	}, nil
}

func (f *fakeScratchProvider) Release(_ context.Context, ws build.ScratchWorkspace) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.releaseCalls++
	f.lastReleased = ws
	return f.releaseErr
}

type capturingBuildExecutor struct {
	lastInput build.Input
}

func (c *capturingBuildExecutor) RunBuild(_ context.Context, input build.Input) build.SandboxResult {
	c.lastInput = input
	exit := 0
	return build.SandboxResult{
		StagedArtifact:    &trackingStagedArtifact{metadata: build.StagedArtifactMetadata{Kind: "EXECUTABLE", SizeBytes: 4}},
		Evidence:          build.TerminationEvidence{ProcessStarted: true, ProcessExited: true, TerminationObserved: true, ProcessGroupGone: true, ExitCode: &exit},
		ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
	}
}

func TestBuildSessionStoreWithBtrfsScratchProvider(t *testing.T) {
	const (
		execID       = "11111111-1111-4111-8111-111111111111"
		jobID        = "66666666-6666-4666-8666-666666666666"
		attID        = "22222222-2222-4222-8222-222222222222"
		bootID       = "33333333-3333-4333-8333-333333333333"
		leaseID      = "44444444-4444-4444-8444-444444444444"
		authID       = "77777777-7777-4777-8777-777777777777"
		wsID         = "88888888-8888-4888-8888-888888888888"
		grantID      = "99999999-9999-4999-8999-999999999999"
		shaHex       = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		policyDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	)
	leaseToken := "v1." + strings.Repeat("a", 43)

	workerRoot := "/mnt/btrfs-agent/workspaces"
	daemonRoot := "/mnt/btrfs-daemon/workspaces"
	scratch := &fakeScratchProvider{workerRoot: workerRoot, daemonRoot: daemonRoot}
	exec := &capturingBuildExecutor{}
	backend := &fakeControlBackend{
		authResp: WorkspaceAuthorizationResponse{
			AuthorizationID: authID, Decision: "AUTHORIZED", WorkspaceID: wsID, Usable: true,
		},
		issueResp: LaunchGrantIssuanceResponse{
			GrantID: grantID, CurrentUsability: "USABLE", Permit: LaunchPermitV2{DigestHex: policyDigest},
		},
	}

	var seenLocalPath string
	store, err := NewBuildSessionStore(BuildSessionConfig{
		Runner:           exec,
		ScratchProvider:  scratch,
		BackendAuth:      backend,
		FencingEpoch:     func() string { return "1" },
		ResourcePolicyID: "default-v1",
		PolicyDigest:     policyDigest,
		ResolveWithWorkspace: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest, hostWorkspacePath string) (build.Input, error) {
			seenLocalPath = hostWorkspacePath
			return build.Input{ExecutionID: req.ExecutionID, BuildAttemptID: req.BuildAttemptID, WorkspaceID: req.WorkspaceID}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore: %v", err)
	}

	acqBody, _ := json.Marshal(AcquireWorkspaceRequest{
		APIVersion: 1, RequestID: "c0000000-0000-4000-8000-000000000001", Operation: "AcquireWorkspace",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildJobID: jobID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: leaseToken},
		QuotaPolicy: "default", RequestedLimitBytes: "1048576", ToolchainPolicy: "linux-amd64-cpp-gcc14",
	})

	// Root peer (uid=0) must fail closed before calling Backend AuthorizeWorkspace or ScratchProvider.Acquire.
	rootPeer := AuthenticatedPeer{workerID: "worker-build-1", uid: 0, gid: 1001}
	if _, err := store.AcquireWorkspaceHandler()(context.Background(), rootPeer, RequestEnvelope{}, acqBody); err == nil {
		t.Fatalf("expected root peer to be rejected")
	}
	if len(backend.calls) != 0 || scratch.acquireCalls != 0 {
		t.Fatalf("root peer must fail before backend/scratch calls: backend=%v scratch=%d", backend.calls, scratch.acquireCalls)
	}

	peer := AuthenticatedPeer{workerID: "worker-build-1", uid: 1001, gid: 1002}
	acqRes, err := store.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody)
	if err != nil {
		t.Fatalf("AcquireWorkspace: %v", err)
	}
	data := acqRes.Data.(map[string]any)
	wantWorkerPath := filepath.Join(workerRoot, "deadbeef-subvol")
	wantDaemonPath := filepath.Join(daemonRoot, "deadbeef-subvol")
	if data["workerPath"].(string) != wantWorkerPath {
		t.Fatalf("workerPath = %q, want %q", data["workerPath"], wantWorkerPath)
	}
	quota := data["quota"].(map[string]any)
	if quota["verified"] != true || quota["effectiveBytes"] != "1048576" || quota["usageBytes"] != "4096" || quota["qgroupIdentity"] != "0/257" {
		t.Fatalf("unexpected quota response: %+v", quota)
	}
	if scratch.lastUID != 1001 || scratch.lastGID != 1002 || scratch.lastLimit != 1048576 || scratch.acquireCalls != 1 {
		t.Fatalf("unexpected scratch acquire args: uid=%d gid=%d limit=%d calls=%d", scratch.lastUID, scratch.lastGID, scratch.lastLimit, scratch.acquireCalls)
	}

	// Idempotent replay must not re-acquire a subvolume.
	if _, err := store.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody); err != nil {
		t.Fatalf("AcquireWorkspace replay: %v", err)
	}
	if scratch.acquireCalls != 1 {
		t.Fatalf("replay triggered duplicate scratch acquire: %d", scratch.acquireCalls)
	}

	// RunBuild receives localPath in resolver and daemonPath in build.Input.WorkspacePath.
	runBody, _ := json.Marshal(RunBuildRequest{
		APIVersion: 1, RequestID: "c0000000-0000-4000-8000-000000000002", Operation: "RunBuild",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildJobID: jobID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, WorkspaceID: wsID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: leaseToken},
		ToolchainProfile: "linux-amd64-cpp-gcc14", ResourcePolicyID: "default-v1",
		SourceRelativePath: "main.cpp", SourceSHA256: shaHex,
		Deadline: time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
	})
	if _, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody); err != nil {
		t.Fatalf("RunBuild: %v", err)
	}
	if seenLocalPath != wantWorkerPath {
		t.Fatalf("resolver hostWorkspacePath = %q, want %q", seenLocalPath, wantWorkerPath)
	}
	if exec.lastInput.WorkspacePath != wantDaemonPath {
		t.Fatalf("build.Input.WorkspacePath = %q, want %q", exec.lastInput.WorkspacePath, wantDaemonPath)
	}
	if exec.lastInput.ProcessUID != 1001 || exec.lastInput.ProcessGID != 1002 {
		t.Fatalf("build.Input ProcessUID:GID = %d:%d, want 1001:1002", exec.lastInput.ProcessUID, exec.lastInput.ProcessGID)
	}
	if !exec.lastInput.WorkspaceQuotaEnforced || exec.lastInput.WorkspaceQuotaLimitBytes != 1048576 ||
		exec.lastInput.WorkspaceQuotaUsageBytes != 4096 || exec.lastInput.WorkspaceQgroupID != "0/257" {
		t.Fatalf("build.Input quota evidence = enforced:%v limit:%d qgroup:%q", exec.lastInput.WorkspaceQuotaEnforced, exec.lastInput.WorkspaceQuotaLimitBytes, exec.lastInput.WorkspaceQgroupID)
	}

	// ReleaseWorkspace delegates to ScratchProvider.Release with the exact acquired ScratchWorkspace.
	relBody, _ := json.Marshal(ReleaseWorkspaceRequest{
		APIVersion: 1, RequestID: "c0000000-0000-4000-8000-000000000003", Operation: "ReleaseWorkspace",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID, ReleaseReason: "COMPLETED",
	})
	if _, err := store.ReleaseWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, relBody); err != nil {
		t.Fatalf("ReleaseWorkspace: %v", err)
	}
	if scratch.releaseCalls != 1 || scratch.lastReleased.Path != wantDaemonPath || scratch.lastReleased.QgroupIdentity != "0/257" {
		t.Fatalf("unexpected scratch release: calls=%d ws=%+v", scratch.releaseCalls, scratch.lastReleased)
	}

	// Failed Release keeps workspace in RELEASING (fail closed).
	failScratch := &fakeScratchProvider{workerRoot: workerRoot, daemonRoot: daemonRoot, releaseErr: errors.New("qgroup busy")}
	failStore, err := NewBuildSessionStore(BuildSessionConfig{
		Runner:          exec,
		ScratchProvider: failScratch,
		ResolveWithWorkspace: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, _ RunBuildRequest, _ string) (build.Input, error) {
			return build.Input{}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore failStore: %v", err)
	}
	acqRes2, err := failStore.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody)
	if err != nil {
		t.Fatalf("failStore AcquireWorkspace: %v", err)
	}
	wsID2 := acqRes2.Data.(map[string]any)["workspaceId"].(string)
	relBody2, _ := json.Marshal(ReleaseWorkspaceRequest{
		APIVersion: 1, RequestID: "c0000000-0000-4000-8000-000000000004", Operation: "ReleaseWorkspace",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID2, ReleaseReason: "COMPLETED",
	})
	if _, err := failStore.ReleaseWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, relBody2); err == nil {
		t.Fatalf("expected ReleaseWorkspace to fail when ScratchProvider.Release fails")
	}
	if _, err := failStore.ReleaseWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, relBody2); err == nil {
		t.Fatalf("expected second ReleaseWorkspace call to stay blocked in RELEASING")
	}
}
