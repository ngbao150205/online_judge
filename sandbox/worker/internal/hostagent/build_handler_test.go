package hostagent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type fakeBuildExecutor struct {
	gotCtx   context.Context
	gotInput build.Input
	result   build.SandboxResult
}

func (f *fakeBuildExecutor) RunBuild(ctx context.Context, input build.Input) build.SandboxResult {
	f.gotCtx = ctx
	f.gotInput = input
	return f.result
}

func TestNewRunBuildHandlerSuccess(t *testing.T) {
	deadline := time.Now().UTC().Add(30 * time.Second).Truncate(time.Millisecond)
	exec := &fakeBuildExecutor{
		result: build.SandboxResult{
			CompilerRejected: false,
			BuildTimeoutCode: "",
			ContainerEvidence: build.ContainerEvidence{
				Created: true,
				Started: true,
				Removed: true,
			},
		},
	}

	handler := NewRunBuildHandler(exec, func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
		return build.Input{
			ExecutionID:    req.ExecutionID,
			BuildAttemptID: req.BuildAttemptID,
			Profile:        req.ToolchainProfile,
		}, nil
	})

	payload, err := json.Marshal(RunBuildRequest{
		ExecutionID:        "exec-1",
		BuildAttemptID:     "att-1",
		Generation:         "1",
		WorkerBootID:       "11111111-1111-1111-1111-111111111111",
		WorkspaceID:        "ws-1",
		Lease:              WorkspaceLease{LeaseID: "44444444-4444-4444-8444-444444444444", LeaseToken: "lease.token"},
		ToolchainProfile:   "cpp-17",
		ResourcePolicyID:   "default",
		SourceRelativePath: "main.cpp",
		SourceSHA256:       "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Deadline:           deadline.Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}

	res, err := handler(context.Background(), AuthenticatedPeer{}, RequestEnvelope{
		APIVersion: 1,
		RequestID:  "req-1",
		Operation:  "RunBuild",
	}, payload)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", res.StatusCode, http.StatusOK)
	}
	gotResult, ok := res.Data.(build.SandboxResult)
	if !ok || gotResult.CompilerRejected || !gotResult.ContainerEvidence.Created || !gotResult.ContainerEvidence.Started || !gotResult.ContainerEvidence.Removed {
		t.Fatalf("unexpected result: %#v", res.Data)
	}
	if exec.gotInput.ExecutionID != "exec-1" || !exec.gotInput.DeadlineAt.Equal(deadline) {
		t.Fatalf("unexpected input: %#v", exec.gotInput)
	}
	gotDeadline, hasDeadline := exec.gotCtx.Deadline()
	if !hasDeadline || !gotDeadline.Equal(deadline) {
		t.Fatalf("context deadline = (%v, %v), want %v", gotDeadline, hasDeadline, deadline)
	}
}

func TestNewRunBuildHandlerInvalidDeadlineAndResolverError(t *testing.T) {
	exec := &fakeBuildExecutor{}
	handler := NewRunBuildHandler(exec, func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, _ RunBuildRequest) (build.Input, error) {
		return build.Input{}, errors.New("boom")
	})

	badDeadline, _ := json.Marshal(RunBuildRequest{Deadline: "not-a-time"})
	if _, err := handler(context.Background(), AuthenticatedPeer{}, RequestEnvelope{}, badDeadline); err == nil {
		t.Fatalf("expected error for invalid deadline")
	}

	validDeadline, _ := json.Marshal(RunBuildRequest{Deadline: time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)})
	if _, err := handler(context.Background(), AuthenticatedPeer{}, RequestEnvelope{}, validDeadline); err == nil {
		t.Fatalf("expected error from resolver")
	}
}
