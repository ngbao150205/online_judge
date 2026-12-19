package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	workerv1 "kltn-worker/gen/judge/worker/v1"
	"kltn-worker/internal/build"
)

const (
	hostAgentAPIVersion = 1
	maxHostAgentResp    = 1 << 20
)

type hostAgentClient struct {
	socketPath string
	workerID   string
	httpClient *http.Client
}

type AcquireWorkspaceRequest struct {
	WorkerBootID        string
	LeaseToken          string
	QuotaPolicy         string
	RequestedLimitBytes string
	ToolchainPolicy     string
}

type AcquireWorkspaceResponse struct {
	WorkspaceID string `json:"workspaceId"`
}

type RunBuildRequest struct {
	WorkerBootID       string
	WorkspaceID        string
	LeaseToken         string
	ToolchainProfile   string
	ResourcePolicyID   string
	SourceRelativePath string
	SourceSHA256       string
	Deadline           string
}

type RunBuildResponse struct {
	RunID string `json:"runId"`
}

type GetBuildResultResponse struct {
	RunID               string `json:"runId"`
	Status              string `json:"status"`
	ResultDigest        string `json:"resultDigest"`
	ArtifactDisposition string `json:"artifactDisposition"`
	FailureCode         string `json:"failureCode,omitempty"`
}

func newHostAgentClient(socketPath, workerID string, timeout time.Duration) (*hostAgentClient, error) {
	socketPath = strings.TrimSpace(socketPath)
	workerID = strings.TrimSpace(workerID)
	if socketPath == "" {
		return nil, errors.New("host agent socket path is required")
	}
	if workerID == "" {
		return nil, errors.New("worker id is required for host agent client")
	}
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	dialer := &net.Dialer{Timeout: timeout}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		},
	}
	return &hostAgentClient{
		socketPath: socketPath,
		workerID:   workerID,
		httpClient: &http.Client{
			Transport: transport,
			Timeout:   timeout,
		},
	}, nil
}

func (c *hostAgentClient) call(ctx context.Context, requestID, operation string, fields map[string]any, out any) error {
	payload := make(map[string]any, len(fields)+4)
	for k, v := range fields {
		payload[k] = v
	}
	payload["apiVersion"] = hostAgentAPIVersion
	payload["requestId"] = requestID
	payload["operation"] = operation
	payload["workerId"] = c.workerID

	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal host agent %s request: %w", operation, err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://host-agent.local/v1/op", bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build host agent %s request: %w", operation, err)
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("host agent %s transport: %w", operation, err)
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, maxHostAgentResp))
	if err != nil {
		return fmt.Errorf("read host agent %s response: %w", operation, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("host agent %s rejected with HTTP %d: %s", operation, resp.StatusCode, strings.TrimSpace(string(respBody)))
	}
	if out != nil && len(bytes.TrimSpace(respBody)) > 0 {
		if err := json.Unmarshal(respBody, out); err != nil {
			return fmt.Errorf("decode host agent %s response: %w", operation, err)
		}
	}
	return nil
}

func (c *hostAgentClient) AcquireWorkspace(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	req AcquireWorkspaceRequest,
) (AcquireWorkspaceResponse, error) {
	fields := map[string]any{
		"executionId":         identity.ExecutionID,
		"buildAttemptId":      identity.BuildAttemptID,
		"generation":          fmt.Sprintf("%d", identity.Generation),
		"workerBootId":        req.WorkerBootID,
		"lease":               req.LeaseToken,
		"quotaPolicy":         req.QuotaPolicy,
		"requestedLimitBytes": req.RequestedLimitBytes,
		"toolchainPolicy":     req.ToolchainPolicy,
	}
	var resp AcquireWorkspaceResponse
	if err := c.call(ctx, requestID, "AcquireWorkspace", fields, &resp); err != nil {
		return AcquireWorkspaceResponse{}, err
	}
	if strings.TrimSpace(resp.WorkspaceID) == "" {
		return AcquireWorkspaceResponse{}, errors.New("host agent AcquireWorkspace returned empty workspaceId")
	}
	return resp, nil
}

func (c *hostAgentClient) RunBuild(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	req RunBuildRequest,
) (RunBuildResponse, error) {
	fields := map[string]any{
		"executionId":        identity.ExecutionID,
		"buildAttemptId":     identity.BuildAttemptID,
		"generation":         fmt.Sprintf("%d", identity.Generation),
		"workerBootId":       req.WorkerBootID,
		"workspaceId":        req.WorkspaceID,
		"lease":              req.LeaseToken,
		"toolchainProfile":   req.ToolchainProfile,
		"resourcePolicyId":   req.ResourcePolicyID,
		"sourceRelativePath": req.SourceRelativePath,
		"sourceSHA256":       req.SourceSHA256,
		"deadline":           req.Deadline,
	}
	var resp RunBuildResponse
	if err := c.call(ctx, requestID, "RunBuild", fields, &resp); err != nil {
		return RunBuildResponse{}, err
	}
	if strings.TrimSpace(resp.RunID) == "" {
		return RunBuildResponse{}, errors.New("host agent RunBuild returned empty runId")
	}
	return resp, nil
}

func (c *hostAgentClient) GetBuildResult(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	workspaceID, runID string,
) (GetBuildResultResponse, error) {
	fields := map[string]any{
		"executionId":    identity.ExecutionID,
		"buildAttemptId": identity.BuildAttemptID,
		"generation":     fmt.Sprintf("%d", identity.Generation),
		"workspaceId":    workspaceID,
		"runId":          runID,
	}
	var resp GetBuildResultResponse
	if err := c.call(ctx, requestID, "GetBuildResult", fields, &resp); err != nil {
		return GetBuildResultResponse{}, err
	}
	return resp, nil
}

func (c *hostAgentClient) ReleaseWorkspace(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	workspaceID, releaseReason string,
) error {
	fields := map[string]any{
		"executionId":    identity.ExecutionID,
		"buildAttemptId": identity.BuildAttemptID,
		"generation":     fmt.Sprintf("%d", identity.Generation),
		"workspaceId":    workspaceID,
		"releaseReason":  releaseReason,
	}
	return c.call(ctx, requestID, "ReleaseWorkspace", fields, nil)
}

func (c *hostAgentClient) CancelBuild(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	workspaceID, runID, cancellationID, reason string,
) error {
	fields := map[string]any{
		"executionId":    identity.ExecutionID,
		"buildAttemptId": identity.BuildAttemptID,
		"generation":     fmt.Sprintf("%d", identity.Generation),
		"workspaceId":    workspaceID,
		"runId":          runID,
		"cancellationId": cancellationID,
		"reason":         reason,
	}
	return c.call(ctx, requestID, "CancelBuild", fields, nil)
}

func buildBackendInput(attempt attemptParams, resp *workerv1.BuildInputResponse) build.BackendBuildInput {
	return build.BackendBuildInput{
		Source:          resp.GetSource(),
		ExpectedSHA256:  resp.GetExpectedSha256(),
		Language:        resp.GetLanguage(),
		ImmutableConfig: resp.GetImmutableConfig(),
		ClaimedAttempt: build.AttemptIdentity{
			ExecutionID:    attempt.executionID,
			BuildJobID:     attempt.buildJobID,
			BuildAttemptID: attempt.attemptID,
			Generation:     attempt.generation,
		},
		ClaimedProfile: attempt.targetProfile,
	}
}
