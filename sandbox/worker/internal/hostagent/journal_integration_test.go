package hostagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type fakeJournalRunner struct {
	fn func(ctx context.Context, input build.Input) build.SandboxResult
}

func (f fakeJournalRunner) RunBuild(ctx context.Context, input build.Input) build.SandboxResult {
	return f.fn(ctx, input)
}

type fakeCleaner struct {
	removed []string
	err     error
}

func (c *fakeCleaner) EnsureContainerAbsent(_ context.Context, containerID string) error {
	if c.err != nil {
		return c.err
	}
	c.removed = append(c.removed, containerID)
	return nil
}

type fakeScratch struct {
	released []string
	err      error
}

func (s *fakeScratch) Acquire(_ context.Context, _ string, uid, gid uint32, limit uint64) (build.ScratchWorkspace, error) {
	return build.ScratchWorkspace{
		Path:                "/tmp/fake-daemon",
		WorkerPath:          "/tmp/fake-worker",
		AccessUID:           uid,
		AccessGID:           gid,
		QuotaEnforced:       true,
		EffectiveLimitBytes: limit,
		QgroupIdentity:      "0/270",
	}, nil
}

func (s *fakeScratch) Release(_ context.Context, ws build.ScratchWorkspace) error {
	if s.err != nil {
		return s.err
	}
	s.released = append(s.released, ws.QgroupIdentity)
	return nil
}

func TestSessionStoreJournalLifecycleAndPreLaunchRetry(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	wsRoot := filepath.Join(t.TempDir(), "ws")
	if err := os.MkdirAll(wsRoot, 0o700); err != nil {
		t.Fatalf("mkdir wsRoot: %v", err)
	}

	failResolve := true
	store, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot: wsRoot,
		Journal:       j,
		Runner: fakeJournalRunner{fn: func(_ context.Context, _ build.Input) build.SandboxResult {
			exit := 0
			return build.SandboxResult{
				StagedArtifact:    &trackingStagedArtifact{metadata: build.StagedArtifactMetadata{Kind: "EXECUTABLE", SizeBytes: 4}},
				Evidence:          build.TerminationEvidence{ProcessStarted: true, ProcessExited: true, TerminationObserved: true, ProcessGroupGone: true, ExitCode: &exit},
				ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
			}
		}},
		ResolveWithWorkspace: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest, _ string) (build.Input, error) {
			if failResolve {
				return build.Input{}, errors.New("bad source")
			}
			return build.Input{ExecutionID: req.ExecutionID, BuildAttemptID: req.BuildAttemptID, Generation: 1, WorkspaceID: req.WorkspaceID}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore: %v", err)
	}

	peer := AuthenticatedPeer{pid: 123, uid: 1000, gid: 1000, workerID: "build-worker-01", stableHostIdentity: "build-host-01", pool: "BUILD"}
	execID := "11111111-1111-4111-8111-111111111111"
	jobID := "22222222-2222-4222-8222-222222222222"
	attID := "33333333-3333-4333-8333-333333333333"
	bootID := "44444444-4444-4444-8444-444444444444"
	leaseID := "55555555-5555-4555-8555-555555555555"
	leaseTok := "v1." + strings.Repeat("A", 43)
	sha := strings.Repeat("b", 64)
	mustJSON := func(v any) []byte { b, _ := json.Marshal(v); return b }

	acqRes, err := store.AcquireWorkspaceHandler()(ctx, peer, RequestEnvelope{}, mustJSON(map[string]any{
		"apiVersion": 1, "requestId": "req-1", "operation": "AcquireWorkspace", "workerId": peer.WorkerID(),
		"executionId": execID, "buildJobId": jobID, "buildAttemptId": attID, "generation": "1",
		"workerBootId": bootID, "lease": map[string]any{"leaseId": leaseID, "leaseToken": leaseTok},
		"quotaPolicy": "DIR", "requestedLimitBytes": "1024", "toolchainPolicy": "linux-arm64-cpp-gcc14",
	}))
	if err != nil {
		t.Fatalf("AcquireWorkspace: %v", err)
	}
	acqData, ok := acqRes.Data.(map[string]any)
	if !ok {
		t.Fatalf("expected map response for AcquireWorkspace, got %T", acqRes.Data)
	}
	if acqData["stateVersion"] != "1" {
		t.Fatalf("expected wire stateVersion=1, got %v", acqData["stateVersion"])
	}
	wsID := acqData["workspaceId"].(string)

	// First RunBuild fails during resolve -> journal records ABORTED; retry must succeed via partial unique index.
	runBody := mustJSON(map[string]any{
		"apiVersion": 1, "requestId": "req-2", "operation": "RunBuild", "workerId": peer.WorkerID(),
		"executionId": execID, "buildJobId": jobID, "buildAttemptId": attID, "generation": "1",
		"workerBootId": bootID, "workspaceId": wsID, "lease": map[string]any{"leaseId": leaseID, "leaseToken": leaseTok},
		"toolchainProfile": "linux-arm64-cpp-gcc14", "resourcePolicyId": "default",
		"sourceRelativePath": "main.cpp", "sourceSHA256": sha,
		"deadline": time.Now().UTC().Add(time.Minute).Format(time.RFC3339),
	})
	if _, err := store.RunBuildHandler()(ctx, peer, RequestEnvelope{}, runBody); err == nil {
		t.Fatalf("expected first RunBuild resolve error")
	}
	failResolve = false
	runRes, err := store.RunBuildHandler()(ctx, peer, RequestEnvelope{}, runBody)
	runData, ok := runRes.Data.(map[string]any)
	if err != nil || runRes.StatusCode != http.StatusOK || !ok || runData["state"] != "SUCCEEDED" {
		t.Fatalf("expected retry RunBuild SUCCEEDED, got res=%+v err=%v", runRes, err)
	}
	if store.IsWorkspaceReleased(ctx, wsID) {
		t.Fatalf("workspace must not report released before ReleaseWorkspace")
	}

	if _, err := store.ReleaseWorkspaceHandler()(ctx, peer, RequestEnvelope{}, mustJSON(map[string]any{
		"apiVersion": 1, "requestId": "req-3", "operation": "ReleaseWorkspace", "workerId": peer.WorkerID(),
		"executionId": execID, "buildAttemptId": attID, "generation": "1",
		"workspaceId": wsID, "releaseReason": "BUILD_COMPLETE",
	})); err != nil {
		t.Fatalf("ReleaseWorkspace: %v", err)
	}
	if !store.IsWorkspaceReleased(ctx, wsID) {
		t.Fatalf("expected durable released workspace")
	}
	if err := j.TryMarkReconciliationReady(ctx); err != nil {
		t.Fatalf("expected clean journal ready after release: %v", err)
	}
}

type stubCommandClient struct {
	cmds      []HostAgentCommand
	acks      int
	reports   []string
	pollAfter []string
}

func (c *stubCommandClient) PollCommands(_ context.Context, req CommandsPollRequest) (CommandsPollResponse, error) {
	c.pollAfter = append(c.pollAfter, req.AfterCursor)
	return CommandsPollResponse{Commands: c.cmds, NextCursor: "5"}, nil
}
func (c *stubCommandClient) AckCommand(_ context.Context, _ string, _ CommandAckRequest) (CommandAckResponse, error) {
	c.acks++
	return CommandAckResponse{Status: "ACKNOWLEDGED"}, nil
}
func (c *stubCommandClient) ReportCommandSettlement(_ context.Context, id string, _ CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	c.reports = append(c.reports, id)
	return CommandSettlementReportResponse{Status: "SETTLEMENT_REPORTED"}, nil
}

func TestCommandLoopResumesFromExecutionDoneWithoutRerun(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	digest := strings.Repeat("c", 64)
	cmd := HostAgentCommand{
		CommandID: "cmd-resume-1", CommandCursor: "5", CommandType: CommandTypeCancelBuild,
		ExecutionID: "exec-1", BuildJobID: "job-1", BuildAttemptID: "att-1",
		Generation: "1", GrantID: "grant-1", CancellationID: "cancel-1",
	}
	if err := j.RecordCommand(ctx, JournalCommand{
		CommandID: cmd.CommandID, CommandCursor: cmd.CommandCursor, CommandType: cmd.CommandType,
		ExecutionID: cmd.ExecutionID, BuildJobID: cmd.BuildJobID, BuildAttemptID: cmd.BuildAttemptID,
		Generation: cmd.Generation, GrantID: cmd.GrantID, CancellationID: cmd.CancellationID,
		State: CommandStateExecutionDone, EvidenceDigestHex: digest, EvidenceReference: "run:r1",
		ResourceCleanupVerified: true,
	}); err != nil {
		t.Fatalf("seed EXECUTION_DONE: %v", err)
	}

	client := &stubCommandClient{cmds: []HostAgentCommand{cmd}}
	handlerCalled := false
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client: client, FencingEpoch: "1", Journal: j,
		Handler: func(_ context.Context, _ HostAgentCommand) (SettlementEvidence, error) {
			handlerCalled = true
			return SettlementEvidence{}, errors.New("must not rerun handler")
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}
	if _, err := loop.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce: %v", err)
	}
	if handlerCalled || client.acks != 0 || len(client.reports) != 1 {
		t.Fatalf("unexpected resume behavior: handler=%v acks=%d reports=%v", handlerCalled, client.acks, client.reports)
	}
	got, err := j.GetCommand(ctx, cmd.CommandID)
	if err != nil || got.State != CommandStateSettlementReported || !got.ResourceCleanupVerified {
		t.Fatalf("expected SETTLEMENT_REPORTED with cleanup verified, got %+v err=%v", got, err)
	}
	if cur, err := j.LastCommandCursor(ctx); err != nil || cur != "5" {
		t.Fatalf("expected persisted cursor 5, got %q err=%v", cur, err)
	}
}

func TestCommandLoopRerunsExecutionDoneWhenCleanupUnverified(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	digest := strings.Repeat("d", 64)
	cmd := HostAgentCommand{
		CommandID: "cmd-rerun-1", CommandCursor: "6", CommandType: CommandTypeCancelBuild,
		ExecutionID: "exec-1", BuildJobID: "job-1", BuildAttemptID: "att-1",
		Generation: "1", GrantID: "grant-1", CancellationID: "cancel-rerun-1",
	}
	if err := j.RecordCommand(ctx, JournalCommand{
		CommandID: cmd.CommandID, CommandCursor: cmd.CommandCursor, CommandType: cmd.CommandType,
		ExecutionID: cmd.ExecutionID, BuildJobID: cmd.BuildJobID, BuildAttemptID: cmd.BuildAttemptID,
		Generation: cmd.Generation, GrantID: cmd.GrantID, CancellationID: cmd.CancellationID,
		State: CommandStateExecutionDone, EvidenceDigestHex: digest, EvidenceReference: "run:r2",
		ResourceCleanupVerified: false,
	}); err != nil {
		t.Fatalf("seed EXECUTION_DONE unverified: %v", err)
	}

	client := &stubCommandClient{cmds: []HostAgentCommand{cmd}}
	handlerCalled := false
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client: client, FencingEpoch: "1", Journal: j,
		Handler: func(_ context.Context, _ HostAgentCommand) (SettlementEvidence, error) {
			handlerCalled = true
			return SettlementEvidence{DigestHex: digest, Reference: "run:r2", ResourceCleanupVerified: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}
	if _, err := loop.RunOnce(ctx); err != nil {
		t.Fatalf("RunOnce: %v", err)
	}
	if !handlerCalled || client.acks != 0 || len(client.reports) != 1 {
		t.Fatalf("expected rerun without re-ack: handler=%v acks=%d reports=%v", handlerCalled, client.acks, client.reports)
	}
	got, err := j.GetCommand(ctx, cmd.CommandID)
	if err != nil || got.State != CommandStateSettlementReported || !got.ResourceCleanupVerified {
		t.Fatalf("expected SETTLEMENT_REPORTED with cleanup verified, got %+v err=%v", got, err)
	}
}

func TestReconcileStartupFailClosedAndBootstrapGate(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(newTestJournalDir(t), "state.db")
	j, err := OpenJournal(ctx, JournalConfig{Path: dbPath, StableHostIdentity: "build-host-01"})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	if err := j.UpsertWorkspace(ctx, JournalWorkspace{
		WorkspaceID: "ws-crash", WorkerID: "build-worker-01", ExecutionID: "exec-1",
		BuildJobID: "job-1", BuildAttemptID: "att-1", Generation: "1", WorkerBootID: "boot-1",
		LocalPath: "/mnt/btrfs/ws-crash", DaemonPath: "/mnt/btrfs/ws-crash",
		AccessUID: 1000, AccessGID: 1000, EffectiveLimitBytes: 268435456, QuotaEnforced: true,
		QuotaPolicy: "BTRFS_QGROUP", ScratchQgroup: "0/270", State: WorkspaceStateUnresolved, StateVersion: 2,
	}); err != nil {
		t.Fatalf("seed ws: %v", err)
	}
	if err := j.UpsertRun(ctx, JournalRun{
		RunID: "run-crash", WorkspaceID: "ws-crash", WorkerID: "build-worker-01",
		ExecutionID: "exec-1", BuildAttemptID: "att-1", Generation: "1",
		ContainerID: "build-att-1-g1", State: RunStateUnresolved,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}

	// Still blocked without cleaner/scratch.
	if _, err := ReconcileStartup(ctx, j, ReconcileConfig{}); !errors.Is(err, ErrReconciliationPending) {
		t.Fatalf("expected ErrReconciliationPending without cleaner, got %v", err)
	}
	id := testIdentity(t, "build-host-01")
	lc, err := NewControlLifecycle(ControlLifecycleConfig{
		Client: &fakeControlClient{}, Identity: id, ExpectedFencingEpoch: "0",
		ReconciliationReady: true, Journal: j,
	})
	if err != nil {
		t.Fatalf("NewControlLifecycle: %v", err)
	}
	if _, err := lc.Bootstrap(ctx); !errors.Is(err, ErrReconciliationPending) {
		t.Fatalf("expected Bootstrap blocked by journal, got %v", err)
	}

	// With cleaner + scratch provider, reconciliation succeeds and unlocks readiness.
	cleaner := &fakeCleaner{}
	scratch := &fakeScratch{}
	if _, err := ReconcileStartup(ctx, j, ReconcileConfig{ContainerCleaner: cleaner, ScratchProvider: scratch}); err != nil {
		t.Fatalf("ReconcileStartup clean: %v", err)
	}
	if len(cleaner.removed) != 1 || len(scratch.released) != 1 {
		t.Fatalf("expected cleaner & scratch invoked once, got cleaner=%v scratch=%v", cleaner.removed, scratch.released)
	}
	if ready, err := j.ReconciliationReady(ctx); err != nil || !ready {
		t.Fatalf("expected reconciliationReady=true after reconcile, got ready=%v err=%v", ready, err)
	}
}

type fakeControlClient struct{ stubCommandClient }

func (f *fakeControlClient) Register(context.Context, string) (HostAgentRegistrationResponse, error) {
	return HostAgentRegistrationResponse{}, errors.New("should not call Register")
}
func (f *fakeControlClient) Activate(context.Context, string, string, bool) (HostAgentActivationResponse, error) {
	return HostAgentActivationResponse{}, errors.New("should not call Activate")
}
func (f *fakeControlClient) Heartbeat(context.Context, string, string) (HostAgentHeartbeatResponse, error) {
	return HostAgentHeartbeatResponse{}, errors.New("should not call Heartbeat")
}

type basicFakeContainerdClient struct{}

func (basicFakeContainerdClient) EnsureImage(context.Context, string) error { return nil }
func (basicFakeContainerdClient) CreateContainer(context.Context, build.OCISpec, string, string) error {
	return nil
}
func (basicFakeContainerdClient) RunTask(context.Context, string, build.ContainerdTaskLimits) (build.ContainerdTaskResult, error) {
	return build.ContainerdTaskResult{}, nil
}
func (basicFakeContainerdClient) KillTask(context.Context, string) error        { return nil }
func (basicFakeContainerdClient) DeleteContainer(context.Context, string) error { return nil }

type ensurerFakeContainerdClient struct {
	basicFakeContainerdClient
	removed []string
}

func (c *ensurerFakeContainerdClient) EnsureContainerAbsent(_ context.Context, id string) error {
	c.removed = append(c.removed, id)
	return nil
}

func TestBuildRunnerEnsureContainerAbsentFailClosed(t *testing.T) {
	ctx := context.Background()
	wsRoot := t.TempDir()
	basicRunner, err := NewBuildRunner(ctx, BuildRunnerConfig{
		SocketPath:    "/run/containerd/containerd.sock",
		Namespace:     "kltn-build",
		WorkspaceRoot: wsRoot,
		Client:        basicFakeContainerdClient{},
	})
	if err != nil {
		t.Fatalf("NewBuildRunner basic: %v", err)
	}
	if err := basicRunner.EnsureContainerAbsent(ctx, "build-1-g1"); err == nil {
		t.Fatalf("expected fail-closed error without ContainerAbsentEnsurer")
	}

	fake := &ensurerFakeContainerdClient{}
	ensurerRunner, err := NewBuildRunner(ctx, BuildRunnerConfig{
		SocketPath:    "/run/containerd/containerd.sock",
		Namespace:     "kltn-build",
		WorkspaceRoot: wsRoot,
		Client:        fake,
	})
	if err != nil {
		t.Fatalf("NewBuildRunner ensurer: %v", err)
	}
	if err := ensurerRunner.EnsureContainerAbsent(ctx, "build-2-g1"); err != nil {
		t.Fatalf("EnsureContainerAbsent: %v", err)
	}
	if len(fake.removed) != 1 || fake.removed[0] != "build-2-g1" {
		t.Fatalf("unexpected removed list: %v", fake.removed)
	}
}
