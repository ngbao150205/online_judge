package hostagent

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type fakeControlBackend struct {
	mu               sync.Mutex
	identity         AgentIdentity
	authResp         WorkspaceAuthorizationResponse
	authErr          error
	issueResp        LaunchGrantIssuanceResponse
	issueErr         error
	consumeErr       error
	calls            []string
	commands         []HostAgentCommand
	settledDigests   []string
	settledRefs      []string
	assignedEpoch    string
	heartbeatSeqSeen string
}

func (f *fakeControlBackend) record(name string) {
	f.mu.Lock()
	f.calls = append(f.calls, name)
	f.mu.Unlock()
}

func (f *fakeControlBackend) AuthorizeWorkspace(_ context.Context, _ string, _ WorkspaceAuthorizationRequest) (WorkspaceAuthorizationResponse, error) {
	f.record("authorize")
	return f.authResp, f.authErr
}

func (f *fakeControlBackend) IssueLaunchGrant(_ context.Context, _ LaunchGrantIssuanceRequest) (LaunchGrantIssuanceResponse, error) {
	f.record("issue")
	return f.issueResp, f.issueErr
}

func (f *fakeControlBackend) ConsumeLaunchGrant(_ context.Context, _ string, _ LaunchGrantConsumptionRequest) (LaunchGrantConsumptionResponse, error) {
	f.record("consume")
	return LaunchGrantConsumptionResponse{}, f.consumeErr
}

func (f *fakeControlBackend) Register(_ context.Context, _ string) (HostAgentRegistrationResponse, error) {
	f.record("register")
	return HostAgentRegistrationResponse{
		AgentInstanceID: f.identity.InstanceIdentity(),
		HostBootID:      f.identity.BootIdentity(),
		State:           "REGISTERED",
	}, nil
}

func (f *fakeControlBackend) Activate(_ context.Context, _, _ string, _ bool) (HostAgentActivationResponse, error) {
	f.record("activate")
	return HostAgentActivationResponse{
		AgentInstanceID: f.identity.InstanceIdentity(),
		HostBootID:      f.identity.BootIdentity(),
		FencingEpoch:    f.assignedEpoch,
		State:           "ACTIVE",
	}, nil
}

func (f *fakeControlBackend) Heartbeat(_ context.Context, epoch, seq string) (HostAgentHeartbeatResponse, error) {
	f.mu.Lock()
	f.heartbeatSeqSeen = seq
	f.mu.Unlock()
	return HostAgentHeartbeatResponse{State: "ACTIVE", FencingEpoch: epoch, Sequence: seq}, nil
}

func (f *fakeControlBackend) PollCommands(_ context.Context, _ CommandsPollRequest) (CommandsPollResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	cmds := append([]HostAgentCommand(nil), f.commands...)
	return CommandsPollResponse{Commands: cmds, NextCursor: "1"}, nil
}

func (f *fakeControlBackend) AckCommand(_ context.Context, commandID string, _ CommandAckRequest) (CommandAckResponse, error) {
	f.record("ack:" + commandID)
	return CommandAckResponse{CommandID: commandID, Status: "ACKNOWLEDGED", StateVersion: "2"}, nil
}

func (f *fakeControlBackend) ReportCommandSettlement(_ context.Context, commandID string, req CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	f.mu.Lock()
	f.settledDigests = append(f.settledDigests, req.EvidenceDigestHex)
	f.settledRefs = append(f.settledRefs, req.EvidenceReference)
	f.mu.Unlock()
	return CommandSettlementReportResponse{CommandID: commandID, Status: "SETTLEMENT_REPORTED", StateVersion: "3"}, nil
}

func TestLoadPermitV2KeysFile(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	pubDER, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	pubPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubDER}))
	privDER, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		t.Fatalf("MarshalPKCS8PrivateKey: %v", err)
	}
	privPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}))

	dir := t.TempDir()
	validPath := filepath.Join(dir, "keys.json")
	raw, _ := json.Marshal(map[string]any{
		"formatVersion": 2,
		"keys":          []map[string]string{{"keyId": "jhlp2-k1", "publicKeyPem": pubPEM}},
	})
	if err := os.WriteFile(validPath, raw, 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	loaded, err := LoadPermitV2KeysFile(validPath)
	if err != nil || len(loaded) != 1 || string(loaded["jhlp2-k1"]) != string(pub) {
		t.Fatalf("LoadPermitV2KeysFile valid = (%v, %v)", loaded, err)
	}

	cases := map[string]map[string]any{
		"wrong_version":   {"formatVersion": 1, "keys": []map[string]string{{"keyId": "jhlp2-k1", "publicKeyPem": pubPEM}}},
		"empty_keys":      {"formatVersion": 2, "keys": []map[string]string{}},
		"extra_field":     {"formatVersion": 2, "extra": true, "keys": []map[string]string{{"keyId": "jhlp2-k1", "publicKeyPem": pubPEM}}},
		"duplicate_key":   {"formatVersion": 2, "keys": []map[string]string{{"keyId": "jhlp2-k1", "publicKeyPem": pubPEM}, {"keyId": "jhlp2-k1", "publicKeyPem": pubPEM}}},
		"private_key_pem": {"formatVersion": 2, "keys": []map[string]string{{"keyId": "jhlp2-k1", "publicKeyPem": privPEM}}},
		"trailing_bytes":  {"formatVersion": 2, "keys": []map[string]string{{"keyId": "jhlp2-k1", "publicKeyPem": pubPEM + "garbage"}}},
	}
	for name, payload := range cases {
		badPath := filepath.Join(dir, name+".json")
		b, _ := json.Marshal(payload)
		if err := os.WriteFile(badPath, b, 0o600); err != nil {
			t.Fatalf("WriteFile %s: %v", name, err)
		}
		if _, err := LoadPermitV2KeysFile(badPath); err == nil {
			t.Fatalf("case %s: expected error, got nil", name)
		}
	}
}

func TestBackendAuthFlowAcquireRunAndCancelSettlement(t *testing.T) {
	const (
		execID       = "11111111-1111-4111-8111-111111111111"
		jobID        = "66666666-6666-4666-8666-666666666666"
		attID        = "22222222-2222-4222-8222-222222222222"
		bootID       = "33333333-3333-4333-8333-333333333333"
		leaseID      = "44444444-4444-4444-8444-444444444444"
		authID       = "77777777-7777-4777-8777-777777777777"
		wsID         = "88888888-8888-4888-8888-888888888888"
		grantID      = "99999999-9999-4999-8999-999999999999"
		cmdID        = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
		cancelID     = "55555555-5555-4555-8555-555555555555"
		shaHex       = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
		policyDigest = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	)
	leaseToken := "v1." + strings.Repeat("a", 43)

	identity, err := newAgentIdentity("host-lab-01", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
	if err != nil {
		t.Fatalf("newAgentIdentity: %v", err)
	}
	backend := &fakeControlBackend{
		identity:      identity,
		assignedEpoch: "3",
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
		commands: []HostAgentCommand{{
			CommandID:          cmdID,
			CommandCursor:      "1",
			CommandType:        CommandTypeCancelBuild,
			CancellationID:     cancelID,
			CancellationReason: "USER_STOP",
			ExecutionID:        execID,
			BuildJobID:         jobID,
			BuildAttemptID:     attID,
			Generation:         "1",
			GrantID:            grantID,
		}},
	}

	lifecycle, err := NewControlLifecycle(ControlLifecycleConfig{
		Client:               backend,
		Identity:             identity,
		ExpectedFencingEpoch: "2",
		ReconciliationReady:  true,
	})
	if err != nil {
		t.Fatalf("NewControlLifecycle: %v", err)
	}
	epoch, err := lifecycle.Bootstrap(context.Background())
	if err != nil || epoch != "3" {
		t.Fatalf("Bootstrap = (%q, %v), want 3", epoch, err)
	}

	exec := &sessionBlockingExecutor{
		started: make(chan struct{}),
		release: make(chan struct{}),
		result: build.SandboxResult{
			Evidence:          build.TerminationEvidence{TerminationObserved: true},
			ContainerEvidence: build.ContainerEvidence{Created: true, Started: true, Removed: true},
		},
	}

	store, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot:    t.TempDir(),
		Runner:           exec,
		BackendAuth:      backend,
		FencingEpoch:     lifecycle.FencingEpoch,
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
		APIVersion: 1, RequestID: "c0000000-0000-4000-8000-000000000001", Operation: "AcquireWorkspace",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildJobID: jobID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: leaseToken},
		QuotaPolicy: "default", RequestedLimitBytes: "1048576", ToolchainPolicy: "linux-amd64-cpp-gcc14",
	})
	acqRes, err := store.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody)
	if err != nil {
		t.Fatalf("AcquireWorkspace: %v", err)
	}
	if gotWS := acqRes.Data.(map[string]any)["workspaceId"].(string); gotWS != wsID {
		t.Fatalf("AcquireWorkspace workspaceId = %s, want %s", gotWS, wsID)
	}

	runBody, _ := json.Marshal(RunBuildRequest{
		APIVersion: 1, RequestID: "c0000000-0000-4000-8000-000000000002", Operation: "RunBuild",
		WorkerID: "worker-build-1", ExecutionID: execID, BuildJobID: jobID, BuildAttemptID: attID, Generation: "1",
		WorkerBootID: bootID, WorkspaceID: wsID, Lease: WorkspaceLease{LeaseID: leaseID, LeaseToken: leaseToken},
		ToolchainProfile: "linux-amd64-cpp-gcc14", ResourcePolicyID: "default-v1",
		SourceRelativePath: "main.cpp", SourceSHA256: shaHex,
		Deadline: time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano),
	})

	// Verify RunBuild refuses launch when grant is not USABLE (no consume attempted -> workspace stays READY).
	backend.consumeErr = nil
	backend.issueResp.CurrentUsability = "CONSUMED"
	if _, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody); err == nil {
		t.Fatalf("expected RunBuild to fail closed when grant is CONSUMED")
	}

	// Verify definite 4xx ConsumeLaunchGrant rejection fails closed and keeps workspace READY for retry.
	backend.issueResp.CurrentUsability = "USABLE"
	backend.consumeErr = &BackendControlError{HTTPStatus: 409, Code: "GRANT_CONSUME_REJECTED"}
	if _, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody); err == nil {
		t.Fatalf("expected RunBuild to fail closed on 4xx ConsumeLaunchGrant rejection")
	}
	backend.consumeErr = nil

	// Allow grant issuance & consumption, run build, then settle via CommandLoop + deterministic replay.
	backend.issueResp.CurrentUsability = "USABLE"
	runDone := make(chan error, 1)
	go func() {
		_, err := store.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody)
		runDone <- err
	}()
	<-exec.started

	cancelHandler := NewCancelBuildCommandHandler(store)
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:       backend,
		FencingEpoch: epoch,
		Handler:      cancelHandler,
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}
	processed, err := loop.RunOnce(context.Background())
	if err != nil || processed != 1 || loop.Cursor() != "1" {
		t.Fatalf("RunOnce = (%d, %v) cursor=%s", processed, err, loop.Cursor())
	}
	if err := <-runDone; err != nil {
		t.Fatalf("RunBuild err = %v", err)
	}

	// Replay settlement handler directly -> must produce exact same digest & reference.
	replayEv, err := cancelHandler(context.Background(), backend.commands[0])
	if err != nil {
		t.Fatalf("replay cancelHandler: %v", err)
	}
	if replayEv.DigestHex != backend.settledDigests[0] || replayEv.Reference != backend.settledRefs[0] || !strings.HasPrefix(replayEv.Reference, "run:") {
		t.Fatalf("replay settlement mismatch: got %+v want digest=%s ref=%s", replayEv, backend.settledDigests[0], backend.settledRefs[0])
	}

	// Unknown generation fails closed.
	missingCmd := backend.commands[0]
	missingCmd.Generation = "99"
	if _, err := cancelHandler(context.Background(), missingCmd); err == nil {
		t.Fatalf("expected NOT_FOUND run settlement to fail closed")
	}

	// Denied authorization fails closed.
	deniedStore, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot: t.TempDir(), Runner: exec, BackendAuth: &fakeControlBackend{
			authResp: WorkspaceAuthorizationResponse{Decision: "DENIED", DecisionCode: "PARENT_GATE_CLOSED", Usable: false},
		},
		FencingEpoch: lifecycle.FencingEpoch, ResourcePolicyID: "default-v1", PolicyDigest: policyDigest,
		Resolve: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
			return build.Input{}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore denied: %v", err)
	}
	if _, err := deniedStore.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody); err == nil {
		t.Fatalf("expected DENIED authorization to reject AcquireWorkspace")
	}

	// Ambiguous 5xx ConsumeLaunchGrant failure must lock attempt as UNRESOLVED and never relaunch on retry.
	backend.issueResp.CurrentUsability = "USABLE"
	backend.consumeErr = &BackendControlError{HTTPStatus: 503, Code: "CONSUME_OUTCOME_UNKNOWN"}
	ambigStore, err := NewBuildSessionStore(BuildSessionConfig{
		WorkspaceRoot: t.TempDir(),
		Runner: fakeJournalRunner{fn: func(_ context.Context, _ build.Input) build.SandboxResult {
			t.Fatalf("runner must not launch when ConsumeLaunchGrant outcome is ambiguous")
			return build.SandboxResult{}
		}},
		BackendAuth:      backend,
		FencingEpoch:     lifecycle.FencingEpoch,
		ResourcePolicyID: "default-v1",
		PolicyDigest:     policyDigest,
		Resolve: func(_ context.Context, _ AuthenticatedPeer, _ RequestEnvelope, req RunBuildRequest) (build.Input, error) {
			return build.Input{ExecutionID: req.ExecutionID, BuildAttemptID: req.BuildAttemptID, Profile: req.ToolchainProfile}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewBuildSessionStore ambiguous: %v", err)
	}
	if _, err := ambigStore.AcquireWorkspaceHandler()(context.Background(), peer, RequestEnvelope{}, acqBody); err != nil {
		t.Fatalf("ambig AcquireWorkspace: %v", err)
	}
	if _, err := ambigStore.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody); err == nil {
		t.Fatalf("expected error on ambiguous ConsumeLaunchGrant")
	}
	backend.consumeErr = nil
	replayRes, err := ambigStore.RunBuildHandler()(context.Background(), peer, RequestEnvelope{}, runBody)
	if err != nil {
		t.Fatalf("retry RunBuild after ambiguous consume should replay UNRESOLVED, got err=%v", err)
	}
	replayData, ok := replayRes.Data.(map[string]any)
	if !ok || replayRes.StatusCode != 200 || replayData["state"] != "UNRESOLVED" || replayData["idempotentReplay"] != true {
		t.Fatalf("expected idempotent UNRESOLVED replay, got %+v", replayRes)
	}
}
