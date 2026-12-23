package hostagent

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type prelaunchCountingExecutor struct {
	calls atomic.Int64
}

func (e *prelaunchCountingExecutor) RunBuild(_ context.Context, _ build.Input) build.SandboxResult {
	e.calls.Add(1)
	return build.SandboxResult{
		Evidence:          build.TerminationEvidence{ProcessExited: true, TerminationObserved: true},
		ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
	}
}

func TestPreLaunchCancelPreventsRunnerExecution(t *testing.T) {
	const (
		execID   = "11111111-1111-4111-8111-111111111111"
		attID    = "22222222-2222-4222-8222-222222222222"
		bootID   = "33333333-3333-4333-8333-333333333333"
		leaseID  = "44444444-4444-4444-8444-444444444444"
		cancelID = "55555555-5555-4555-8555-555555555555"
		shaHex   = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	)

	exec := &prelaunchCountingExecutor{}
	enteredResolve := make(chan struct{})

	store, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot: t.TempDir(),
		Runner:        exec,
		ResolveWithWorkspace: func(ctx context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest, _ string) (build.Input, error) {
			close(enteredResolve)
			timer := time.NewTimer(3 * time.Second)
			defer timer.Stop()
			select {
			case <-ctx.Done():
				return build.Input{}, ctx.Err()
			case <-timer.C:
				return build.Input{}, context.DeadlineExceeded
			}
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore: %v", err)
	}

	peer := AuthenticatedPeer{}
	ctx := context.Background()
	acqBody, _ := json.Marshal(AcquireWorkspaceRequest{
		APIVersion: 1, RequestID: "d0000000-0000-4000-8000-000000000001", Operation: "AcquireWorkspace",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: "v1.token"},
		QuotaPolicy: "default", RequestedLimitBytes: "1048576", ToolchainPolicy: "linux-amd64-cpp-gcc14",
	})
	acqRes, err := store.AcquireWorkspaceHandler()(ctx, peer, RequestEnvelope{}, acqBody)
	if err != nil {
		t.Fatalf("AcquireWorkspace: %v", err)
	}
	wsID := acqRes.Data.(map[string]any)["workspaceId"].(string)

	runBody, _ := json.Marshal(RunBuildRequest{
		APIVersion: 1, RequestID: "d0000000-0000-4000-8000-000000000002", Operation: "RunBuild",
		ExecutionID: execID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, WorkspaceID: wsID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: "v1.token"},
		ToolchainProfile: "linux-amd64-cpp-gcc14", ResourcePolicyID: "v1",
		SourceRelativePath: "main.cpp", SourceSHA256: shaHex,
		Deadline: time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
	})

	type runOutcome struct {
		res OperationResult
		err error
	}
	runResCh := make(chan runOutcome, 1)
	go func() {
		res, err := store.RunBuildHandler()(ctx, peer, RequestEnvelope{}, runBody)
		runResCh <- runOutcome{res: res, err: err}
	}()

	<-enteredResolve

	cancelCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	settled, err := store.CancelRunByAttempt(cancelCtx, execID, attID, 1, cancelID)
	if err != nil {
		t.Fatalf("CancelRunByAttempt: %v", err)
	}
	if !settled.Found || !settled.Observed || settled.Status != "CANCELLED" || len(settled.DigestHex) != 64 {
		t.Fatalf("unexpected settlement: %+v", settled)
	}

	replay, err := store.CancelRunByAttempt(cancelCtx, execID, attID, 1, cancelID)
	if err != nil || replay.RunID != settled.RunID || replay.DigestHex != settled.DigestHex || replay.Status != "CANCELLED" {
		t.Fatalf("replay settlement mismatch: %+v err=%v", replay, err)
	}

	runOut := <-runResCh
	if runOut.err != nil {
		t.Fatalf("RunBuild err = %v", runOut.err)
	}
	data := runOut.res.Data.(map[string]any)
	if data["state"] != "CANCELLED" || data["artifactDisposition"] != "NOT_REQUIRED" || data["resultDigest"] != settled.DigestHex {
		t.Fatalf("unexpected RunBuild payload: %#v", data)
	}
	if gotCalls := exec.calls.Load(); gotCalls != 0 {
		t.Fatalf("expected runner not to execute after pre-launch cancel, got %d calls", gotCalls)
	}

	store.mu.Lock()
	wsState := store.workspaces[wsID].state
	store.mu.Unlock()
	if wsState != "RESULT_READY" {
		t.Fatalf("expected workspace state RESULT_READY, got %q", wsState)
	}
}
