package hostagent

import (
	"context"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type grantHookBackend struct {
	*fakeControlBackend
	onIssue      func(ctx context.Context)
	onConsume    func(ctx context.Context)
	consumeCalls atomic.Int64
}

func (b *grantHookBackend) IssueLaunchGrant(ctx context.Context, req LaunchGrantIssuanceRequest) (LaunchGrantIssuanceResponse, error) {
	resp, err := b.fakeControlBackend.IssueLaunchGrant(ctx, req)
	if b.onIssue != nil {
		b.onIssue(ctx)
	}
	return resp, err
}

func (b *grantHookBackend) ConsumeLaunchGrant(ctx context.Context, grantID string, req LaunchGrantConsumptionRequest) (LaunchGrantConsumptionResponse, error) {
	b.consumeCalls.Add(1)
	if b.onConsume != nil {
		b.onConsume(ctx)
	}
	return b.fakeControlBackend.ConsumeLaunchGrant(ctx, grantID, req)
}

func newGrantRaceFixture(t *testing.T, hook *grantHookBackend) (*BuildSessionStore, *prelaunchCountingExecutor, string, []byte, string, string, string) {
	t.Helper()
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

	hook.fakeControlBackend = &fakeControlBackend{
		authResp: WorkspaceAuthorizationResponse{
			AuthorizationID: authID,
			Decision:        "AUTHORIZED",
			WorkspaceID:     wsID,
			Usable:          true,
		},
		issueResp: LaunchGrantIssuanceResponse{
			GrantID:          grantID,
			CurrentUsability: "USABLE",
			Permit:           LaunchPermitV2{DigestHex: policyDigest},
		},
	}

	exec := &prelaunchCountingExecutor{}
	store, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot:    t.TempDir(),
		Runner:           exec,
		BackendAuth:      hook,
		FencingEpoch:     func() string { return "3" },
		ResourcePolicyID: "default-v1",
		PolicyDigest:     policyDigest,
		Resolve: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
			return build.Input{ExecutionID: req.ExecutionID, BuildAttemptID: req.BuildAttemptID, Profile: req.ToolchainProfile}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore: %v", err)
	}

	peer := AuthenticatedPeer{workerID: "worker-build-1"}
	acqBody, _ := json.Marshal(AcquireWorkspaceRequest{
		APIVersion: 1, RequestID: "e0000000-0000-4000-8000-000000000001", Operation: "AcquireWorkspace",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildJobID: jobID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: leaseToken},
		QuotaPolicy: "default", RequestedLimitBytes: "1048576", ToolchainPolicy: "linux-amd64-cpp-gcc14",
	})
	if _, err := store.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody); err != nil {
		t.Fatalf("AcquireWorkspace: %v", err)
	}

	runBody, _ := json.Marshal(RunBuildRequest{
		APIVersion: 1, RequestID: "e0000000-0000-4000-8000-000000000002", Operation: "RunBuild",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildJobID: jobID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, WorkspaceID: wsID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: leaseToken},
		ToolchainProfile: "linux-amd64-cpp-gcc14", ResourcePolicyID: "default-v1",
		SourceRelativePath: "main.cpp", SourceSHA256: shaHex,
		Deadline: time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
	})
	return store, exec, wsID, runBody, execID, attID, "55555555-5555-4555-8555-555555555555"
}

func TestCancelBetweenIssueAndConsumeSkipsConsumeAndLaunch(t *testing.T) {
	enteredIssue := make(chan struct{})
	hook := &grantHookBackend{
		onIssue: func(ctx context.Context) {
			close(enteredIssue)
			timer := time.NewTimer(5 * time.Second)
			defer timer.Stop()
			select {
			case <-ctx.Done():
			case <-timer.C:
				t.Errorf("timed out waiting for cancel between IssueLaunchGrant and ConsumeLaunchGrant")
			}
		},
	}
	store, exec, wsID, runBody, execID, attID, cancelID := newGrantRaceFixture(t, hook)
	peer := AuthenticatedPeer{workerID: "worker-build-1"}

	type runOutcome struct {
		res OperationResult
		err error
	}
	runCh := make(chan runOutcome, 1)
	go func() {
		res, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody)
		runCh <- runOutcome{res: res, err: err}
	}()

	<-enteredIssue
	cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	settled, err := store.CancelRunByAttempt(cancelCtx, execID, attID, 1, cancelID)
	if err != nil {
		t.Fatalf("CancelRunByAttempt: %v", err)
	}
	if !settled.Found || !settled.Observed || settled.Status != "CANCELLED" || len(settled.DigestHex) != 64 {
		t.Fatalf("unexpected settlement: %+v", settled)
	}

	out := <-runCh
	if out.err != nil {
		t.Fatalf("RunBuild err = %v", out.err)
	}
	if got := hook.consumeCalls.Load(); got != 0 {
		t.Fatalf("expected ConsumeLaunchGrant not called after cancel, got %d", got)
	}
	if got := exec.calls.Load(); got != 0 {
		t.Fatalf("expected runner not called after cancel, got %d", got)
	}
	store.mu.Lock()
	wsState := store.workspaces[wsID].state
	store.mu.Unlock()
	if wsState != "RESULT_READY" {
		t.Fatalf("expected workspace state RESULT_READY, got %q", wsState)
	}
}

func TestCancelAfterConsumePreventsLaunchAndLocksWorkspace(t *testing.T) {
	enteredConsume := make(chan struct{})
	hook := &grantHookBackend{
		onConsume: func(ctx context.Context) {
			close(enteredConsume)
			timer := time.NewTimer(5 * time.Second)
			defer timer.Stop()
			select {
			case <-ctx.Done():
			case <-timer.C:
				t.Errorf("timed out waiting for cancel during ConsumeLaunchGrant")
			}
		},
	}
	store, exec, wsID, runBody, execID, attID, cancelID := newGrantRaceFixture(t, hook)
	peer := AuthenticatedPeer{workerID: "worker-build-1"}

	type runOutcome struct {
		res OperationResult
		err error
	}
	runCh := make(chan runOutcome, 1)
	go func() {
		res, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody)
		runCh <- runOutcome{res: res, err: err}
	}()

	<-enteredConsume
	cancelCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	settled, err := store.CancelRunByAttempt(cancelCtx, execID, attID, 1, cancelID)
	if err != nil {
		t.Fatalf("CancelRunByAttempt: %v", err)
	}
	if !settled.Found || !settled.Observed || settled.Status != "CANCELLED" || len(settled.DigestHex) != 64 {
		t.Fatalf("unexpected settlement: %+v", settled)
	}

	out := <-runCh
	if out.err != nil {
		t.Fatalf("RunBuild err = %v", out.err)
	}
	if got := hook.consumeCalls.Load(); got != 1 {
		t.Fatalf("expected ConsumeLaunchGrant called once, got %d", got)
	}
	if got := exec.calls.Load(); got != 0 {
		t.Fatalf("expected runner not called after post-consume cancel, got %d", got)
	}
	store.mu.Lock()
	wsState := store.workspaces[wsID].state
	store.mu.Unlock()
	if wsState != "RESULT_READY" {
		t.Fatalf("expected workspace state RESULT_READY, got %q", wsState)
	}

	replay, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody)
	if err != nil {
		t.Fatalf("RunBuild replay err = %v", err)
	}
	data := replay.Data.(map[string]any)
	if data["idempotentReplay"] != true || data["state"] != "CANCELLED" || data["resultDigest"] != settled.DigestHex {
		t.Fatalf("unexpected RunBuild replay payload: %#v (settled digest=%s)", data, settled.DigestHex)
	}
	if got := exec.calls.Load(); got != 0 {
		t.Fatalf("expected runner not called on replay, got %d", got)
	}
}
