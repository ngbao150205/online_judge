package hostagent

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const maxBackendControlResponseBytes = 64 << 10

type BackendControlError struct {
	HTTPStatus int
	Code       string
}

func (e *BackendControlError) Error() string { return fmt.Sprintf("HOST_AGENT_BACKEND_%s", e.Code) }

type BackendControlClient struct {
	baseURL      *url.URL
	client       *http.Client
	identity     AgentIdentity
	permitV2Keys map[string]ed25519.PublicKey
}

// SetPermitV2VerificationKeys installs the separately provisioned JHLP/2
// verification ring. It does not alter the JHLP/1 verifier or keys.
func (c *BackendControlClient) SetPermitV2VerificationKeys(keys map[string]ed25519.PublicKey) error {
	if c == nil || len(keys) == 0 {
		return ErrInvalidConfiguration
	}
	ring := make(map[string]ed25519.PublicKey, len(keys))
	for keyID, key := range keys {
		if !jhlp2KeyID.MatchString(keyID) || len(key) != ed25519.PublicKeySize {
			return ErrInvalidConfiguration
		}
		copyKey := append(ed25519.PublicKey(nil), key...)
		ring[keyID] = copyKey
	}
	c.permitV2Keys = ring
	return nil
}

func NewBackendControlClient(baseURL string, files BackendTLSFiles, identity AgentIdentity, timeout time.Duration) (*BackendControlClient, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil || parsed.Hostname() == "" || !strings.EqualFold(parsed.Hostname(), files.BackendServerName) {
		return nil, ErrInvalidConfiguration
	}
	tlsConfig, err := LoadBackendTLSConfig(files)
	if err != nil {
		return nil, err
	}
	return newBackendControlClient(baseURL, tlsConfig, identity, timeout)
}

func newBackendControlClient(baseURL string, tlsConfig *tls.Config, identity AgentIdentity, timeout time.Duration) (*BackendControlClient, error) {
	parsed, err := url.Parse(baseURL)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" || parsed.Path != "" {
		return nil, ErrInvalidConfiguration
	}
	if tlsConfig == nil || tlsConfig.MinVersion < tls.VersionTLS13 || tlsConfig.InsecureSkipVerify || timeout < time.Second || timeout > time.Minute ||
		!validStableHostIdentity(identity.StableHostIdentity()) || !uuidPattern.MatchString(identity.InstanceIdentity()) || !uuidPattern.MatchString(identity.BootIdentity()) {
		return nil, ErrInvalidConfiguration
	}
	return &BackendControlClient{baseURL: parsed, client: &http.Client{
		Transport: &http.Transport{TLSClientConfig: tlsConfig.Clone(), ForceAttemptHTTP2: true},
		Timeout:   timeout,
		// A redirect could move a privileged mTLS request, including a lease token,
		// to another endpoint. Return the 3xx response to the caller instead.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, identity: identity}, nil
}

type HostAgentRegistrationResponse struct {
	AgentInstanceID string `json:"agentInstanceId"`
	HostBootID      string `json:"hostBootId"`
	State           string `json:"state"`
	Activated       bool   `json:"activated"`
}

type HostAgentActivationResponse struct {
	AgentInstanceID string `json:"agentInstanceId"`
	HostBootID      string `json:"hostBootId"`
	FencingEpoch    string `json:"fencingEpoch"`
	State           string `json:"state"`
}

type HostAgentHeartbeatResponse struct {
	State        string    `json:"state"`
	AgentID      string    `json:"agentInstanceId"`
	HostBootID   string    `json:"hostBootId"`
	FencingEpoch string    `json:"fencingEpoch"`
	Sequence     string    `json:"sequence"`
	LeaseUntil   time.Time `json:"leaseUntil"`
}

type WorkspaceAuthorizationRequest struct {
	FencingEpoch     string `json:"fencingEpoch"`
	ExecutionID      string `json:"executionId"`
	BuildJobID       string `json:"buildJobId"`
	BuildAttemptID   string `json:"buildAttemptId"`
	Generation       string `json:"generation"`
	WorkerID         string `json:"workerId"`
	WorkerBootID     string `json:"workerBootId"`
	LeaseID          string `json:"leaseId"`
	LeaseToken       string `json:"leaseToken"`
	ResourcePolicyID string `json:"resourcePolicyId"`
	PolicyDigest     string `json:"policyDigest"`
}

type WorkspaceAuthorizationResponse struct {
	AuthorizationID      string     `json:"authorizationId"`
	Decision             string     `json:"decision"`
	DecisionCode         string     `json:"decisionCode"`
	WorkspaceID          string     `json:"workspaceId"`
	ExpiresAt            *time.Time `json:"expiresAt"`
	Replayed             bool       `json:"replayed"`
	Usable               bool       `json:"usable"`
	CurrentUsabilityCode string     `json:"currentUsabilityCode"`
}

type LaunchGrantIssuanceRequest struct {
	RequestID                string `json:"requestId"`
	WorkspaceAuthorizationID string `json:"workspaceAuthorizationId"`
	FencingEpoch             string `json:"fencingEpoch"`
	ExecutionID              string `json:"executionId"`
	BuildJobID               string `json:"buildJobId"`
	BuildAttemptID           string `json:"buildAttemptId"`
	Generation               string `json:"generation"`
	WorkerID                 string `json:"workerId"`
	WorkerBootID             string `json:"workerBootId"`
	LeaseID                  string `json:"leaseId"`
	LeaseToken               string `json:"leaseToken"`
	WorkspaceID              string `json:"-"`
	PolicyDigestHex          string `json:"-"`
}

type LaunchGrantIssuanceResponse struct {
	RequestID            string         `json:"requestId"`
	GrantID              string         `json:"grantId"`
	Replayed             bool           `json:"replayed"`
	CurrentUsability     string         `json:"currentUsability"`
	CurrentUsabilityCode *string        `json:"currentUsabilityCode"`
	Permit               LaunchPermitV2 `json:"permit"`
}

type LaunchGrantConsumptionRequest struct {
	RequestID                string `json:"requestId"`
	FencingEpoch             string `json:"fencingEpoch"`
	WorkspaceAuthorizationID string `json:"workspaceAuthorizationId"`
	ExecutionID              string `json:"executionId"`
	BuildJobID               string `json:"buildJobId"`
	BuildAttemptID           string `json:"buildAttemptId"`
	Generation               string `json:"generation"`
	WorkspaceID              string `json:"workspaceId"`
	PermitDigestHex          string `json:"permitDigestHex"`
}

type LaunchGrantConsumptionReceipt struct {
	ReceiptID                string `json:"receiptId"`
	RequestID                string `json:"requestId"`
	GrantID                  string `json:"grantId"`
	PermitDigestHex          string `json:"permitDigestHex"`
	FormatVersion            uint16 `json:"formatVersion"`
	HostID                   string `json:"hostId"`
	AgentInstanceID          string `json:"agentInstanceId"`
	HostBootID               string `json:"hostBootId"`
	FencingEpoch             string `json:"fencingEpoch"`
	ExecutionID              string `json:"executionId"`
	BuildJobID               string `json:"buildJobId"`
	BuildAttemptID           string `json:"buildAttemptId"`
	Generation               string `json:"generation"`
	WorkspaceAuthorizationID string `json:"workspaceAuthorizationId"`
	WorkspaceID              string `json:"workspaceId"`
	ConsumedAt               string `json:"consumedAt"`
}

type LaunchGrantConsumptionResponse struct {
	Replayed bool                          `json:"replayed"`
	Receipt  LaunchGrantConsumptionReceipt `json:"receipt"`
}

func (c *BackendControlClient) Register(ctx context.Context, requestID string) (HostAgentRegistrationResponse, error) {
	var response HostAgentRegistrationResponse
	err := c.post(ctx, "/internal/host-agent/v1/registration/register", map[string]string{
		"requestId": requestID, "agentInstanceId": c.identity.InstanceIdentity(), "hostBootId": c.identity.BootIdentity(),
	}, &response)
	return response, err
}

func (c *BackendControlClient) Activate(ctx context.Context, requestID, expectedFencingEpoch string, reconciliationReady bool) (HostAgentActivationResponse, error) {
	var response HostAgentActivationResponse
	err := c.post(ctx, "/internal/host-agent/v1/registration/activate", struct {
		RequestID            string `json:"requestId"`
		AgentInstanceID      string `json:"agentInstanceId"`
		HostBootID           string `json:"hostBootId"`
		ExpectedFencingEpoch string `json:"expectedFencingEpoch"`
		ReconciliationReady  bool   `json:"reconciliationReady"`
	}{requestID, c.identity.InstanceIdentity(), c.identity.BootIdentity(), expectedFencingEpoch, reconciliationReady}, &response)
	return response, err
}

func (c *BackendControlClient) Heartbeat(ctx context.Context, fencingEpoch, sequence string) (HostAgentHeartbeatResponse, error) {
	var response HostAgentHeartbeatResponse
	err := c.post(ctx, "/internal/host-agent/v1/registration/heartbeat", struct {
		AgentInstanceID string `json:"agentInstanceId"`
		HostBootID      string `json:"hostBootId"`
		FencingEpoch    string `json:"fencingEpoch"`
		Sequence        string `json:"sequence"`
	}{c.identity.InstanceIdentity(), c.identity.BootIdentity(), fencingEpoch, sequence}, &response)
	return response, err
}

func (c *BackendControlClient) AuthorizeWorkspace(ctx context.Context, requestID string, request WorkspaceAuthorizationRequest) (WorkspaceAuthorizationResponse, error) {
	var response WorkspaceAuthorizationResponse
	body := map[string]any{
		"requestId": requestID, "agentInstanceId": c.identity.InstanceIdentity(), "hostBootId": c.identity.BootIdentity(),
		"fencingEpoch": request.FencingEpoch, "executionId": request.ExecutionID, "buildJobId": request.BuildJobID,
		"buildAttemptId": request.BuildAttemptID, "generation": request.Generation, "workerId": request.WorkerID,
		"workerBootId": request.WorkerBootID, "leaseId": request.LeaseID, "leaseToken": request.LeaseToken,
		"resourcePolicyId": request.ResourcePolicyID, "policyDigest": request.PolicyDigest,
	}
	err := c.post(ctx, "/internal/host-agent/v1/workspaces/authorize", body, &response)
	return response, err
}

func (c *BackendControlClient) IssueLaunchGrant(ctx context.Context, request LaunchGrantIssuanceRequest) (LaunchGrantIssuanceResponse, error) {
	var response LaunchGrantIssuanceResponse
	if len(c.permitV2Keys) == 0 || !jhlp2Opaque.MatchString(request.RequestID) || !canonicalPositiveDecimal(request.FencingEpoch) || !canonicalPositiveDecimal(request.Generation) ||
		!jhlp2UUIDPattern.MatchString(request.WorkspaceAuthorizationID) ||
		!jhlp2UUIDPattern.MatchString(request.ExecutionID) || !jhlp2UUIDPattern.MatchString(request.BuildJobID) || !jhlp2UUIDPattern.MatchString(request.BuildAttemptID) ||
		!jhlp2UUIDPattern.MatchString(request.WorkspaceID) || !jhlp2Digest.MatchString(request.PolicyDigestHex) || !jhlp2Opaque.MatchString(request.WorkerID) || !jhlp2Opaque.MatchString(request.WorkerBootID) ||
		!jhlp2Opaque.MatchString(request.LeaseID) || len(request.LeaseToken) < 16 || len(request.LeaseToken) > 512 {
		return response, ErrProtocolRequest
	}
	body := map[string]string{
		"requestId": request.RequestID, "workspaceAuthorizationId": request.WorkspaceAuthorizationID,
		"agentInstanceId": c.identity.InstanceIdentity(), "hostBootId": c.identity.BootIdentity(), "fencingEpoch": request.FencingEpoch,
		"executionId": request.ExecutionID, "buildJobId": request.BuildJobID, "buildAttemptId": request.BuildAttemptID,
		"generation": request.Generation, "workerId": request.WorkerID, "workerBootId": request.WorkerBootID,
		"leaseId": request.LeaseID, "leaseToken": request.LeaseToken,
	}
	if err := c.post(ctx, "/internal/host-agent/v1/launch-grants", body, &response); err != nil {
		return response, err
	}
	if response.RequestID != request.RequestID || response.GrantID != response.Permit.Payload.GrantID ||
		response.Permit.Payload.HostID != c.identity.StableHostIdentity() || response.Permit.Payload.AgentInstanceID != c.identity.InstanceIdentity() ||
		response.Permit.Payload.HostBootID != c.identity.BootIdentity() || response.Permit.Payload.WorkerID != request.WorkerID ||
		response.Permit.Payload.WorkerBootID != request.WorkerBootID || response.Permit.Payload.ExecutionID != request.ExecutionID ||
		response.Permit.Payload.BuildJobID != request.BuildJobID || response.Permit.Payload.BuildAttemptID != request.BuildAttemptID ||
		response.Permit.Payload.Generation != request.Generation || response.Permit.Payload.WorkspaceID != request.WorkspaceID ||
		response.Permit.Payload.PolicyDigestHex != request.PolicyDigestHex || !jhlp2UUIDPattern.MatchString(response.GrantID) {
		return LaunchGrantIssuanceResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	if response.CurrentUsability != "USABLE" && response.CurrentUsability != "EXPIRED" && response.CurrentUsability != "CONSUMED" && response.CurrentUsability != "UNUSABLE" {
		return LaunchGrantIssuanceResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	if (response.CurrentUsability == "UNUSABLE" && (response.CurrentUsabilityCode == nil || *response.CurrentUsabilityCode == "")) ||
		(response.CurrentUsability != "UNUSABLE" && response.CurrentUsabilityCode != nil) {
		return LaunchGrantIssuanceResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	var err error
	if response.CurrentUsability == "USABLE" {
		err = VerifyLaunchPermitV2(response.Permit, c.permitV2Keys, time.Now(), response.Permit.DigestHex)
	} else {
		err = VerifyLaunchPermitV2Signature(response.Permit, c.permitV2Keys, response.Permit.DigestHex)
	}
	if err != nil {
		return LaunchGrantIssuanceResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_PERMIT_INVALID")
	}
	return response, nil
}

func canonicalUTCMillis(value string) bool {
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || parsed.Location() != time.UTC {
		return false
	}
	return parsed.Format("2006-01-02T15:04:05.000Z") == value
}

func (c *BackendControlClient) ConsumeLaunchGrant(ctx context.Context, grantID string, request LaunchGrantConsumptionRequest) (LaunchGrantConsumptionResponse, error) {
	var response LaunchGrantConsumptionResponse
	if !jhlp2UUIDPattern.MatchString(grantID) || !jhlp2Opaque.MatchString(request.RequestID) || !canonicalPositiveDecimal(request.FencingEpoch) || !canonicalPositiveDecimal(request.Generation) || !jhlp2UUIDPattern.MatchString(request.WorkspaceAuthorizationID) ||
		!jhlp2UUIDPattern.MatchString(request.ExecutionID) || !jhlp2UUIDPattern.MatchString(request.BuildJobID) ||
		!jhlp2UUIDPattern.MatchString(request.BuildAttemptID) || !jhlp2UUIDPattern.MatchString(request.WorkspaceID) || !jhlp2Digest.MatchString(request.PermitDigestHex) {
		return response, ErrProtocolRequest
	}
	body := struct {
		RequestID                string `json:"requestId"`
		AgentInstanceID          string `json:"agentInstanceId"`
		HostBootID               string `json:"hostBootId"`
		FencingEpoch             string `json:"fencingEpoch"`
		WorkspaceAuthorizationID string `json:"workspaceAuthorizationId"`
		ExecutionID              string `json:"executionId"`
		BuildJobID               string `json:"buildJobId"`
		BuildAttemptID           string `json:"buildAttemptId"`
		Generation               string `json:"generation"`
		WorkspaceID              string `json:"workspaceId"`
		PermitDigestHex          string `json:"permitDigestHex"`
	}{request.RequestID, c.identity.InstanceIdentity(), c.identity.BootIdentity(), request.FencingEpoch, request.WorkspaceAuthorizationID,
		request.ExecutionID, request.BuildJobID, request.BuildAttemptID, request.Generation, request.WorkspaceID, request.PermitDigestHex}
	if err := c.post(ctx, "/internal/host-agent/v1/launch-grants/"+grantID+"/consume", body, &response); err != nil {
		return response, err
	}
	r := response.Receipt
	if !jhlp2UUIDPattern.MatchString(r.ReceiptID) || r.GrantID != grantID || r.RequestID != request.RequestID || r.HostID != c.identity.StableHostIdentity() ||
		r.AgentInstanceID != c.identity.InstanceIdentity() || r.HostBootID != c.identity.BootIdentity() || r.FencingEpoch != request.FencingEpoch ||
		r.ExecutionID != request.ExecutionID || r.BuildJobID != request.BuildJobID || r.BuildAttemptID != request.BuildAttemptID ||
		r.Generation != request.Generation || r.WorkspaceAuthorizationID != request.WorkspaceAuthorizationID || r.WorkspaceID != request.WorkspaceID ||
		r.PermitDigestHex != request.PermitDigestHex || r.FormatVersion != 2 || !canonicalUTCMillis(r.ConsumedAt) {
		return LaunchGrantConsumptionResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RECEIPT_INVALID")
	}
	return response, nil
}

func canonicalPositiveDecimal(value string) bool {
	if value == "" || value[0] == '0' {
		return false
	}
	for _, char := range value {
		if char < '0' || char > '9' {
			return false
		}
	}
	parsed, err := strconv.ParseUint(value, 10, 64)
	return err == nil && parsed > 0 && strconv.FormatUint(parsed, 10) == value
}

func (c *BackendControlClient) post(ctx context.Context, path string, payload, target any) error {
	encoded, err := json.Marshal(payload)
	if err != nil || len(encoded) > maxBackendControlResponseBytes {
		return ErrProtocolRequest
	}
	endpoint := *c.baseURL
	endpoint.Path = strings.TrimSuffix(endpoint.Path, "/") + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint.String(), bytes.NewReader(encoded))
	if err != nil {
		return ErrInvalidConfiguration
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := c.client.Do(req)
	if err != nil {
		return fmt.Errorf("HOST_AGENT_BACKEND_UNAVAILABLE")
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxBackendControlResponseBytes+1))
	if err != nil || len(data) > maxBackendControlResponseBytes {
		return fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		var body struct {
			Error string `json:"error"`
		}
		if strictUnmarshal(data, &body) != nil || body.Error == "" || len(body.Error) > 128 {
			return &BackendControlError{HTTPStatus: res.StatusCode, Code: "ERROR_RESPONSE_INVALID"}
		}
		return &BackendControlError{HTTPStatus: res.StatusCode, Code: body.Error}
	}
	if !strings.HasPrefix(strings.ToLower(res.Header.Get("Content-Type")), "application/json") {
		return fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	var envelope struct {
		Data json.RawMessage `json:"data"`
	}
	if strictUnmarshal(data, &envelope) != nil || len(envelope.Data) == 0 || strictUnmarshal(envelope.Data, target) != nil {
		return fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	return nil
}

type HostAgentCommand struct {
	CommandID          string `json:"commandId"`
	CommandCursor      string `json:"commandCursor"`
	CommandType        string `json:"commandType"`
	CancellationID     string `json:"cancellationId"`
	CancellationReason string `json:"cancellationReason"`
	ExecutionID        string `json:"executionId"`
	BuildJobID         string `json:"buildJobId"`
	BuildAttemptID     string `json:"buildAttemptId"`
	Generation         string `json:"generation"`
	GrantID            string `json:"grantId"`
	Status             string `json:"status"`
	DeliveryCount      int    `json:"deliveryCount"`
	LastDeliveredAt    string `json:"lastDeliveredAt"`
	StateVersion       string `json:"stateVersion"`
}

type CommandsPollRequest struct {
	FencingEpoch string
	AfterCursor  string
	Limit        int
}

type CommandsPollResponse struct {
	Commands   []HostAgentCommand `json:"commands"`
	NextCursor string             `json:"nextCursor"`
}

type CommandAckRequest struct {
	FencingEpoch string
}

type CommandAckResponse struct {
	CommandID        string  `json:"commandId"`
	Status           string  `json:"status"`
	AcknowledgedAt   *string `json:"acknowledgedAt"`
	StateVersion     string  `json:"stateVersion"`
	IdempotentReplay bool    `json:"idempotentReplay"`
}

type CommandSettlementReportRequest struct {
	FencingEpoch            string
	EvidenceDigestHex       string
	EvidenceReference       string
	ResourceCleanupVerified bool
}

type CommandSettlementReportResponse struct {
	CommandID            string  `json:"commandId"`
	GrantID              string  `json:"grantId"`
	Status               string  `json:"status"`
	SettlementReportedAt *string `json:"settlementReportedAt"`
	SettledAt            *string `json:"settledAt"`
	StateVersion         string  `json:"stateVersion"`
	IdempotentReplay     bool    `json:"idempotentReplay"`
}

func canonicalNonNegativeDecimal(value string) bool {
	if value == "0" {
		return true
	}
	return canonicalPositiveDecimal(value)
}

func (c *BackendControlClient) PollCommands(ctx context.Context, request CommandsPollRequest) (CommandsPollResponse, error) {
	var response CommandsPollResponse
	if !canonicalPositiveDecimal(request.FencingEpoch) {
		return response, ErrProtocolRequest
	}
	if request.AfterCursor != "" && !canonicalNonNegativeDecimal(request.AfterCursor) {
		return response, ErrProtocolRequest
	}
	if request.Limit != 0 && (request.Limit < 1 || request.Limit > 100) {
		return response, ErrProtocolRequest
	}
	body := map[string]any{
		"agentInstanceId": c.identity.InstanceIdentity(),
		"hostBootId":      c.identity.BootIdentity(),
		"fencingEpoch":    request.FencingEpoch,
	}
	if request.AfterCursor != "" {
		body["afterCursor"] = request.AfterCursor
	}
	if request.Limit > 0 {
		body["limit"] = request.Limit
	}
	if err := c.post(ctx, "/internal/host-agent/v1/commands/poll", body, &response); err != nil {
		return response, err
	}
	if response.Commands == nil || !canonicalNonNegativeDecimal(response.NextCursor) {
		return CommandsPollResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	for _, cmd := range response.Commands {
		if !jhlp2UUIDPattern.MatchString(cmd.CommandID) || !canonicalPositiveDecimal(cmd.CommandCursor) ||
			!jhlp2UUIDPattern.MatchString(cmd.ExecutionID) || !jhlp2UUIDPattern.MatchString(cmd.BuildJobID) ||
			!jhlp2UUIDPattern.MatchString(cmd.BuildAttemptID) || !canonicalPositiveDecimal(cmd.Generation) ||
			!jhlp2UUIDPattern.MatchString(cmd.GrantID) || cmd.CommandType == "" ||
			!canonicalPositiveDecimal(cmd.StateVersion) {
			return CommandsPollResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
		}
	}
	return response, nil
}

func (c *BackendControlClient) AckCommand(ctx context.Context, commandID string, request CommandAckRequest) (CommandAckResponse, error) {
	var response CommandAckResponse
	if !jhlp2UUIDPattern.MatchString(commandID) || !canonicalPositiveDecimal(request.FencingEpoch) {
		return response, ErrProtocolRequest
	}
	body := struct {
		AgentInstanceID string `json:"agentInstanceId"`
		HostBootID      string `json:"hostBootId"`
		FencingEpoch    string `json:"fencingEpoch"`
	}{c.identity.InstanceIdentity(), c.identity.BootIdentity(), request.FencingEpoch}
	if err := c.post(ctx, "/internal/host-agent/v1/commands/"+commandID+"/ack", body, &response); err != nil {
		return response, err
	}
	if response.CommandID != commandID || response.Status == "" || !canonicalPositiveDecimal(response.StateVersion) {
		return CommandAckResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	return response, nil
}

func (c *BackendControlClient) ReportCommandSettlement(ctx context.Context, commandID string, request CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	var response CommandSettlementReportResponse
	if !jhlp2UUIDPattern.MatchString(commandID) || !canonicalPositiveDecimal(request.FencingEpoch) ||
		!jhlp2Digest.MatchString(request.EvidenceDigestHex) ||
		(request.EvidenceReference != "" && !jhlp2Opaque.MatchString(request.EvidenceReference)) {
		return response, ErrProtocolRequest
	}
	body := map[string]any{
		"agentInstanceId":         c.identity.InstanceIdentity(),
		"hostBootId":              c.identity.BootIdentity(),
		"fencingEpoch":            request.FencingEpoch,
		"evidenceDigestHex":       request.EvidenceDigestHex,
		"resourceCleanupVerified": request.ResourceCleanupVerified,
	}
	if request.EvidenceReference != "" {
		body["evidenceReference"] = request.EvidenceReference
	}
	if err := c.post(ctx, "/internal/host-agent/v1/commands/"+commandID+"/settlement-report", body, &response); err != nil {
		return response, err
	}
	if response.CommandID != commandID || !jhlp2UUIDPattern.MatchString(response.GrantID) ||
		response.Status == "" || !canonicalPositiveDecimal(response.StateVersion) {
		return CommandSettlementReportResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID")
	}
	return response, nil
}

type LaunchGrantSettlementRequest struct {
	FencingEpoch      string
	EvidenceDigestHex string
	EvidenceReference string
	ReleaseReason     string
}

type LaunchGrantSettlementResponse struct {
	Replayed             bool   `json:"replayed"`
	GrantID              string `json:"grantId"`
	Status               string `json:"status"`
	SettlementEvidenceID string `json:"settlementEvidenceId"`
	StateVersion         string `json:"stateVersion"`
}

func (c *BackendControlClient) SettleLaunchGrant(ctx context.Context, grantID string, request LaunchGrantSettlementRequest) (LaunchGrantSettlementResponse, error) {
	var response LaunchGrantSettlementResponse
	if !jhlp2UUIDPattern.MatchString(grantID) || !canonicalPositiveDecimal(request.FencingEpoch) ||
		!jhlp2Digest.MatchString(request.EvidenceDigestHex) || !jhlp2Opaque.MatchString(request.EvidenceReference) {
		return response, ErrProtocolRequest
	}
	switch request.ReleaseReason {
	case "BUILD_COMPLETE", "BUILD_FAILED", "CANCELLED", "RECOVERY":
	default:
		return response, ErrProtocolRequest
	}
	body := struct {
		AgentInstanceID   string `json:"agentInstanceId"`
		HostBootID        string `json:"hostBootId"`
		FencingEpoch      string `json:"fencingEpoch"`
		EvidenceDigestHex string `json:"evidenceDigestHex"`
		EvidenceReference string `json:"evidenceReference"`
		ReleaseReason     string `json:"releaseReason"`
	}{
		c.identity.InstanceIdentity(),
		c.identity.BootIdentity(),
		request.FencingEpoch,
		request.EvidenceDigestHex,
		request.EvidenceReference,
		request.ReleaseReason,
	}
	if err := c.post(ctx, "/internal/host-agent/v1/launch-grants/"+grantID+"/settle", body, &response); err != nil {
		return response, err
	}
	if response.GrantID != grantID || response.Status != "SETTLED" {
		return LaunchGrantSettlementResponse{}, fmt.Errorf("HOST_AGENT_BACKEND_SETTLEMENT_INVALID")
	}
	return response, nil
}
