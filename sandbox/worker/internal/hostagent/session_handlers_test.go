package hostagent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type sessionFakeExecutor struct {
	result build.SandboxResult
}

func (f *sessionFakeExecutor) RunBuild(_ context.Context, _ build.Input) build.SandboxResult {
	return f.result
}

type sessionBlockingExecutor struct {
	started      chan struct{}
	release      chan struct{}
	ignoreCancel bool
	result       build.SandboxResult
}

func (b *sessionBlockingExecutor) RunBuild(ctx context.Context, _ build.Input) build.SandboxResult {
	close(b.started)
	if b.ignoreCancel {
		<-b.release
		return b.result
	}
	select {
	case <-ctx.Done():
	case <-b.release:
	}
	return b.result
}

func TestBuildSessionLifecycleAndGuards(t *testing.T) {
	wsRoot := t.TempDir()
	exitZero := 0
	stagedArt := &trackingStagedArtifact{metadata: build.StagedArtifactMetadata{Kind: "EXECUTABLE", SizeBytes: 4}}
	exec := &sessionFakeExecutor{
		result: build.SandboxResult{
			StagedArtifact: stagedArt,
			Evidence: build.TerminationEvidence{
				ProcessStarted:      true,
				ProcessExited:       true,
				TerminationObserved: true,
				ProcessGroupGone:    true,
				ExitCode:            &exitZero,
			},
			ContainerEvidence: build.ContainerEvidence{
				Created: true, Started: true, Removed: true,
			},
		},
	}

	store, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot: wsRoot,
		Runner:        exec,
		Resolve: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
			return build.Input{
				ExecutionID:    req.ExecutionID,
				BuildAttemptID: req.BuildAttemptID,
				Profile:        req.ToolchainProfile,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore: %v", err)
	}

	const (
		execID   = "11111111-1111-4111-8111-111111111111"
		attID    = "22222222-2222-4222-8222-222222222222"
		bootID   = "33333333-3333-4333-8333-333333333333"
		leaseID  = "44444444-4444-4444-8444-444444444444"
		cancelID = "55555555-5555-4555-8555-555555555555"
		shaHex   = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	)
	peer := AuthenticatedPeer{}
	ctx := context.Background()

	acqBody, _ := json.Marshal(AcquireWorkspaceRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000001", Operation: "AcquireWorkspace",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID:        bootID,
		Lease:               WorkspaceLease{LeaseID: leaseID, LeaseToken: "v1.token"},
		QuotaPolicy:         "default",
		RequestedLimitBytes: "1048576",
		ToolchainPolicy:     "linux-amd64-cpp-gcc14",
	})
	acqRes, err := store.AcquireWorkspaceHandler()(ctx, peer, RequestEnvelope{}, acqBody)
	if err != nil {
		t.Fatalf("AcquireWorkspace: %v", err)
	}
	wsID := acqRes.Data.(map[string]any)["workspaceId"].(string)

	beginBody, _ := json.Marshal(BeginWorkspaceUseRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000002", Operation: "BeginWorkspaceUse",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID, Purpose: "SOURCE_STAGING",
	})
	beginRes, err := store.BeginWorkspaceUseHandler()(ctx, peer, RequestEnvelope{}, beginBody)
	if err != nil {
		t.Fatalf("BeginWorkspaceUse: %v", err)
	}
	useLeaseID := beginRes.Data.(map[string]any)["workspaceUseLeaseId"].(string)

	runBody, _ := json.Marshal(RunBuildRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000003", Operation: "RunBuild",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, WorkspaceID: wsID,
		Lease:              WorkspaceLease{LeaseID: leaseID, LeaseToken: "v1.token"},
		ToolchainProfile:   "linux-amd64-cpp-gcc14",
		ResourcePolicyID:   "v1",
		SourceRelativePath: "main.cpp",
		SourceSHA256:       shaHex,
		Deadline:           time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
	})
	if _, err := store.RunBuildHandler()(ctx, peer, RequestEnvelope{}, runBody); err == nil {
		t.Fatalf("expected active write lease to block RunBuild")
	}

	endBody, _ := json.Marshal(EndWorkspaceUseRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000004", Operation: "EndWorkspaceUse",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID, WorkspaceUseLeaseID: useLeaseID,
	})
	if _, err := store.EndWorkspaceUseHandler()(ctx, peer, RequestEnvelope{}, endBody); err != nil {
		t.Fatalf("EndWorkspaceUse: %v", err)
	}

	runRes, err := store.RunBuildHandler()(ctx, peer, RequestEnvelope{}, runBody)
	if err != nil {
		t.Fatalf("RunBuild: %v", err)
	}
	if !stagedArt.closed {
		t.Fatal("RunBuildHandler must close StagedArtifact before returning")
	}
	runID := runRes.Data.(map[string]any)["runId"].(string)

	replayRes, err := store.RunBuildHandler()(ctx, peer, RequestEnvelope{}, runBody)
	if err != nil || replayRes.Data.(map[string]any)["runId"].(string) != runID {
		t.Fatalf("RunBuild replay mismatch: %#v err=%v", replayRes, err)
	}

	getBody, _ := json.Marshal(GetBuildResultRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000005", Operation: "GetBuildResult",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID, RunID: runID,
	})
	getRes, err := store.GetBuildResultHandler()(ctx, peer, RequestEnvelope{}, getBody)
	if err != nil {
		t.Fatalf("GetBuildResult: %v", err)
	}
	if got := getRes.Data.(runResultPayload); got.Status != "SUCCEEDED" || got.ArtifactDisposition != "STAGED" || len(got.ResultDigest) != 64 {
		t.Fatalf("unexpected GetBuildResult payload: %#v", got)
	}

	cancelBody, _ := json.Marshal(CancelBuildRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000006", Operation: "CancelBuild",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID, RunID: runID, CancellationID: cancelID, Reason: "WORKER_ABORT",
	})
	if _, err := store.CancelBuildHandler()(ctx, peer, RequestEnvelope{}, cancelBody); err != nil {
		t.Fatalf("CancelBuild: %v", err)
	}

	relBody, _ := json.Marshal(ReleaseWorkspaceRequest{
		APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000007", Operation: "ReleaseWorkspace",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkspaceID: wsID, ReleaseReason: "BUILD_COMPLETE",
	})
	if _, err := store.ReleaseWorkspaceHandler()(ctx, peer, RequestEnvelope{}, relBody); err != nil {
		t.Fatalf("ReleaseWorkspace: %v", err)
	}
	if _, err := os.Stat(filepath.Join(wsRoot, wsID)); !os.IsNotExist(err) {
		t.Fatalf("expected workspace directory removed, stat err=%v", err)
	}
}

func TestCancelRunByAttemptWaitsIdempotentlyAndFailsClosed(t *testing.T) {
	const (
		execID   = "11111111-1111-4111-8111-111111111111"
		attID    = "22222222-2222-4222-8222-222222222222"
		bootID   = "33333333-3333-4333-8333-333333333333"
		leaseID  = "44444444-4444-4444-8444-444444444444"
		cancelID = "55555555-5555-4555-8555-555555555555"
		shaHex   = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	)

	newStore := func(exec BuildExecutor) *BuildSessionStore {
		t.Helper()
		store, err := NewBuildSessionStore(BuildSessionConfig{
			WorkspaceRoot: t.TempDir(),
			Runner:        exec,
			Resolve: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
				return build.Input{ExecutionID: req.ExecutionID, BuildAttemptID: req.BuildAttemptID, Profile: req.ToolchainProfile}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewBuildSessionStore: %v", err)
		}
		return store
	}

	startRun := func(store *BuildSessionStore, started <-chan struct{}) <-chan error {
		t.Helper()
		acqBody, _ := json.Marshal(AcquireWorkspaceRequest{
			APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000011", Operation: "AcquireWorkspace",
			ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
			WorkerBootID: bootID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: "v1.token"},
			QuotaPolicy: "default", RequestedLimitBytes: "1048576", ToolchainPolicy: "linux-amd64-cpp-gcc14",
		})
		acqRes, err := store.AcquireWorkspaceHandler()(context.Background(), AuthenticatedPeer{}, RequestEnvelope{}, acqBody)
		if err != nil {
			t.Fatalf("AcquireWorkspace: %v", err)
		}
		wsID := acqRes.Data.(map[string]any)["workspaceId"].(string)

		runBody, _ := json.Marshal(RunBuildRequest{
			APIVersion: 1, RequestID: "a0000000-0000-4000-8000-000000000012", Operation: "RunBuild",
			ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
			WorkerBootID: bootID, WorkspaceID: wsID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: "v1.token"},
			ToolchainProfile: "linux-amd64-cpp-gcc14", ResourcePolicyID: "v1",
			SourceRelativePath: "main.cpp", SourceSHA256: shaHex,
			Deadline: time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
		})
		done := make(chan error, 1)
		go func() {
			_, err := store.RunBuildHandler()(context.Background(), AuthenticatedPeer{}, RequestEnvelope{}, runBody)
			done <- err
		}()
		<-started
		return done
	}

	execOK := &sessionBlockingExecutor{
		started: make(chan struct{}),
		release: make(chan struct{}),
		result: build.SandboxResult{
			Evidence:          build.TerminationEvidence{TerminationObserved: true},
			ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
		},
	}
	storeOK := newStore(execOK)
	runDone := startRun(storeOK, execOK.started)

	first, err := storeOK.CancelRunByAttempt(context.Background(), execID, attID, 1, cancelID)
	if err != nil || !first.Found || !first.Observed || first.Status != "CANCELLED" || len(first.DigestHex) != 64 {
		t.Fatalf("first CancelRunByAttempt = (%+v, %v), want observed CANCELLED", first, err)
	}
	if err := <-runDone; err != nil {
		t.Fatalf("RunBuild err = %v", err)
	}
	second, err := storeOK.CancelRunByAttempt(context.Background(), execID, attID, 1, cancelID)
	if err != nil || second != first {
		t.Fatalf("idempotent CancelRunByAttempt = (%+v, %v), want %+v", second, err, first)
	}

	execUncertain := &sessionBlockingExecutor{
		started: make(chan struct{}),
		release: make(chan struct{}),
		result: build.SandboxResult{
			Evidence:          build.TerminationEvidence{TerminationObserved: false},
			ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: false},
		},
	}
	storeUncertain := newStore(execUncertain)
	runDone2 := startRun(storeUncertain, execUncertain.started)
	got, err := storeUncertain.CancelRunByAttempt(context.Background(), execID, attID, 1, cancelID)
	if err != nil || !got.Found || got.Observed || got.Status != "UNRESOLVED" {
		t.Fatalf("uncertain CancelRunByAttempt = (%+v, %v), want UNRESOLVED Observed=false", got, err)
	}
	<-runDone2

	execHung := &sessionBlockingExecutor{
		started:      make(chan struct{}),
		release:      make(chan struct{}),
		ignoreCancel: true,
	}
	storeHung := newStore(execHung)
	runDone3 := startRun(storeHung, execHung.started)

	waitCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	gotHung, err := storeHung.CancelRunByAttempt(waitCtx, execID, attID, 1, cancelID)
	if !errors.Is(err, context.DeadlineExceeded) || !gotHung.Found || gotHung.Observed || gotHung.Status != "RUNNING" {
		t.Fatalf("hung CancelRunByAttempt = (%+v, %v), want RUNNING Observed=false DeadlineExceeded", gotHung, err)
	}
	close(execHung.release)
	<-runDone3

	missing, err := storeHung.CancelRunByAttempt(context.Background(), execID, attID, 99, cancelID)
	if err != nil || missing.Found || missing.Status != "NOT_FOUND" {
		t.Fatalf("missing CancelRunByAttempt = (%+v, %v), want NOT_FOUND", missing, err)
	}
}

func TestClassifySandboxResultTreatsUnverifiedProcessGroupAsUnresolved(t *testing.T) {
	res := build.SandboxResult{
		InfrastructureErrorCode: "BUILD_PROCESS_TERMINATION_UNVERIFIED",
		Evidence: build.TerminationEvidence{
			ProcessStarted: true, ProcessExited: true, TerminationObserved: true,
			ProcessGroupGone: false,
		},
		ContainerEvidence: build.ContainerEvidence{Started: true, Removed: false},
	}
	status, failureCode, _, _ := classifySandboxResult(nil, res)
	if status != "UNRESOLVED" || failureCode != "BUILD_PROCESS_TERMINATION_UNVERIFIED" {
		t.Fatalf("got status=%q failure=%q, want UNRESOLVED / BUILD_PROCESS_TERMINATION_UNVERIFIED", status, failureCode)
	}
}

func TestClassifySandboxResultPreservesBuildConfigurationFailure(t *testing.T) {
	res := build.SandboxResult{ConfigurationErrorCode: "BUILD_TOOLCHAIN_PROFILE_NOT_FOUND"}
	status, failureCode, _, _ := classifySandboxResult(nil, res)
	if status != "SYSTEM_ERROR" || failureCode != "BUILD_TOOLCHAIN_PROFILE_NOT_FOUND" {
		t.Fatalf("got status=%q failure=%q", status, failureCode)
	}
}
