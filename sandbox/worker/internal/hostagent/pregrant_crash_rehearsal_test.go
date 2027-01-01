package hostagent

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type pregrantRehearsalConfig struct {
	BaseURL              string `json:"baseUrl"`
	ServerName           string `json:"serverName"`
	CAFile               string `json:"caFile"`
	ClientCertFile       string `json:"clientCertFile"`
	ClientKeyFile        string `json:"clientKeyFile"`
	StableHostID         string `json:"stableHostId"`
	HostBootID           string `json:"hostBootId"`
	JournalPath          string `json:"journalPath"`
	WorkspaceRoot        string `json:"workspaceRoot"`
	ExpectedFencingEpoch string `json:"expectedFencingEpoch"`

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

	ScratchQgroup        string `json:"scratchQgroup"`
	ScratchSubvolumeID   uint64 `json:"scratchSubvolumeId"`
	EffectiveLimitBytes  uint64 `json:"effectiveLimitBytes"`
	WorkspaceState       string `json:"workspaceState"`
	WorkspaceID          string `json:"workspaceId"`
	RemoveDirBeforeKill  bool   `json:"removeDirBeforeKill"`
	SimulateReleaseError bool   `json:"simulateReleaseError"`
	PollIntervalMs       int    `json:"pollIntervalMs"`
	HoldMs               int    `json:"holdMs"`
}

type pregrantRehearsalOutput struct {
	Phase               string   `json:"phase"`
	AgentInstanceID     string   `json:"agentInstanceId"`
	FencingEpoch        string   `json:"fencingEpoch"`
	WorkspaceID         string   `json:"workspaceId,omitempty"`
	AuthorizationID     string   `json:"authorizationId,omitempty"`
	WorkspacePath       string   `json:"workspacePath,omitempty"`
	WorkspaceExists     bool     `json:"workspaceExists"`
	ReconciliationReady bool     `json:"reconciliationReady"`
	CleanupEvidenceRef  string   `json:"cleanupEvidenceRef,omitempty"`
	PendingBefore       int      `json:"pendingBefore"`
	PendingAfter        int      `json:"pendingAfter"`
	ConfirmCalls        int64    `json:"confirmCalls"`
	LifecycleErrors     []string `json:"lifecycleErrors,omitempty"`
}

type rehearsalScratchProvider struct {
	root               string
	simulateReleaseErr bool
	confirmCalls       atomic.Int64
}

func (p *rehearsalScratchProvider) checkInsideRoot(target string) error {
	rootClean := filepath.Clean(p.root)
	targetClean := filepath.Clean(target)
	rel, err := filepath.Rel(rootClean, targetClean)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return fmt.Errorf("workspace path escapes root: %s", target)
	}
	return nil
}

func (p *rehearsalScratchProvider) Acquire(context.Context, string, uint32, uint32, uint64) (build.ScratchWorkspace, error) {
	return build.ScratchWorkspace{}, errors.New("unexpected Acquire in recovery rehearsal")
}

func (p *rehearsalScratchProvider) Release(_ context.Context, sw build.ScratchWorkspace) error {
	if p.simulateReleaseErr {
		return errors.New("simulated release error after crash")
	}
	if err := p.checkInsideRoot(sw.Path); err != nil {
		return err
	}
	if err := os.RemoveAll(sw.Path); err != nil {
		return err
	}
	_, err := os.Stat(sw.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("workspace still exists after remove: %s", sw.Path)
}

func (p *rehearsalScratchProvider) ConfirmReleased(_ context.Context, sw build.ScratchWorkspace) error {
	p.confirmCalls.Add(1)
	if err := p.checkInsideRoot(sw.Path); err != nil {
		return err
	}
	_, err := os.Stat(sw.Path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("workspace still present during ConfirmReleased: %s", sw.Path)
}

func loadRehearsalTLSConfig(cfg pregrantRehearsalConfig) (*tls.Config, error) {
	caPEM, err := os.ReadFile(cfg.CAFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		return nil, errors.New("invalid CA PEM")
	}
	cert, err := tls.LoadX509KeyPair(cfg.ClientCertFile, cfg.ClientKeyFile)
	if err != nil {
		return nil, err
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		ServerName:   cfg.ServerName,
		RootCAs:      pool,
		Certificates: []tls.Certificate{cert},
	}, nil
}

func pathExists(path string) bool {
	if path == "" {
		return false
	}
	_, err := os.Stat(path)
	return err == nil
}

func emitRehearsalJSON(out pregrantRehearsalOutput) error {
	return json.NewEncoder(os.Stdout).Encode(out)
}

func TestPregrantCrashRehearsalHelper(t *testing.T) {
	phase := os.Getenv("SPV2_PREGRANT_REHEARSAL_PHASE")
	if phase == "" {
		t.Skip("set SPV2_PREGRANT_REHEARSAL_PHASE to run cross-process crash rehearsal helper")
	}
	cfgPath := os.Getenv("SPV2_PREGRANT_REHEARSAL_CONFIG")
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("read rehearsal config: %v", err)
	}
	var cfg pregrantRehearsalConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("unmarshal rehearsal config: %v", err)
	}
	if cfg.ScratchQgroup == "" {
		cfg.ScratchQgroup = "0/341"
		cfg.ScratchSubvolumeID = 341
	}
	if cfg.EffectiveLimitBytes == 0 {
		cfg.EffectiveLimitBytes = 33554432
	}
	if cfg.PollIntervalMs <= 0 {
		cfg.PollIntervalMs = 100
	}
	if cfg.HoldMs <= 0 {
		cfg.HoldMs = 450
	}
	if cfg.WorkspaceState == "" {
		cfg.WorkspaceState = WorkspaceStateReady
	}

	ctx := context.Background()
	identity, err := newAgentIdentity(cfg.StableHostID, cfg.HostBootID)
	if err != nil {
		t.Fatalf("newAgentIdentity: %v", err)
	}
	tlsCfg, err := loadRehearsalTLSConfig(cfg)
	if err != nil {
		t.Fatalf("loadRehearsalTLSConfig: %v", err)
	}
	client, err := newBackendControlClient(cfg.BaseURL, tlsCfg, identity, 10*time.Second)
	if err != nil {
		t.Fatalf("newBackendControlClient: %v", err)
	}
	j, err := OpenJournal(ctx, JournalConfig{
		Path:               cfg.JournalPath,
		StableHostIdentity: cfg.StableHostID,
	})
	if err != nil {
		t.Fatalf("OpenJournal: %v", err)
	}
	defer func() { _ = j.Close() }()

	switch phase {
	case "phase1":
		regReqID, err := newSessionUUID()
		if err != nil {
			t.Fatalf("newSessionUUID(reg): %v", err)
		}
		if _, err := client.Register(ctx, regReqID); err != nil {
			t.Fatalf("Register: %v", err)
		}
		actReqID, err := newSessionUUID()
		if err != nil {
			t.Fatalf("newSessionUUID(act): %v", err)
		}
		actResp, err := client.Activate(ctx, actReqID, cfg.ExpectedFencingEpoch, true)
		if err != nil {
			t.Fatalf("Activate: %v", err)
		}
		authReqID, err := newSessionUUID()
		if err != nil {
			t.Fatalf("newSessionUUID(auth): %v", err)
		}
		authResp, err := client.AuthorizeWorkspace(ctx, authReqID, WorkspaceAuthorizationRequest{
			FencingEpoch:     actResp.FencingEpoch,
			ExecutionID:      cfg.ExecutionID,
			BuildJobID:       cfg.BuildJobID,
			BuildAttemptID:   cfg.BuildAttemptID,
			Generation:       cfg.Generation,
			WorkerID:         cfg.WorkerID,
			WorkerBootID:     cfg.WorkerBootID,
			LeaseID:          cfg.LeaseID,
			LeaseToken:       cfg.LeaseToken,
			ResourcePolicyID: cfg.ResourcePolicyID,
			PolicyDigest:     cfg.PolicyDigest,
		})
		if err != nil {
			t.Fatalf("AuthorizeWorkspace: %v", err)
		}
		if authResp.Decision != "AUTHORIZED" || authResp.WorkspaceID == "" || authResp.AuthorizationID == "" {
			t.Fatalf("unexpected AuthorizeWorkspace response: %+v", authResp)
		}

		wsPath := filepath.Join(cfg.WorkspaceRoot, authResp.WorkspaceID)
		if err := os.MkdirAll(wsPath, 0o700); err != nil {
			t.Fatalf("mkdir workspace: %v", err)
		}
		if cfg.RemoveDirBeforeKill {
			if err := os.RemoveAll(wsPath); err != nil {
				t.Fatalf("remove workspace before simulated crash: %v", err)
			}
		}

		ws := JournalWorkspace{
			WorkspaceID:         authResp.WorkspaceID,
			WorkerID:            cfg.WorkerID,
			ExecutionID:         cfg.ExecutionID,
			BuildJobID:          cfg.BuildJobID,
			BuildAttemptID:      cfg.BuildAttemptID,
			Generation:          cfg.Generation,
			WorkerBootID:        cfg.WorkerBootID,
			AuthorizationID:     authResp.AuthorizationID,
			LocalPath:           wsPath,
			DaemonPath:          wsPath,
			WorkerPath:          "/workspace/" + authResp.WorkspaceID,
			QuotaPolicy:         "BTRFS_QGROUP",
			RequestedLimitBytes: strconv.FormatUint(cfg.EffectiveLimitBytes, 10),
			AccessUID:           1000,
			AccessGID:           1000,
			EffectiveLimitBytes: cfg.EffectiveLimitBytes,
			QuotaEnforced:       true,
			ScratchSubvolumeID:  cfg.ScratchSubvolumeID,
			ScratchQgroup:       cfg.ScratchQgroup,
			State:               cfg.WorkspaceState,
			StateVersion:        1,
		}
		if err := j.UpsertWorkspace(ctx, ws); err != nil {
			t.Fatalf("UpsertWorkspace: %v", err)
		}
		ready, _ := j.ReconciliationReady(ctx)
		if err := emitRehearsalJSON(pregrantRehearsalOutput{
			Phase:               phase,
			AgentInstanceID:     identity.InstanceIdentity(),
			FencingEpoch:        actResp.FencingEpoch,
			WorkspaceID:         authResp.WorkspaceID,
			AuthorizationID:     authResp.AuthorizationID,
			WorkspacePath:       wsPath,
			WorkspaceExists:     pathExists(wsPath),
			ReconciliationReady: ready,
		}); err != nil {
			t.Fatalf("emit json: %v", err)
		}
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
		<-sig
		t.Fatal("expected SIGKILL before graceful signal exit")

	case "phase2", "phase3":
		provider := &rehearsalScratchProvider{
			root:               cfg.WorkspaceRoot,
			simulateReleaseErr: cfg.SimulateReleaseError,
		}
		if _, err := ReconcileStartup(ctx, j, ReconcileConfig{ScratchProvider: provider}); err != nil {
			t.Fatalf("ReconcileStartup: %v", err)
		}
		ready, err := j.ReconciliationReady(ctx)
		if err != nil || !ready {
			t.Fatalf("ReconciliationReady=%v err=%v", ready, err)
		}
		pendingBefore, err := j.pendingPregrantCleanup(ctx, "")
		if err != nil {
			t.Fatalf("pendingPregrantCleanup(before): %v", err)
		}
		var evidenceRef string
		if len(pendingBefore) > 0 {
			evidenceRef = pendingBefore[0].CleanupEvidenceRef
		}

		lc, err := NewControlLifecycle(ControlLifecycleConfig{
			Client:               client,
			Identity:             identity,
			ExpectedFencingEpoch: cfg.ExpectedFencingEpoch,
			ReconciliationReady:  true,
			HeartbeatInterval:    2 * time.Second,
			CommandPollInterval:  time.Duration(cfg.PollIntervalMs) * time.Millisecond,
			Journal:              j,
		})
		if err != nil {
			t.Fatalf("NewControlLifecycle: %v", err)
		}
		epoch, err := lc.Bootstrap(ctx)
		if err != nil {
			t.Fatalf("Bootstrap: %v", err)
		}

		var errMu sync.Mutex
		var lifecycleErrors []string
		recordErr := func(err error) {
			if err == nil {
				return
			}
			errMu.Lock()
			lifecycleErrors = append(lifecycleErrors, err.Error())
			errMu.Unlock()
		}
		copyErrors := func() []string {
			errMu.Lock()
			defer errMu.Unlock()
			out := make([]string, len(lifecycleErrors))
			copy(out, lifecycleErrors)
			return out
		}

		runCtx, cancelRun := context.WithCancel(ctx)
		runDone := make(chan struct{})
		go func() {
			defer close(runDone)
			_ = lc.Run(runCtx, func(context.Context, HostAgentCommand) (SettlementEvidence, error) {
				return SettlementEvidence{}, errors.New("unexpected CANCEL_BUILD in pregrant rehearsal")
			}, recordErr, recordErr)
		}()

		if phase == "phase2" {
			deadline := time.Now().Add(10 * time.Second)
			for {
				rem, err := j.pendingPregrantCleanup(ctx, "")
				if err != nil {
					cancelRun()
					<-runDone
					t.Fatalf("pendingPregrantCleanup(poll): %v", err)
				}
				if len(rem) == 0 {
					break
				}
				if time.Now().After(deadline) {
					cancelRun()
					<-runDone
					t.Fatalf("timed out waiting for pregrant cleanup ack; rem=%d errors=%v", len(rem), copyErrors())
				}
				time.Sleep(25 * time.Millisecond)
			}
		} else {
			time.Sleep(time.Duration(cfg.HoldMs) * time.Millisecond)
		}

		cancelRun()
		<-runDone
		pendingAfter, err := j.pendingPregrantCleanup(ctx, "")
		if err != nil {
			t.Fatalf("pendingPregrantCleanup(after): %v", err)
		}
		var wsPath string
		if cfg.WorkspaceID != "" {
			wsPath = filepath.Join(cfg.WorkspaceRoot, cfg.WorkspaceID)
		}
		if err := emitRehearsalJSON(pregrantRehearsalOutput{
			Phase:               phase,
			AgentInstanceID:     identity.InstanceIdentity(),
			FencingEpoch:        epoch,
			WorkspaceID:         cfg.WorkspaceID,
			WorkspacePath:       wsPath,
			WorkspaceExists:     pathExists(wsPath),
			ReconciliationReady: ready,
			CleanupEvidenceRef:  evidenceRef,
			PendingBefore:       len(pendingBefore),
			PendingAfter:        len(pendingAfter),
			ConfirmCalls:        provider.confirmCalls.Load(),
			LifecycleErrors:     copyErrors(),
		}); err != nil {
			t.Fatalf("emit json: %v", err)
		}

	default:
		t.Fatalf("unknown rehearsal phase: %q", phase)
	}
}
