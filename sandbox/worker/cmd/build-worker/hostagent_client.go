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
	"kltn-worker/internal/hostagent"
)

const (
	hostAgentAPIVersion = 1
	hostAgentPath       = "/v1"
	maxHostAgentResp    = 1 << 20
)

type hostAgentClient struct {
	socketPath string
	workerID   string
	httpClient *http.Client
}

type hostAgentResponseEnvelope struct {
	APIVersion int             `json:"apiVersion"`
	RequestID  string          `json:"requestId"`
	Data       json.RawMessage `json:"data"`
}

type AcquireWorkspaceRequest struct {
	WorkerBootID        string
	LeaseID             string
	LeaseToken          string
	QuotaPolicy         string
	RequestedLimitBytes string
	ToolchainPolicy     string
}

type AcquireWorkspaceResponse struct {
	WorkspaceID string                 `json:"workspaceId"`
	WorkerPath  string                 `json:"workerPath,omitempty"`
	Quota       workspaceQuotaEvidence `json:"quota"`
}

type BeginWorkspaceUseResponse struct {
	WorkspaceUseLeaseID string `json:"workspaceUseLeaseId"`
	Purpose             string `json:"purpose,omitempty"`
}

type RunBuildRequest struct {
	WorkerBootID       string
	WorkspaceID        string
	LeaseID            string
	LeaseToken         string
	Language           string
	ImmutableConfig    json.RawMessage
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
		timeout = 150 * time.Second
	}
	dialTimeout := timeout
	if dialTimeout > 10*time.Second {
		dialTimeout = 10 * time.Second
	}
	dialer := &net.Dialer{Timeout: dialTimeout}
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

func leaseObject(leaseID, leaseToken string) (map[string]string, error) {
	leaseID = strings.TrimSpace(leaseID)
	leaseToken = strings.TrimSpace(leaseToken)
	if leaseID == "" || leaseToken == "" {
		return nil, errors.New("host agent request requires both leaseId and leaseToken")
	}
	return map[string]string{
		"leaseId":    leaseID,
		"leaseToken": leaseToken,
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

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://host-agent.local"+hostAgentPath, bytes.NewReader(body))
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

	trimmed := bytes.TrimSpace(respBody)
	if len(trimmed) == 0 {
		if out != nil {
			return fmt.Errorf("host agent %s returned empty response body", operation)
		}
		return nil
	}

	var env hostAgentResponseEnvelope
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return fmt.Errorf("decode host agent %s envelope: %w", operation, err)
	}
	if env.APIVersion != hostAgentAPIVersion {
		return fmt.Errorf("host agent %s returned unsupported apiVersion %d", operation, env.APIVersion)
	}
	if env.RequestID != requestID {
		return fmt.Errorf("host agent %s requestId mismatch: got %q want %q", operation, env.RequestID, requestID)
	}

	if out != nil {
		data := bytes.TrimSpace(env.Data)
		if len(data) == 0 || bytes.Equal(data, []byte("null")) {
			return fmt.Errorf("host agent %s returned empty data payload", operation)
		}
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("decode host agent %s response data: %w", operation, err)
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
	lease, err := leaseObject(req.LeaseID, req.LeaseToken)
	if err != nil {
		return AcquireWorkspaceResponse{}, fmt.Errorf("AcquireWorkspace: %w", err)
	}
	fields := map[string]any{
		"executionId":         identity.ExecutionID,
		"buildAttemptId":      identity.BuildAttemptID,
		"generation":          fmt.Sprintf("%d", identity.Generation),
		"workerBootId":        req.WorkerBootID,
		"lease":               lease,
		"quotaPolicy":         req.QuotaPolicy,
		"requestedLimitBytes": req.RequestedLimitBytes,
		"toolchainPolicy":     req.ToolchainPolicy,
	}
	if identity.BuildJobID != "" {
		fields["buildJobId"] = identity.BuildJobID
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

func (c *hostAgentClient) BeginWorkspaceUse(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	workspaceID, purpose string,
) (BeginWorkspaceUseResponse, error) {
	fields := map[string]any{
		"executionId":    identity.ExecutionID,
		"buildAttemptId": identity.BuildAttemptID,
		"generation":     fmt.Sprintf("%d", identity.Generation),
		"workspaceId":    workspaceID,
		"purpose":        purpose,
	}
	var resp BeginWorkspaceUseResponse
	if err := c.call(ctx, requestID, "BeginWorkspaceUse", fields, &resp); err != nil {
		return BeginWorkspaceUseResponse{}, err
	}
	if strings.TrimSpace(resp.WorkspaceUseLeaseID) == "" {
		return BeginWorkspaceUseResponse{}, errors.New("host agent BeginWorkspaceUse returned empty workspaceUseLeaseId")
	}
	return resp, nil
}

func (c *hostAgentClient) EndWorkspaceUse(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	workspaceID, workspaceUseLeaseID string,
) error {
	fields := map[string]any{
		"executionId":         identity.ExecutionID,
		"buildAttemptId":      identity.BuildAttemptID,
		"generation":          fmt.Sprintf("%d", identity.Generation),
		"workspaceId":         workspaceID,
		"workspaceUseLeaseId": workspaceUseLeaseID,
	}
	return c.call(ctx, requestID, "EndWorkspaceUse", fields, nil)
}

func (c *hostAgentClient) RunBuild(
	ctx context.Context,
	requestID string,
	identity build.AttemptIdentity,
	req RunBuildRequest,
) (RunBuildResponse, error) {
	lease, err := leaseObject(req.LeaseID, req.LeaseToken)
	if err != nil {
		return RunBuildResponse{}, fmt.Errorf("RunBuild: %w", err)
	}
	if strings.TrimSpace(identity.BuildJobID) == "" {
		return RunBuildResponse{}, errors.New("RunBuild: buildJobId is required")
	}
	if strings.TrimSpace(req.Language) == "" || len(req.ImmutableConfig) == 0 ||
		len(req.ImmutableConfig) > hostagent.MaxImmutableConfigBytes || !json.Valid(req.ImmutableConfig) ||
		bytes.TrimSpace(req.ImmutableConfig)[0] != '{' {
		return RunBuildResponse{}, errors.New("RunBuild: language and valid immutableConfig object are required")
	}
	fields := map[string]any{
		"executionId":        identity.ExecutionID,
		"buildJobId":         identity.BuildJobID,
		"buildAttemptId":     identity.BuildAttemptID,
		"generation":         fmt.Sprintf("%d", identity.Generation),
		"workerBootId":       req.WorkerBootID,
		"workspaceId":        req.WorkspaceID,
		"lease":              lease,
		"buildInputVersion":  hostagent.RunBuildInputContractVersion,
		"language":           req.Language,
		"immutableConfig":    json.RawMessage(bytes.Clone(req.ImmutableConfig)),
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
