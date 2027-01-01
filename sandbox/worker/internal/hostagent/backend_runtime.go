package hostagent

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// BackendAuthClient abstracts the Backend control endpoints required during workspace
// acquisition and single-use launch grant enforcement. *BackendControlClient satisfies it.
type BackendAuthClient interface {
	AuthorizeWorkspace(ctx context.Context, requestID string, request WorkspaceAuthorizationRequest) (WorkspaceAuthorizationResponse, error)
	IssueLaunchGrant(ctx context.Context, request LaunchGrantIssuanceRequest) (LaunchGrantIssuanceResponse, error)
	ConsumeLaunchGrant(ctx context.Context, grantID string, request LaunchGrantConsumptionRequest) (LaunchGrantConsumptionResponse, error)
}

// ControlClient abstracts registration, activation, heartbeat, and command endpoints.
// *BackendControlClient satisfies it.
type ControlClient interface {
	CommandClient
	Register(ctx context.Context, requestID string) (HostAgentRegistrationResponse, error)
	Activate(ctx context.Context, requestID, expectedFencingEpoch string, reconciliationReady bool) (HostAgentActivationResponse, error)
	Heartbeat(ctx context.Context, fencingEpoch, sequence string) (HostAgentHeartbeatResponse, error)
}

type permitV2KeyRingEntry struct {
	KeyID        string `json:"keyId"`
	PublicKeyPEM string `json:"publicKeyPem"`
}

type permitV2KeyRing struct {
	FormatVersion int                    `json:"formatVersion"`
	Keys          []permitV2KeyRingEntry `json:"keys"`
}

// LoadPermitV2KeysFile loads the Backend canonical JHLP/2 verification key ring:
// {"formatVersion":2,"keys":[{"keyId":"...","publicKeyPem":"-----BEGIN PUBLIC KEY-----..."}]}
func LoadPermitV2KeysFile(path string) (map[string]ed25519.PublicKey, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("stat permit-v2 keys file: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxBackendControlResponseBytes {
		return nil, ErrInvalidConfiguration
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read permit-v2 keys file: %w", err)
	}
	var ring permitV2KeyRing
	if err := strictUnmarshal(data, &ring); err != nil {
		return nil, ErrInvalidConfiguration
	}
	if ring.FormatVersion != 2 || len(ring.Keys) == 0 {
		return nil, ErrInvalidConfiguration
	}
	keys := make(map[string]ed25519.PublicKey, len(ring.Keys))
	for _, entry := range ring.Keys {
		if !jhlp2KeyID.MatchString(entry.KeyID) {
			return nil, ErrInvalidConfiguration
		}
		if _, dup := keys[entry.KeyID]; dup {
			return nil, ErrInvalidConfiguration
		}
		if !strings.Contains(entry.PublicKeyPEM, "-----BEGIN PUBLIC KEY-----") || strings.Contains(entry.PublicKeyPEM, "PRIVATE KEY") {
			return nil, ErrInvalidConfiguration
		}
		block, rest := pem.Decode([]byte(entry.PublicKeyPEM))
		if block == nil || block.Type != "PUBLIC KEY" || len(bytes.TrimSpace(rest)) != 0 {
			return nil, ErrInvalidConfiguration
		}
		parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			return nil, ErrInvalidConfiguration
		}
		edKey, ok := parsed.(ed25519.PublicKey)
		if !ok || len(edKey) != ed25519.PublicKeySize {
			return nil, ErrInvalidConfiguration
		}
		keys[entry.KeyID] = edKey
	}
	return keys, nil
}

// ControlLifecycleConfig configures Host Agent registration, activation, heartbeat,
// and CANCEL_BUILD command polling against the Backend control plane.
type ControlLifecycleConfig struct {
	Client               ControlClient
	Identity             AgentIdentity
	ExpectedFencingEpoch string
	ReconciliationReady  bool
	HeartbeatInterval    time.Duration
	CommandPollInterval  time.Duration
	CommandPollLimit     int
	Journal              *Journal
}

// ControlLifecycle manages the active Host Agent incarnation lifecycle.
type ControlLifecycle struct {
	client               ControlClient
	identity             AgentIdentity
	expectedFencingEpoch string
	reconciliationReady  bool
	heartbeatInterval    time.Duration
	commandPollInterval  time.Duration
	commandPollLimit     int
	journal              *Journal

	mu           sync.RWMutex
	fencingEpoch string
}

func NewControlLifecycle(cfg ControlLifecycleConfig) (*ControlLifecycle, error) {
	if cfg.Client == nil {
		return nil, ErrInvalidConfiguration
	}
	if !validStableHostIdentity(cfg.Identity.StableHostIdentity()) ||
		!jhlp2UUIDPattern.MatchString(cfg.Identity.InstanceIdentity()) ||
		!jhlp2UUIDPattern.MatchString(cfg.Identity.BootIdentity()) {
		return nil, ErrInvalidConfiguration
	}
	expected := strings.TrimSpace(cfg.ExpectedFencingEpoch)
	if !canonicalNonNegativeDecimal(expected) {
		return nil, ErrInvalidConfiguration
	}
	hbInterval := cfg.HeartbeatInterval
	if hbInterval <= 0 {
		hbInterval = 10 * time.Second
	}
	pollInterval := cfg.CommandPollInterval
	if pollInterval <= 0 {
		pollInterval = defaultPollInterval
	}
	pollLimit := cfg.CommandPollLimit
	if pollLimit <= 0 {
		pollLimit = defaultPollLimit
	}
	return &ControlLifecycle{
		client:               cfg.Client,
		identity:             cfg.Identity,
		expectedFencingEpoch: expected,
		reconciliationReady:  cfg.ReconciliationReady,
		heartbeatInterval:    hbInterval,
		commandPollInterval:  pollInterval,
		commandPollLimit:     pollLimit,
		journal:              cfg.Journal,
	}, nil
}

func (l *ControlLifecycle) FencingEpoch() string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.fencingEpoch
}

// Bootstrap executes Register followed by Activate and stores the assigned fencing epoch.
func (l *ControlLifecycle) Bootstrap(ctx context.Context) (string, error) {
	if !l.reconciliationReady {
		return "", errors.New("reconciliationReady must be true to activate host agent")
	}
	if l.journal != nil {
		ready, err := l.journal.ReconciliationReady(ctx)
		if err != nil {
			return "", fmt.Errorf("read journal reconciliation readiness: %w", err)
		}
		if !ready {
			return "", fmt.Errorf("%w: journal reconciliationReady is false", ErrReconciliationPending)
		}
	}
	regReqID, err := newSessionUUID()
	if err != nil {
		return "", err
	}
	regResp, err := l.client.Register(ctx, regReqID)
	if err != nil {
		return "", fmt.Errorf("register host agent: %w", err)
	}
	if regResp.AgentInstanceID != l.identity.InstanceIdentity() ||
		regResp.HostBootID != l.identity.BootIdentity() ||
		regResp.State != "REGISTERED" {
		return "", fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID: unexpected register state %q", regResp.State)
	}

	effectiveExpected := l.expectedFencingEpoch
	if l.journal != nil {
		storedEpoch, err := l.journal.LastActivatedEpoch(ctx)
		if err != nil {
			return "", fmt.Errorf("read journal last activated epoch: %w", err)
		}
		if storedEpoch != "" {
			if !canonicalPositiveDecimal(storedEpoch) {
				return "", fmt.Errorf("%w: invalid stored last_activated_epoch %q", ErrJournalCorrupt, storedEpoch)
			}
			if compareCanonicalDecimal(storedEpoch, effectiveExpected) > 0 {
				effectiveExpected = storedEpoch
			}
		}
	}

	actReqID, err := newSessionUUID()
	if err != nil {
		return "", err
	}
	actResp, err := l.client.Activate(ctx, actReqID, effectiveExpected, true)
	if err != nil {
		return "", fmt.Errorf("activate host agent: %w", err)
	}
	if actResp.AgentInstanceID != l.identity.InstanceIdentity() ||
		actResp.HostBootID != l.identity.BootIdentity() ||
		actResp.State != "ACTIVE" ||
		!canonicalPositiveDecimal(actResp.FencingEpoch) {
		return "", fmt.Errorf("HOST_AGENT_BACKEND_RESPONSE_INVALID: unexpected activate state %q epoch %q", actResp.State, actResp.FencingEpoch)
	}
	if l.journal != nil {
		if err := l.journal.RecordActivatedEpoch(ctx, actResp.FencingEpoch); err != nil {
			return "", fmt.Errorf("persist activated fencing epoch: %w", err)
		}
	}

	l.mu.Lock()
	l.fencingEpoch = actResp.FencingEpoch
	l.mu.Unlock()
	return actResp.FencingEpoch, nil
}

func isFatalBackendControlError(err error) bool {
	var bcErr *BackendControlError
	if !errors.As(err, &bcErr) {
		return false
	}
	return bcErr.HTTPStatus == http.StatusForbidden ||
		bcErr.Code == "STALE_AGENT_INSTANCE" ||
		bcErr.Code == "HEARTBEAT_SEQUENCE_STALE"
}

// Run executes the background heartbeat loop and CANCEL_BUILD command loop until ctx ends
// or a terminal fencing/revocation error triggers onFatal.
func (l *ControlLifecycle) Run(ctx context.Context, handler CancelBuildHandler, onError, onFatal func(error)) error {
	epoch := l.FencingEpoch()
	if !canonicalPositiveDecimal(epoch) {
		return errors.New("control lifecycle not bootstrapped")
	}
	initialCursor := "0"
	if l.journal != nil {
		c, err := l.journal.LastCommandCursor(ctx)
		if err != nil {
			return fmt.Errorf("load journal command cursor: %w", err)
		}
		initialCursor = c
	}
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:        l.client,
		FencingEpoch:  epoch,
		InitialCursor: initialCursor,
		PollLimit:     l.commandPollLimit,
		PollInterval:  l.commandPollInterval,
		Handler:       handler,
		Journal:       l.journal,
	})
	if err != nil {
		return err
	}

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	var wg sync.WaitGroup
	wg.Add(2)
	if settler, ok := l.client.(pregrantWorkspaceSettler); ok && l.journal != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			l.publishPregrantCleanup(runCtx, settler, epoch, onError)
		}()
	}

	go func() {
		defer wg.Done()
		ticker := time.NewTicker(l.heartbeatInterval)
		defer ticker.Stop()
		var seq uint64
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				nextSeq := seq + 1
				if _, err := l.client.Heartbeat(runCtx, epoch, strconv.FormatUint(nextSeq, 10)); err != nil {
					if runCtx.Err() != nil {
						return
					}
					if isFatalBackendControlError(err) {
						if onFatal != nil {
							onFatal(err)
						}
						cancel()
						return
					}
					if onError != nil {
						onError(fmt.Errorf("heartbeat seq=%d: %w", nextSeq, err))
					}
					continue
				}
				seq = nextSeq
			}
		}
	}()

	go func() {
		defer wg.Done()
		_ = loop.Run(runCtx, func(err error) {
			if isFatalBackendControlError(err) {
				if onFatal != nil {
					onFatal(err)
				}
				cancel()
				return
			}
			if onError != nil {
				onError(err)
			}
		})
	}()

	wg.Wait()
	return ctx.Err()
}

// NewCancelBuildCommandHandler adapts BuildSessionStore.CancelRunByAttempt to CommandLoop.
// It fails closed if the run is missing (in-memory store cannot prove prior non-execution)
// or if process/container termination has not yet been observed.
func NewCancelBuildCommandHandler(store *BuildSessionStore) CancelBuildHandler {
	return func(ctx context.Context, cmd HostAgentCommand) (SettlementEvidence, error) {
		gen, err := strconv.ParseUint(cmd.Generation, 10, 64)
		if err != nil || gen == 0 {
			return SettlementEvidence{}, fmt.Errorf("invalid generation %q for command %s", cmd.Generation, cmd.CommandID)
		}
		settlement, err := store.CancelRunByAttempt(ctx, cmd.ExecutionID, cmd.BuildAttemptID, gen, cmd.CancellationID)
		if err != nil {
			return SettlementEvidence{}, err
		}
		if !settlement.Found {
			if store.journal == nil {
				return SettlementEvidence{}, fmt.Errorf("run not found for attempt %s generation %d (fail closed)", cmd.BuildAttemptID, gen)
			}
			jrun, jerr := store.journal.GetTerminalRunByAttempt(ctx, cmd.ExecutionID, cmd.BuildAttemptID, cmd.Generation)
			if jerr != nil {
				return SettlementEvidence{}, fmt.Errorf("run not found for attempt %s generation %d (journal fallback failed: %w)", cmd.BuildAttemptID, gen, jerr)
			}
			settlement = RunSettlement{
				Found:       true,
				RunID:       jrun.RunID,
				WorkspaceID: jrun.WorkspaceID,
				Status:      jrun.State,
				Observed:    jrun.TerminationVerified,
				DigestHex:   jrun.ResultDigest,
			}
		}
		if !settlement.Observed || !jhlp2Digest.MatchString(settlement.DigestHex) {
			return SettlementEvidence{}, fmt.Errorf("run %s termination not observed (status=%s)", settlement.RunID, settlement.Status)
		}
		if strings.TrimSpace(settlement.WorkspaceID) == "" {
			return SettlementEvidence{}, fmt.Errorf("workspace missing for cancel %s (run=%s)", cmd.CommandID, settlement.RunID)
		}
		if _, _, _, _, err := store.releaseWorkspaceLocal(ctx, settlement.WorkspaceID); err != nil {
			return SettlementEvidence{}, fmt.Errorf("release workspace for cancel %s: %w", cmd.CommandID, err)
		}
		if !store.IsWorkspaceReleased(ctx, settlement.WorkspaceID) {
			return SettlementEvidence{}, fmt.Errorf("workspace %s cleanup not verified for cancel %s", settlement.WorkspaceID, cmd.CommandID)
		}
		canonical := strings.Join([]string{
			"cancel-settlement",
			cmd.CommandID,
			cmd.ExecutionID,
			cmd.BuildAttemptID,
			cmd.Generation,
			cmd.CancellationID,
			settlement.RunID,
			settlement.Status,
			settlement.DigestHex,
		}, "\x00")
		sum := sha256.Sum256([]byte(canonical))
		return SettlementEvidence{
			DigestHex:               hex.EncodeToString(sum[:]),
			Reference:               "run:" + settlement.RunID,
			ResourceCleanupVerified: store.IsWorkspaceReleased(ctx, settlement.WorkspaceID),
		}, nil
	}
}
