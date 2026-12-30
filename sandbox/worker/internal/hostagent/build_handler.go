package hostagent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	"kltn-worker/internal/build"
)

// WorkspaceLease mirrors the validated lease object in protocol.go.
type WorkspaceLease struct {
	LeaseID    string `json:"leaseId"`
	LeaseToken string `json:"leaseToken"`
}

// RunBuildRequest mirrors the validated JSON fields declared for the RunBuild
// operation in protocol.go (including envelope fields so strict decoding succeeds).
type RunBuildRequest struct {
	APIVersion         int             `json:"apiVersion"`
	RequestID          string          `json:"requestId"`
	Operation          string          `json:"operation"`
	WorkerID           string          `json:"workerId"`
	ExecutionID        string          `json:"executionId"`
	BuildJobID         string          `json:"buildJobId,omitempty"`
	BuildAttemptID     string          `json:"buildAttemptId"`
	Generation         string          `json:"generation"`
	WorkerBootID       string          `json:"workerBootId"`
	WorkspaceID        string          `json:"workspaceId"`
	Lease              WorkspaceLease  `json:"lease"`
	BuildInputVersion  int             `json:"buildInputVersion"`
	Language           string          `json:"language"`
	ImmutableConfig    json.RawMessage `json:"immutableConfig"`
	ToolchainProfile   string          `json:"toolchainProfile"`
	ResourcePolicyID   string          `json:"resourcePolicyId"`
	SourceRelativePath string          `json:"sourceRelativePath"`
	SourceSHA256       string          `json:"sourceSHA256"`
	Deadline           string          `json:"deadline"`
}

// BuildExecutor is implemented by *BuildRunner and allows injecting fakes in tests.
type BuildExecutor interface {
	RunBuild(ctx context.Context, input build.Input) build.SandboxResult
}

// BuildInputResolver resolves and validates host-side source bytes and immutable build input
// from a validated RunBuild request.
type BuildInputResolver func(ctx context.Context, peer AuthenticatedPeer, env RequestEnvelope, req RunBuildRequest) (build.Input, error)

// NewRunBuildHandler adapts BuildExecutor to the Host Agent OperationHandler
// contract while enforcing the request deadline on the detached context.
func NewRunBuildHandler(runner BuildExecutor, resolve BuildInputResolver) OperationHandler {
	return func(ctx context.Context, peer AuthenticatedPeer, env RequestEnvelope, body []byte) (OperationResult, error) {
		if runner == nil || resolve == nil {
			return OperationResult{}, ErrInvalidConfiguration
		}

		req, err := DecodeRequest[RunBuildRequest](body)
		if err != nil {
			return OperationResult{}, err
		}

		deadline, err := time.Parse(time.RFC3339Nano, req.Deadline)
		if err != nil {
			return OperationResult{}, fmt.Errorf("%w: invalid deadline", ErrProtocolRequest)
		}
		if !deadline.After(time.Now().UTC()) {
			return OperationResult{}, fmt.Errorf("%w: deadline already expired", ErrProtocolRequest)
		}

		runCtx, cancel := context.WithDeadline(ctx, deadline)
		defer cancel()

		input, err := resolve(runCtx, peer, env, req)
		if err != nil {
			return OperationResult{}, err
		}
		if input.DeadlineAt.IsZero() {
			input.DeadlineAt = deadline
		}

		result := runner.RunBuild(runCtx, input)
		if result.StagedArtifact != nil {
			defer func() {
				_ = result.StagedArtifact.Close()
			}()
		}
		return OperationResult{
			StatusCode: http.StatusOK,
			Data:       result,
		}, nil
	}
}

// NewDefaultBuildHTTPHandler builds an http.Handler backed by NewProtocolHandler
// with only the RunBuild operation registered.
func NewDefaultBuildHTTPHandler(runner BuildExecutor, resolve BuildInputResolver) http.Handler {
	return NewProtocolHandler(map[string]OperationHandler{
		"RunBuild": NewRunBuildHandler(runner, resolve),
	})
}
