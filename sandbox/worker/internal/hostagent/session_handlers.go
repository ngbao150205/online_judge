package hostagent

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"kltn-worker/internal/build"
)

const (
	defaultWorkerScratchPrefix = "/run/judge/build-scratch"
	defaultBackendCallTimeout  = 15 * time.Second
)

// BuildInputWithWorkspaceResolver resolves trusted host-side source bytes and validates
// immutable backend input against a RunBuild request and the authoritative workspace path.
type BuildInputWithWorkspaceResolver func(ctx context.Context, peer AuthenticatedPeer, env RequestEnvelope, req RunBuildRequest, hostWorkspacePath string) (build.Input, error)

// BuildSessionConfig configures the in-memory session store backing Host Agent UDS handlers.
// NOTE: Persistence/recovery requires the later SQLite journal; this store is not crash-durable.
type BuildSessionConfig struct {
	WorkspaceRoot       string
	WorkerScratchPrefix string
	WorkspaceGID        int // Optional numeric GID (e.g. judge-build) for chmod 02770 staging access; 0 keeps 0700. Ignored with ScratchProvider.
	Runner              BuildExecutor
	Resolve             BuildInputResolver
	// Optional resolver receiving the authoritative local workspace path (preferred for Btrfs subvolumes).
	ResolveWithWorkspace BuildInputWithWorkspaceResolver
	// Optional hard-quota scratch provider (e.g. *build.BtrfsScratchWorkspaceProvider).
	// When set, workspaces are acquired as per-attempt subvolumes owned by peer.UID():peer.GID() (mode 0700).
	ScratchProvider build.ScratchWorkspaceProvider
	MaxWallTime     time.Duration

	// Optional Backend control-plane enforcement. When BackendAuth is nil, handlers run in standalone mode.
	BackendAuth      BackendAuthClient
	FencingEpoch     func() string
	ResourcePolicyID string
	PolicyDigest     string
	Journal          *Journal
}

// RunSettlement describes the observed outcome returned by CancelRunByAttempt.
type RunSettlement struct {
	Found       bool
	RunID       string
	WorkspaceID string
	Status      string
	DigestHex   string
	Observed    bool
}

type AcquireWorkspaceRequest struct {
	APIVersion          int            `json:"apiVersion"`
	RequestID           string         `json:"requestId"`
	Operation           string         `json:"operation"`
	WorkerID            string         `json:"workerId"`
	ExecutionID         string         `json:"executionId"`
	BuildJobID          string         `json:"buildJobId,omitempty"`
	BuildAttemptID      string         `json:"buildAttemptId"`
	Generation          string         `json:"generation"`
	WorkerBootID        string         `json:"workerBootId"`
	Lease               WorkspaceLease `json:"lease"`
	QuotaPolicy         string         `json:"quotaPolicy"`
	RequestedLimitBytes string         `json:"requestedLimitBytes"`
	ToolchainPolicy     string         `json:"toolchainPolicy"`
}

type BeginWorkspaceUseRequest struct {
	APIVersion     int    `json:"apiVersion"`
	RequestID      string `json:"requestId"`
	Operation      string `json:"operation"`
	WorkerID       string `json:"workerId"`
	ExecutionID    string `json:"executionId"`
	BuildAttemptID string `json:"buildAttemptId"`
	Generation     string `json:"generation"`
	WorkspaceID    string `json:"workspaceId"`
	Purpose        string `json:"purpose"`
}

type EndWorkspaceUseRequest struct {
	APIVersion          int    `json:"apiVersion"`
	RequestID           string `json:"requestId"`
	Operation           string `json:"operation"`
	WorkerID            string `json:"workerId"`
	ExecutionID         string `json:"executionId"`
	BuildAttemptID      string `json:"buildAttemptId"`
	Generation          string `json:"generation"`
	WorkspaceID         string `json:"workspaceId"`
	WorkspaceUseLeaseID string `json:"workspaceUseLeaseId"`
}

type GetBuildResultRequest struct {
	APIVersion     int    `json:"apiVersion"`
	RequestID      string `json:"requestId"`
	Operation      string `json:"operation"`
	WorkerID       string `json:"workerId"`
	ExecutionID    string `json:"executionId"`
	BuildAttemptID string `json:"buildAttemptId"`
	Generation     string `json:"generation"`
	WorkspaceID    string `json:"workspaceId"`
	RunID          string `json:"runId"`
}

type CancelBuildRequest struct {
	APIVersion     int    `json:"apiVersion"`
	RequestID      string `json:"requestId"`
	Operation      string `json:"operation"`
	WorkerID       string `json:"workerId"`
	ExecutionID    string `json:"executionId"`
	BuildAttemptID string `json:"buildAttemptId"`
	Generation     string `json:"generation"`
	WorkspaceID    string `json:"workspaceId"`
	RunID          string `json:"runId"`
	CancellationID string `json:"cancellationId"`
	Reason         string `json:"reason"`
}

type ReleaseWorkspaceRequest struct {
	APIVersion     int    `json:"apiVersion"`
	RequestID      string `json:"requestId"`
	Operation      string `json:"operation"`
	WorkerID       string `json:"workerId"`
	ExecutionID    string `json:"executionId"`
	BuildAttemptID string `json:"buildAttemptId"`
	Generation     string `json:"generation"`
	WorkspaceID    string `json:"workspaceId"`
	ReleaseReason  string `json:"releaseReason"`
}

type attemptOwnerKey struct {
	workerID       string
	executionID    string
	buildAttemptID string
	generation     string
}

type launchGrantSettler interface {
	SettleLaunchGrant(ctx context.Context, grantID string, request LaunchGrantSettlementRequest) (LaunchGrantSettlementResponse, error)
}

type workspaceRecord struct {
	owner               attemptOwnerKey
	workspaceID         string
	buildJobID          string
	authorizationID     string
	lastGrantID         string
	workerBootID        string
	leaseID             string
	leaseToken          string
	localPath           string // Host Agent-visible path for source reads / cleanup.
	daemonPath          string // containerd-visible path bind-mounted to /workspace.
	workerPath          string // Worker-visible path returned by AcquireWorkspace.
	scratch             *build.ScratchWorkspace
	quotaPolicy         string
	requestedLimitBytes string
	toolchainPolicy     string
	state               string
	stateVersion        uint64
	activeUseLeases     map[string]string
	endedUseLeases      map[string]struct{}
}

type runResultPayload struct {
	RunID               string `json:"runId"`
	Status              string `json:"status"`
	ResultDigest        string `json:"resultDigest"`
	ArtifactDisposition string `json:"artifactDisposition"`
	FailureCode         string `json:"failureCode,omitempty"`
}

type runRecord struct {
	owner         attemptOwnerKey
	workspaceID   string
	runID         string
	status        string
	result        *runResultPayload
	cancel        context.CancelFunc
	done          chan struct{}
	cancellations map[string]struct{}
}

type BuildSessionStore struct {
	workspaceRoot        string
	workerScratchPrefix  string
	workspaceGID         int
	runner               BuildExecutor
	resolve              BuildInputResolver
	resolveWithWorkspace BuildInputWithWorkspaceResolver
	scratchProvider      build.ScratchWorkspaceProvider
	maxWallTime          time.Duration

	backendAuth      BackendAuthClient
	fencingEpoch     func() string
	resourcePolicyID string
	policyDigest     string
	journal          *Journal

	mu               sync.Mutex
	acquiring        map[attemptOwnerKey]struct{}
	workspaces       map[string]*workspaceRecord
	attemptWorkspace map[attemptOwnerKey]string
	runs             map[string]*runRecord
	attemptRun       map[attemptOwnerKey]string
}

func NewBuildSessionStore(cfg BuildSessionConfig) (*BuildSessionStore, error) {
	if cfg.Runner == nil || (cfg.Resolve == nil && cfg.ResolveWithWorkspace == nil) || cfg.WorkspaceGID < 0 {
		return nil, ErrInvalidConfiguration
	}
	if cfg.BackendAuth != nil {
		if cfg.FencingEpoch == nil || !policyKeyPattern.MatchString(cfg.ResourcePolicyID) || !jhlp2Digest.MatchString(cfg.PolicyDigest) {
			return nil, ErrInvalidConfiguration
		}
	}
	wsRoot := strings.TrimSpace(cfg.WorkspaceRoot)
	if wsRoot != "" {
		wsRoot = filepath.Clean(wsRoot)
	}
	prefix := strings.TrimRight(strings.TrimSpace(cfg.WorkerScratchPrefix), "/")
	if cfg.ScratchProvider == nil && prefix == "" {
		prefix = defaultWorkerScratchPrefix
	}
	maxWall := cfg.MaxWallTime
	if maxWall <= 0 {
		maxWall = 2 * time.Minute
	}
	return &BuildSessionStore{
		workspaceRoot:        wsRoot,
		workerScratchPrefix:  prefix,
		workspaceGID:         cfg.WorkspaceGID,
		runner:               cfg.Runner,
		resolve:              cfg.Resolve,
		resolveWithWorkspace: cfg.ResolveWithWorkspace,
		scratchProvider:      cfg.ScratchProvider,
		maxWallTime:          maxWall,
		backendAuth:          cfg.BackendAuth,
		fencingEpoch:         cfg.FencingEpoch,
		resourcePolicyID:     cfg.ResourcePolicyID,
		policyDigest:         cfg.PolicyDigest,
		journal:              cfg.Journal,
		acquiring:            make(map[attemptOwnerKey]struct{}),
		workspaces:           make(map[string]*workspaceRecord),
		attemptWorkspace:     make(map[attemptOwnerKey]string),
		runs:                 make(map[string]*runRecord),
		attemptRun:           make(map[attemptOwnerKey]string),
	}, nil
}

func newSessionUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

func attemptScratchIdentity(owner attemptOwnerKey) string {
	return fmt.Sprintf("kltn-ws:%d:%s:%d:%s:%d:%s:%d:%s",
		len(owner.workerID), owner.workerID,
		len(owner.executionID), owner.executionID,
		len(owner.buildAttemptID), owner.buildAttemptID,
		len(owner.generation), owner.generation,
	)
}

func (s *BuildSessionStore) safeHostWorkspacePath(workspaceID string) (string, error) {
	if s.workspaceRoot == "" {
		return "", nil
	}
	target := filepath.Join(s.workspaceRoot, filepath.Clean(workspaceID))
	rel, err := filepath.Rel(s.workspaceRoot, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("%w: invalid workspace path", ErrProtocolRequest)
	}
	return target, nil
}

func (s *BuildSessionStore) acquireWorkspaceResponse(ws *workspaceRecord) map[string]any {
	quota := map[string]any{
		"requestedBytes": ws.requestedLimitBytes,
		"effectiveBytes": ws.requestedLimitBytes,
		"usageBytes":     "0",
		"verified":       false,
	}
	if ws.scratch != nil {
		quota["effectiveBytes"] = strconv.FormatUint(ws.scratch.EffectiveLimitBytes, 10)
		quota["usageBytes"] = strconv.FormatUint(ws.scratch.ObservedUsageBytes, 10)
		quota["verified"] = ws.scratch.QuotaEnforced
		if ws.scratch.QgroupIdentity != "" {
			quota["qgroupIdentity"] = ws.scratch.QgroupIdentity
		}
	}
	return map[string]any{
		"workspaceId":    ws.workspaceID,
		"state":          ws.state,
		"workerPath":     ws.workerPath,
		"quota":          quota,
		"policyRevision": ws.quotaPolicy,
		"stateVersion":   strconv.FormatUint(ws.stateVersion, 10),
	}
}

func (s *BuildSessionStore) AcquireWorkspaceHandler() OperationHandler {
	return func(ctx context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[AcquireWorkspaceRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		limitBytes, err := strconv.ParseUint(strings.TrimSpace(req.RequestedLimitBytes), 10, 64)
		if err != nil || limitBytes == 0 {
			return OperationResult{}, fmt.Errorf("%w: invalid requestedLimitBytes", ErrProtocolRequest)
		}
		if s.scratchProvider != nil && (peer.UID() == 0 || peer.GID() == 0) {
			return OperationResult{}, fmt.Errorf("%w: non-root peer uid/gid required for scratch quota", ErrProtocolRequest)
		}
		if s.backendAuth != nil {
			if !jhlp2UUIDPattern.MatchString(req.ExecutionID) ||
				!jhlp2UUIDPattern.MatchString(req.BuildJobID) ||
				!jhlp2UUIDPattern.MatchString(req.BuildAttemptID) ||
				!canonicalPositiveDecimal(req.Generation) ||
				!jhlp2Opaque.MatchString(req.WorkerBootID) ||
				!jhlp2Opaque.MatchString(req.Lease.LeaseID) ||
				len(req.Lease.LeaseToken) < 16 || len(req.Lease.LeaseToken) > 512 {
				return OperationResult{}, fmt.Errorf("%w: invalid backend authorization fields", ErrProtocolRequest)
			}
		}

		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		if existingID, ok := s.attemptWorkspace[owner]; ok {
			ws := s.workspaces[existingID]
			conflict := ws.buildJobID != req.BuildJobID ||
				ws.quotaPolicy != req.QuotaPolicy ||
				ws.requestedLimitBytes != req.RequestedLimitBytes ||
				ws.toolchainPolicy != req.ToolchainPolicy
			if s.backendAuth != nil && (ws.workerBootID != req.WorkerBootID || ws.leaseID != req.Lease.LeaseID || ws.leaseToken != req.Lease.LeaseToken) {
				conflict = true
			}
			if conflict {
				s.mu.Unlock()
				return OperationResult{}, fmt.Errorf("%w: workspace attempt policy conflict", ErrProtocolRequest)
			}
			resp := s.acquireWorkspaceResponse(ws)
			s.mu.Unlock()
			return OperationResult{StatusCode: http.StatusOK, Data: resp}, nil
		}
		if _, busy := s.acquiring[owner]; busy {
			s.mu.Unlock()
			return OperationResult{}, fmt.Errorf("%w: workspace acquire already in progress", ErrProtocolRequest)
		}
		s.acquiring[owner] = struct{}{}
		s.mu.Unlock()

		defer func() {
			s.mu.Lock()
			delete(s.acquiring, owner)
			s.mu.Unlock()
		}()

		var wsID, authID string
		if s.backendAuth != nil {
			epoch := s.fencingEpoch()
			if !canonicalPositiveDecimal(epoch) {
				return OperationResult{}, fmt.Errorf("host agent fencing epoch unavailable")
			}
			authCtx, cancelAuth := context.WithTimeout(ctx, defaultBackendCallTimeout)
			defer cancelAuth()
			authReqID := "auth-" + req.BuildAttemptID + "-g" + req.Generation
			authResp, err := s.backendAuth.AuthorizeWorkspace(authCtx, authReqID, WorkspaceAuthorizationRequest{
				FencingEpoch:     epoch,
				ExecutionID:      req.ExecutionID,
				BuildJobID:       req.BuildJobID,
				BuildAttemptID:   req.BuildAttemptID,
				Generation:       req.Generation,
				WorkerID:         peer.WorkerID(),
				WorkerBootID:     req.WorkerBootID,
				LeaseID:          req.Lease.LeaseID,
				LeaseToken:       req.Lease.LeaseToken,
				ResourcePolicyID: s.resourcePolicyID,
				PolicyDigest:     s.policyDigest,
			})
			if err != nil {
				return OperationResult{}, err
			}
			if authResp.Decision != "AUTHORIZED" || !authResp.Usable ||
				!jhlp2UUIDPattern.MatchString(authResp.WorkspaceID) ||
				!jhlp2UUIDPattern.MatchString(authResp.AuthorizationID) {
				code := authResp.CurrentUsabilityCode
				if code == "" {
					code = authResp.DecisionCode
				}
				if code == "" {
					code = authResp.Decision
				}
				return OperationResult{}, fmt.Errorf("%w: workspace authorization denied (%s)", ErrProtocolRequest, code)
			}
			wsID = authResp.WorkspaceID
			authID = authResp.AuthorizationID
		} else {
			wsID, err = newSessionUUID()
			if err != nil {
				return OperationResult{}, err
			}
		}

		acquiringJournalWS := JournalWorkspace{
			WorkspaceID:         wsID,
			WorkerID:            peer.WorkerID(),
			ExecutionID:         req.ExecutionID,
			BuildJobID:          req.BuildJobID,
			BuildAttemptID:      req.BuildAttemptID,
			Generation:          req.Generation,
			WorkerBootID:        req.WorkerBootID,
			AuthorizationID:     authID,
			QuotaPolicy:         req.QuotaPolicy,
			RequestedLimitBytes: req.RequestedLimitBytes,
			ToolchainPolicy:     req.ToolchainPolicy,
			State:               WorkspaceStateAcquiring,
			StateVersion:        1,
		}
		if s.journal != nil {
			if err := s.journal.UpsertWorkspace(ctx, acquiringJournalWS); err != nil {
				return OperationResult{}, fmt.Errorf("persist acquiring workspace: %w", err)
			}
		}

		var (
			localPath       string
			daemonPath      string
			workerPath      string
			acquiredScratch *build.ScratchWorkspace
		)
		if s.scratchProvider != nil {
			sw, err := s.scratchProvider.Acquire(ctx, attemptScratchIdentity(owner), peer.UID(), peer.GID(), limitBytes)
			if err != nil {
				s.markJournalWorkspaceUnresolved(acquiringJournalWS)
				return OperationResult{}, fmt.Errorf("acquire scratch workspace: %w", err)
			}
			if sw.WorkerPath == "" || sw.Path == "" {
				relCtx, cancelRel := context.WithTimeout(context.Background(), defaultBackendCallTimeout)
				_ = s.scratchProvider.Release(relCtx, sw)
				cancelRel()
				s.markJournalWorkspaceUnresolved(acquiringJournalWS)
				return OperationResult{}, fmt.Errorf("scratch provider returned empty path")
			}
			swCopy := sw
			acquiredScratch = &swCopy
			localPath = sw.WorkerPath
			daemonPath = sw.Path
			if s.workerScratchPrefix != "" {
				workerPath = s.workerScratchPrefix + "/" + filepath.Base(sw.WorkerPath)
			} else {
				workerPath = sw.WorkerPath
			}
		} else {
			hostPath, err := s.safeHostWorkspacePath(wsID)
			if err != nil {
				return OperationResult{}, err
			}
			if hostPath != "" {
				if err := os.MkdirAll(hostPath, 0o700); err != nil {
					return OperationResult{}, fmt.Errorf("create workspace directory: %w", err)
				}
				if s.workspaceGID > 0 {
					if err := os.Chown(hostPath, -1, s.workspaceGID); err != nil {
						_ = os.RemoveAll(hostPath)
						return OperationResult{}, fmt.Errorf("chown workspace directory: %w", err)
					}
					if err := os.Chmod(hostPath, 0o2770); err != nil {
						_ = os.RemoveAll(hostPath)
						return OperationResult{}, fmt.Errorf("chmod workspace directory: %w", err)
					}
				}
			}
			localPath = hostPath
			daemonPath = hostPath
			workerPath = s.workerScratchPrefix + "/" + wsID
		}

		releaseAcquired := func() {
			if acquiredScratch != nil {
				relCtx, cancelRel := context.WithTimeout(context.Background(), defaultBackendCallTimeout)
				_ = s.scratchProvider.Release(relCtx, *acquiredScratch)
				cancelRel()
			}
		}

		if s.journal != nil {
			readyWS := acquiringJournalWS
			readyWS.LocalPath = localPath
			readyWS.DaemonPath = daemonPath
			readyWS.WorkerPath = workerPath
			if acquiredScratch != nil {
				readyWS.AccessUID = acquiredScratch.AccessUID
				readyWS.AccessGID = acquiredScratch.AccessGID
				readyWS.EffectiveLimitBytes = acquiredScratch.EffectiveLimitBytes
				readyWS.QuotaEnforced = acquiredScratch.QuotaEnforced
				readyWS.ScratchQgroup = acquiredScratch.QgroupIdentity
				readyWS.ScratchSubvolumeID = parseSubvolumeIDFromQgroup(acquiredScratch.QgroupIdentity)
			}
			readyWS.State = WorkspaceStateReady
			readyWS.StateVersion = 1
			if err := s.journal.UpsertWorkspace(ctx, readyWS); err != nil {
				releaseAcquired()
				s.markJournalWorkspaceUnresolved(readyWS)
				return OperationResult{}, fmt.Errorf("persist ready workspace: %w", err)
			}
		}

		s.mu.Lock()
		if _, exists := s.workspaces[wsID]; exists {
			s.mu.Unlock()
			releaseAcquired()
			return OperationResult{}, fmt.Errorf("%w: workspaceId already registered", ErrProtocolRequest)
		}
		if _, exists := s.attemptWorkspace[owner]; exists {
			s.mu.Unlock()
			releaseAcquired()
			return OperationResult{}, fmt.Errorf("%w: workspace attempt already exists", ErrProtocolRequest)
		}
		ws := &workspaceRecord{
			owner:               owner,
			workspaceID:         wsID,
			buildJobID:          req.BuildJobID,
			authorizationID:     authID,
			workerBootID:        req.WorkerBootID,
			leaseID:             req.Lease.LeaseID,
			leaseToken:          req.Lease.LeaseToken,
			localPath:           localPath,
			daemonPath:          daemonPath,
			workerPath:          workerPath,
			scratch:             acquiredScratch,
			quotaPolicy:         req.QuotaPolicy,
			requestedLimitBytes: req.RequestedLimitBytes,
			toolchainPolicy:     req.ToolchainPolicy,
			state:               "READY",
			stateVersion:        1,
			activeUseLeases:     make(map[string]string),
			endedUseLeases:      make(map[string]struct{}),
		}
		s.workspaces[wsID] = ws
		s.attemptWorkspace[owner] = wsID
		resp := s.acquireWorkspaceResponse(ws)
		s.mu.Unlock()

		return OperationResult{StatusCode: http.StatusOK, Data: resp}, nil
	}
}

func (s *BuildSessionStore) BeginWorkspaceUseHandler() OperationHandler {
	return func(_ context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[BeginWorkspaceUseRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		defer s.mu.Unlock()
		ws, ok := s.workspaces[req.WorkspaceID]
		if !ok || ws.owner != owner {
			return OperationResult{}, fmt.Errorf("%w: workspace ownership mismatch", ErrProtocolRequest)
		}
		if ws.state == "RELEASING" || ws.state == "RELEASED" || ws.state == "BUILDING" {
			return OperationResult{}, fmt.Errorf("%w: workspace unavailable for use lease", ErrProtocolRequest)
		}
		if req.Purpose == "SOURCE_STAGING" && ws.state != "READY" {
			return OperationResult{}, fmt.Errorf("%w: SOURCE_STAGING requires READY workspace", ErrProtocolRequest)
		}
		if req.Purpose == "ARTIFACT_STAGING" && ws.state != "RESULT_READY" {
			return OperationResult{}, fmt.Errorf("%w: ARTIFACT_STAGING requires RESULT_READY workspace", ErrProtocolRequest)
		}
		if req.Purpose == "SOURCE_STAGING" || req.Purpose == "ARTIFACT_STAGING" {
			for _, p := range ws.activeUseLeases {
				if p == "SOURCE_STAGING" || p == "ARTIFACT_STAGING" {
					return OperationResult{}, fmt.Errorf("%w: incompatible write lease active", ErrProtocolRequest)
				}
			}
		}

		leaseID, err := newSessionUUID()
		if err != nil {
			return OperationResult{}, err
		}
		ws.activeUseLeases[leaseID] = req.Purpose
		ws.stateVersion++
		return OperationResult{
			StatusCode: http.StatusOK,
			Data: map[string]any{
				"workspaceUseLeaseId": leaseID,
				"purpose":             req.Purpose,
				"stateVersion":        strconv.FormatUint(ws.stateVersion, 10),
			},
		}, nil
	}
}

func (s *BuildSessionStore) EndWorkspaceUseHandler() OperationHandler {
	return func(_ context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[EndWorkspaceUseRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		defer s.mu.Unlock()
		ws, ok := s.workspaces[req.WorkspaceID]
		if !ok || ws.owner != owner {
			return OperationResult{}, fmt.Errorf("%w: workspace ownership mismatch", ErrProtocolRequest)
		}
		if _, active := ws.activeUseLeases[req.WorkspaceUseLeaseID]; active {
			delete(ws.activeUseLeases, req.WorkspaceUseLeaseID)
			ws.endedUseLeases[req.WorkspaceUseLeaseID] = struct{}{}
			ws.stateVersion++
		} else if _, ended := ws.endedUseLeases[req.WorkspaceUseLeaseID]; !ended {
			return OperationResult{}, fmt.Errorf("%w: unknown workspaceUseLeaseId", ErrProtocolRequest)
		}
		return OperationResult{
			StatusCode: http.StatusOK,
			Data: map[string]any{
				"workspaceUseLeaseId": req.WorkspaceUseLeaseID,
				"ended":               true,
				"stateVersion":        strconv.FormatUint(ws.stateVersion, 10),
			},
		}, nil
	}
}

func classifySandboxResult(ctxErr error, res build.SandboxResult) (status, failureCode, disposition, digest string) {
	raw, _ := json.Marshal(res)
	sum := sha256.Sum256(raw)
	digest = hex.EncodeToString(sum[:])

	cleanupFailed := res.Evidence.CleanupFailureCode != "" ||
		res.ContainerEvidence.CleanupFailureCode != "" ||
		res.Evidence.WaitFailureCode != ""
	hasLaunchedEntity := res.ContainerEvidence.Created ||
		res.ContainerEvidence.Started ||
		res.Evidence.ProcessStarted
	terminationUncertain := hasLaunchedEntity && (cleanupFailed ||
		(!res.ContainerEvidence.Removed && (!res.Evidence.TerminationObserved || !res.Evidence.ProcessGroupGone)))
	disposition = "NOT_REQUIRED"
	switch {
	case res.ConfigurationErrorCode != "":
		if terminationUncertain {
			status = "UNRESOLVED"
			failureCode = res.ConfigurationErrorCode
		} else {
			status = "SYSTEM_ERROR"
			failureCode = res.ConfigurationErrorCode
		}
	case res.InfrastructureErrorCode != "":
		if terminationUncertain {
			status = "UNRESOLVED"
			failureCode = res.InfrastructureErrorCode
		} else {
			status = "SYSTEM_ERROR"
			failureCode = res.InfrastructureErrorCode
		}
	case errors.Is(ctxErr, context.Canceled) || res.Evidence.Reason == build.TerminationCancelled:
		if terminationUncertain {
			status = "UNRESOLVED"
			failureCode = "BUILD_RUN_UNRESOLVED"
		} else {
			status = "CANCELLED"
			failureCode = "CANCELLED"
		}
	case res.BuildTimeoutCode != "" || errors.Is(ctxErr, context.DeadlineExceeded):
		if terminationUncertain {
			status = "UNRESOLVED"
			failureCode = "BUILD_RUN_UNRESOLVED"
		} else {
			status = "BUILD_TIMEOUT"
			failureCode = res.BuildTimeoutCode
			if failureCode == "" {
				failureCode = "BUILD_TIMEOUT"
			}
		}
	case terminationUncertain:
		status = "UNRESOLVED"
		failureCode = "BUILD_RUN_UNRESOLVED"
	case res.CompilerRejected:
		status = "COMPILE_ERROR"
		failureCode = "COMPILE_ERROR"
	case res.Evidence.ExitCode != nil && *res.Evidence.ExitCode != 0:
		status = "SYSTEM_ERROR"
		failureCode = "BUILD_PROCESS_EXIT_NONZERO"
	case res.Evidence.ProcessStarted && res.Evidence.ProcessExited &&
		res.Evidence.TerminationObserved && res.Evidence.ProcessGroupGone &&
		res.ContainerEvidence.Removed &&
		res.Evidence.ExitCode != nil && *res.Evidence.ExitCode == 0:
		if res.StagedArtifact == nil {
			status = "SYSTEM_ERROR"
			failureCode = "BUILD_ARTIFACT_MISSING"
		} else {
			status = "SUCCEEDED"
			disposition = "STAGED"
		}
	default:
		status = "UNRESOLVED"
		failureCode = "BUILD_RUN_UNRESOLVED"
	}
	return status, failureCode, disposition, digest
}

func (s *BuildSessionStore) RunBuildHandler() OperationHandler {
	return func(ctx context.Context, peer AuthenticatedPeer, env RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[RunBuildRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		deadline, err := time.Parse(time.RFC3339Nano, req.Deadline)
		if err != nil {
			return OperationResult{}, fmt.Errorf("%w: invalid deadline", ErrProtocolRequest)
		}
		now := time.Now().UTC()
		if !deadline.After(now) {
			return OperationResult{}, fmt.Errorf("%w: deadline already expired", ErrProtocolRequest)
		}
		maxDeadline := now.Add(s.maxWallTime)
		if deadline.After(maxDeadline) {
			deadline = maxDeadline
		}

		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		ws, ok := s.workspaces[req.WorkspaceID]
		if !ok || ws.owner != owner {
			s.mu.Unlock()
			return OperationResult{}, fmt.Errorf("%w: workspace ownership mismatch", ErrProtocolRequest)
		}
		if req.BuildJobID != "" && ws.buildJobID != "" && req.BuildJobID != ws.buildJobID {
			s.mu.Unlock()
			return OperationResult{}, fmt.Errorf("%w: buildJobId mismatch", ErrProtocolRequest)
		}
		if existingRunID, exists := s.attemptRun[owner]; exists {
			run := s.runs[existingRunID]
			data := map[string]any{
				"runId":            run.runID,
				"state":            run.status,
				"idempotentReplay": true,
			}
			if run.result != nil {
				data["resultDigest"] = run.result.ResultDigest
				data["artifactDisposition"] = run.result.ArtifactDisposition
				if run.result.FailureCode != "" {
					data["failureCode"] = run.result.FailureCode
				}
			}
			s.mu.Unlock()
			return OperationResult{StatusCode: http.StatusOK, Data: data}, nil
		}
		if ws.state != "READY" {
			s.mu.Unlock()
			return OperationResult{}, fmt.Errorf("%w: workspace not READY for RunBuild", ErrProtocolRequest)
		}
		for _, p := range ws.activeUseLeases {
			if p == "SOURCE_STAGING" || p == "ARTIFACT_STAGING" {
				s.mu.Unlock()
				return OperationResult{}, fmt.Errorf("%w: active write lease blocks RunBuild", ErrProtocolRequest)
			}
		}
		var authID, buildJobID, wsID string
		if s.backendAuth != nil {
			if !jhlp2UUIDPattern.MatchString(ws.authorizationID) ||
				!jhlp2UUIDPattern.MatchString(ws.buildJobID) ||
				req.BuildJobID != ws.buildJobID ||
				req.WorkerBootID != ws.workerBootID ||
				req.Lease.LeaseID != ws.leaseID ||
				req.Lease.LeaseToken != ws.leaseToken ||
				req.ResourcePolicyID != s.resourcePolicyID {
				s.mu.Unlock()
				return OperationResult{}, fmt.Errorf("%w: launch authorization binding mismatch", ErrProtocolRequest)
			}
			authID = ws.authorizationID
			buildJobID = ws.buildJobID
			wsID = ws.workspaceID
		}
		localPath := ws.localPath
		daemonPath := ws.daemonPath
		var processUID, processGID uint32
		if ws.scratch != nil {
			processUID = ws.scratch.AccessUID
			processGID = ws.scratch.AccessGID
		} else if s.workspaceGID > 0 && peer.UID() != 0 {
			processUID = peer.UID()
			processGID = uint32(s.workspaceGID)
		}
		runID, err := newSessionUUID()
		if err != nil {
			s.mu.Unlock()
			return OperationResult{}, err
		}
		runCtx, cancel := context.WithDeadline(ctx, deadline)
		defer cancel()

		run := &runRecord{
			owner:         owner,
			workspaceID:   ws.workspaceID,
			runID:         runID,
			status:        "RUNNING",
			cancel:        cancel,
			done:          make(chan struct{}),
			cancellations: make(map[string]struct{}),
		}
		prevWSState := ws.state
		prevWSVer := ws.stateVersion
		ws.state = "BUILDING"
		ws.stateVersion++
		wsSnap := snapshotWorkspaceLocked(ws, ws.state, ws.stateVersion)
		s.runs[runID] = run
		s.attemptRun[owner] = runID
		s.mu.Unlock()

		containerID := fmt.Sprintf("build-%s-g%s", req.BuildAttemptID, req.Generation)
		var lastGrantID string
		buildRunJournal := JournalRun{
			RunID:          runID,
			WorkspaceID:    wsSnap.WorkspaceID,
			WorkerID:       owner.workerID,
			ExecutionID:    owner.executionID,
			BuildAttemptID: owner.buildAttemptID,
			Generation:     owner.generation,
			ContainerID:    containerID,
			State:          RunStatePendingLaunch,
		}
		if s.journal != nil {
			if err := s.journal.UpsertWorkspace(ctx, wsSnap); err != nil {
				s.mu.Lock()
				delete(s.runs, runID)
				delete(s.attemptRun, owner)
				run.status = "ABORTED"
				run.cancel = nil
				ws.state = prevWSState
				ws.stateVersion = prevWSVer
				close(run.done)
				s.mu.Unlock()
				return OperationResult{}, fmt.Errorf("persist building workspace: %w", err)
			}
			if err := s.journal.UpsertRun(ctx, buildRunJournal); err != nil {
				s.mu.Lock()
				delete(s.runs, runID)
				delete(s.attemptRun, owner)
				run.status = "ABORTED"
				run.cancel = nil
				ws.state = prevWSState
				ws.stateVersion = prevWSVer
				close(run.done)
				s.mu.Unlock()
				s.markJournalWorkspaceUnresolved(wsSnap)
				return OperationResult{}, fmt.Errorf("persist pending run: %w", err)
			}
		}

		finishPreLaunch := func(callErr error, consumeAttempted, grantConsumed bool) (OperationResult, error) {
			s.mu.Lock()
			canceled := len(run.cancellations) > 0 || runCtx.Err() == context.Canceled
			nextWSVer := ws.stateVersion + 1
			wsUpdateSnap := snapshotWorkspaceLocked(ws, ws.state, nextWSVer)
			s.mu.Unlock()

			if !canceled && !grantConsumed {
				var bcErr *BackendControlError
				definiteReject := errors.As(callErr, &bcErr) && bcErr.HTTPStatus >= 400 && bcErr.HTTPStatus < 500
				if consumeAttempted && !definiteReject {
					if s.journal != nil {
						buildRunJournal.GrantID = lastGrantID
						buildRunJournal.State = RunStateUnresolved
						buildRunJournal.TerminationVerified = false
						buildRunJournal.FailureCode = "CONSUME_OUTCOME_UNKNOWN"
						wsUpdateSnap.State = WorkspaceStateUnresolved
						_ = s.journal.UpsertRun(context.Background(), buildRunJournal)
						_ = s.journal.UpsertWorkspace(context.Background(), wsUpdateSnap)
					}
					s.mu.Lock()
					run.status = "UNRESOLVED"
					run.result = nil
					run.cancel = nil
					ws.state = "UNRESOLVED"
					ws.stateVersion = nextWSVer
					close(run.done)
					s.mu.Unlock()
					return OperationResult{}, callErr
				}

				abortRaw, _ := json.Marshal(struct {
					RunID            string `json:"runId"`
					Status           string `json:"status"`
					NotLaunched      bool   `json:"notLaunched"`
					ConsumeAttempted bool   `json:"consumeAttempted"`
					GrantConsumed    bool   `json:"grantConsumed"`
				}{runID, RunStateAborted, true, consumeAttempted, false})
				abortSum := sha256.Sum256(abortRaw)
				if s.journal != nil {
					buildRunJournal.GrantID = lastGrantID
					buildRunJournal.State = RunStateAborted
					buildRunJournal.TerminationVerified = true
					buildRunJournal.ResultDigest = hex.EncodeToString(abortSum[:])
					buildRunJournal.ArtifactDisposition = "NOT_REQUIRED"
					buildRunJournal.FailureCode = "PRE_LAUNCH_ABORTED"
					wsUpdateSnap.State = WorkspaceStateReady
					if err := s.journal.UpsertRun(context.Background(), buildRunJournal); err != nil {
						s.markJournalWorkspaceUnresolved(wsUpdateSnap)
						s.mu.Lock()
						run.status = "UNRESOLVED"
						run.result = nil
						run.cancel = nil
						ws.state = "UNRESOLVED"
						ws.stateVersion = nextWSVer
						close(run.done)
						s.mu.Unlock()
						return OperationResult{}, fmt.Errorf("persist aborted run: %w", err)
					}
					if err := s.journal.UpsertWorkspace(context.Background(), wsUpdateSnap); err != nil {
						s.markJournalWorkspaceUnresolved(wsUpdateSnap)
						s.mu.Lock()
						run.status = "UNRESOLVED"
						run.result = nil
						run.cancel = nil
						ws.state = "UNRESOLVED"
						ws.stateVersion = nextWSVer
						close(run.done)
						s.mu.Unlock()
						return OperationResult{}, fmt.Errorf("persist ready workspace: %w", err)
					}
				}
				s.mu.Lock()
				delete(s.runs, runID)
				delete(s.attemptRun, owner)
				run.status = "ABORTED"
				run.cancel = nil
				ws.state = "READY"
				ws.stateVersion = nextWSVer
				close(run.done)
				s.mu.Unlock()
				return OperationResult{}, callErr
			}
			status := "CANCELLED"
			failureCode := "CANCELLED"
			if !canceled {
				if errors.Is(callErr, context.DeadlineExceeded) {
					status = "BUILD_TIMEOUT"
					failureCode = "BUILD_TIMEOUT"
				} else {
					status = "SYSTEM_ERROR"
					failureCode = "PRE_LAUNCH_FAILED"
					if callErr != nil {
						var bcErr *BackendControlError
						if errors.As(callErr, &bcErr) && bcErr.Code != "" {
							failureCode = bcErr.Code
						}
					}
				}
			}
			evidence := struct {
				RunID            string `json:"runId"`
				Status           string `json:"status"`
				NotLaunched      bool   `json:"notLaunched"`
				ConsumeAttempted bool   `json:"consumeAttempted"`
				GrantConsumed    bool   `json:"grantConsumed"`
			}{
				RunID:            runID,
				Status:           status,
				NotLaunched:      true,
				ConsumeAttempted: consumeAttempted,
				GrantConsumed:    grantConsumed,
			}
			raw, _ := json.Marshal(evidence)
			sum := sha256.Sum256(raw)
			digest := hex.EncodeToString(sum[:])
			payload := &runResultPayload{
				RunID:               runID,
				Status:              status,
				ResultDigest:        digest,
				ArtifactDisposition: "NOT_REQUIRED",
				FailureCode:         failureCode,
			}
			if s.journal != nil {
				buildRunJournal.GrantID = lastGrantID
				buildRunJournal.State = status
				buildRunJournal.TerminationVerified = true
				buildRunJournal.ResultDigest = digest
				buildRunJournal.ArtifactDisposition = "NOT_REQUIRED"
				buildRunJournal.FailureCode = failureCode
				wsUpdateSnap.State = WorkspaceStateResultReady
				if err := s.journal.UpsertRun(context.Background(), buildRunJournal); err != nil {
					s.markJournalWorkspaceUnresolved(wsUpdateSnap)
					s.mu.Lock()
					run.status = "UNRESOLVED"
					run.result = nil
					run.cancel = nil
					ws.state = "UNRESOLVED"
					ws.stateVersion = nextWSVer
					close(run.done)
					s.mu.Unlock()
					return OperationResult{}, fmt.Errorf("persist pre-launch run: %w", err)
				}
				if err := s.journal.UpsertWorkspace(context.Background(), wsUpdateSnap); err != nil {
					s.markJournalWorkspaceUnresolved(wsUpdateSnap)
					s.mu.Lock()
					run.status = "UNRESOLVED"
					run.result = nil
					run.cancel = nil
					ws.state = "UNRESOLVED"
					ws.stateVersion = nextWSVer
					close(run.done)
					s.mu.Unlock()
					return OperationResult{}, fmt.Errorf("persist pre-launch workspace: %w", err)
				}
			}
			s.mu.Lock()
			run.status = status
			run.result = payload
			run.cancel = nil
			ws.state = "RESULT_READY"
			ws.stateVersion = nextWSVer
			close(run.done)
			s.mu.Unlock()

			if !canceled && !errors.Is(callErr, context.DeadlineExceeded) && callErr != nil {
				return OperationResult{}, callErr
			}
			return OperationResult{
				StatusCode: http.StatusOK,
				Data: map[string]any{
					"runId":               runID,
					"state":               status,
					"resultDigest":        digest,
					"artifactDisposition": "NOT_REQUIRED",
					"failureCode":         failureCode,
				},
			}, nil
		}

		var input build.Input
		if s.resolveWithWorkspace != nil {
			input, err = s.resolveWithWorkspace(runCtx, peer, env, req, localPath)
		} else {
			input, err = s.resolve(runCtx, peer, env, req)
		}
		if err != nil {
			return finishPreLaunch(err, false, false)
		}
		if s.scratchProvider != nil {
			input.WorkspacePath = daemonPath
			if ws.scratch != nil {
				input.WorkspaceQuotaEnforced = ws.scratch.QuotaEnforced
				input.WorkspaceQuotaLimitBytes = ws.scratch.EffectiveLimitBytes
				input.WorkspaceQuotaUsageBytes = ws.scratch.ObservedUsageBytes
				input.WorkspaceQgroupID = ws.scratch.QgroupIdentity
			}
		} else if input.WorkspacePath == "" && daemonPath != "" {
			input.WorkspacePath = daemonPath
		}
		if processUID != 0 && processGID != 0 {
			input.ProcessUID = processUID
			input.ProcessGID = processGID
		}
		if input.DeadlineAt.IsZero() {
			input.DeadlineAt = deadline
		}

		consumeAttempted := false
		grantConsumed := false
		if s.backendAuth != nil {
			epoch := s.fencingEpoch()
			if !canonicalPositiveDecimal(epoch) {
				return finishPreLaunch(fmt.Errorf("host agent fencing epoch unavailable"), false, false)
			}
			grantCtx, cancelGrant := context.WithTimeout(runCtx, defaultBackendCallTimeout)
			defer cancelGrant()

			issueResp, err := s.backendAuth.IssueLaunchGrant(grantCtx, LaunchGrantIssuanceRequest{
				RequestID:                "grant-issue-" + req.BuildAttemptID + "-g" + req.Generation,
				WorkspaceAuthorizationID: authID,
				FencingEpoch:             epoch,
				ExecutionID:              req.ExecutionID,
				BuildJobID:               buildJobID,
				BuildAttemptID:           req.BuildAttemptID,
				Generation:               req.Generation,
				WorkerID:                 peer.WorkerID(),
				WorkerBootID:             req.WorkerBootID,
				LeaseID:                  req.Lease.LeaseID,
				LeaseToken:               req.Lease.LeaseToken,
				WorkspaceID:              wsID,
				PolicyDigestHex:          s.policyDigest,
			})
			if err != nil {
				return finishPreLaunch(err, false, false)
			}
			if issueResp.CurrentUsability != "USABLE" {
				code := issueResp.CurrentUsability
				if issueResp.CurrentUsabilityCode != nil && *issueResp.CurrentUsabilityCode != "" {
					code = *issueResp.CurrentUsabilityCode
				}
				return finishPreLaunch(fmt.Errorf("%w: launch grant not usable (%s)", ErrProtocolRequest, code), false, false)
			}
			lastGrantID = issueResp.GrantID
			s.mu.Lock()
			if curWS, ok := s.workspaces[wsID]; ok {
				curWS.lastGrantID = lastGrantID
			}
			s.mu.Unlock()
			if s.journal != nil {
				buildRunJournal.GrantID = lastGrantID
				if err := s.journal.UpsertRun(grantCtx, buildRunJournal); err != nil {
					return finishPreLaunch(fmt.Errorf("persist launch grant id: %w", err), false, false)
				}
			}

			s.mu.Lock()
			canceledBeforeConsume := len(run.cancellations) > 0 || runCtx.Err() == context.Canceled
			s.mu.Unlock()
			if canceledBeforeConsume {
				return finishPreLaunch(context.Canceled, false, false)
			}

			consumeAttempted = true
			if _, err := s.backendAuth.ConsumeLaunchGrant(grantCtx, issueResp.GrantID, LaunchGrantConsumptionRequest{
				RequestID:                "grant-consume-" + req.BuildAttemptID + "-g" + req.Generation,
				FencingEpoch:             epoch,
				WorkspaceAuthorizationID: authID,
				ExecutionID:              req.ExecutionID,
				BuildJobID:               buildJobID,
				BuildAttemptID:           req.BuildAttemptID,
				Generation:               req.Generation,
				WorkspaceID:              wsID,
				PermitDigestHex:          issueResp.Permit.DigestHex,
			}); err != nil {
				return finishPreLaunch(err, true, false)
			}
			grantConsumed = true
			if s.journal != nil {
				buildRunJournal.GrantID = lastGrantID
				buildRunJournal.State = RunStateGrantConsumed
				if err := s.journal.UpsertRun(context.Background(), buildRunJournal); err != nil {
					return finishPreLaunch(fmt.Errorf("persist grant consumed: %w", err), true, true)
				}
			}
		}

		s.mu.Lock()
		preCancel := len(run.cancellations) > 0 || runCtx.Err() == context.Canceled
		preDeadline := runCtx.Err() == context.DeadlineExceeded
		s.mu.Unlock()
		if preCancel {
			return finishPreLaunch(context.Canceled, consumeAttempted, grantConsumed)
		}
		if preDeadline {
			return finishPreLaunch(context.DeadlineExceeded, consumeAttempted, grantConsumed)
		}

		if s.journal != nil {
			buildRunJournal.GrantID = lastGrantID
			buildRunJournal.State = RunStateRunning
			if err := s.journal.UpsertRun(context.Background(), buildRunJournal); err != nil {
				return finishPreLaunch(fmt.Errorf("persist running state: %w", err), consumeAttempted, grantConsumed)
			}
		}

		res := s.runner.RunBuild(runCtx, input)
		if res.StagedArtifact != nil {
			defer func() {
				_ = res.StagedArtifact.Close()
			}()
		}
		status, failureCode, disposition, digest := classifySandboxResult(runCtx.Err(), res)

		payload := &runResultPayload{
			RunID:               runID,
			Status:              status,
			ResultDigest:        digest,
			ArtifactDisposition: disposition,
			FailureCode:         failureCode,
		}

		nextWSState := "RESULT_READY"
		if status == "UNRESOLVED" {
			nextWSState = "UNRESOLVED"
		}
		s.mu.Lock()
		nextWSVer := ws.stateVersion + 1
		wsDoneSnap := snapshotWorkspaceLocked(ws, nextWSState, nextWSVer)
		s.mu.Unlock()

		if s.journal != nil {
			buildRunJournal.GrantID = lastGrantID
			buildRunJournal.State = status
			buildRunJournal.TerminationVerified = status != "UNRESOLVED"
			buildRunJournal.ResultDigest = digest
			buildRunJournal.ArtifactDisposition = disposition
			buildRunJournal.FailureCode = failureCode
			if err := s.journal.UpsertRun(context.Background(), buildRunJournal); err != nil {
				s.markJournalWorkspaceUnresolved(wsDoneSnap)
				status = "UNRESOLVED"
				failureCode = "JOURNAL_PERSIST_FAILED"
				nextWSState = "UNRESOLVED"
				payload = nil
			} else if err := s.journal.UpsertWorkspace(context.Background(), wsDoneSnap); err != nil {
				s.markJournalWorkspaceUnresolved(wsDoneSnap)
				status = "UNRESOLVED"
				failureCode = "JOURNAL_PERSIST_FAILED"
				nextWSState = "UNRESOLVED"
				payload = nil
			}
		}

		s.mu.Lock()
		run.status = status
		run.result = payload
		run.cancel = nil
		ws.state = nextWSState
		ws.stateVersion = nextWSVer
		close(run.done)
		s.mu.Unlock()

		data := map[string]any{
			"runId":               runID,
			"state":               status,
			"resultDigest":        digest,
			"artifactDisposition": disposition,
		}
		if failureCode != "" {
			data["failureCode"] = failureCode
		}
		return OperationResult{StatusCode: http.StatusOK, Data: data}, nil
	}
}

func (s *BuildSessionStore) GetBuildResultHandler() OperationHandler {
	return func(_ context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[GetBuildResultRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		defer s.mu.Unlock()
		run, ok := s.runs[req.RunID]
		if !ok || run.owner != owner || run.workspaceID != req.WorkspaceID {
			return OperationResult{}, fmt.Errorf("%w: build run ownership mismatch", ErrProtocolRequest)
		}
		if run.result == nil {
			return OperationResult{}, fmt.Errorf("%w: build result not ready", ErrProtocolRequest)
		}
		return OperationResult{StatusCode: http.StatusOK, Data: *run.result}, nil
	}
}

func (s *BuildSessionStore) CancelBuildHandler() OperationHandler {
	return func(_ context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[CancelBuildRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		run, ok := s.runs[req.RunID]
		if !ok || run.owner != owner || run.workspaceID != req.WorkspaceID {
			s.mu.Unlock()
			return OperationResult{}, fmt.Errorf("%w: build run ownership mismatch", ErrProtocolRequest)
		}
		if _, dup := run.cancellations[req.CancellationID]; dup {
			status := run.status
			s.mu.Unlock()
			return OperationResult{
				StatusCode: http.StatusOK,
				Data: map[string]any{
					"runId":            req.RunID,
					"status":           status,
					"cancellationId":   req.CancellationID,
					"accepted":         true,
					"idempotentReplay": true,
				},
			}, nil
		}
		run.cancellations[req.CancellationID] = struct{}{}
		cancel := run.cancel
		status := run.status
		s.mu.Unlock()

		if cancel != nil {
			cancel()
		}
		return OperationResult{
			StatusCode: http.StatusOK,
			Data: map[string]any{
				"runId":          req.RunID,
				"status":         status,
				"cancellationId": req.CancellationID,
				"accepted":       true,
			},
		}, nil
	}
}

// CancelRunByAttempt cancels an active run matching the attempt tuple and waits
// (bounded by ctx) until RunBuild finishes so CommandLoop never reports settlement
// before termination is observed. Safe and idempotent to call after completion.
func (s *BuildSessionStore) CancelRunByAttempt(ctx context.Context, executionID, buildAttemptID string, generation uint64, cancellationID string) (RunSettlement, error) {
	genStr := strconv.FormatUint(generation, 10)
	s.mu.Lock()
	var target *runRecord
	for _, run := range s.runs {
		if run.owner.executionID == executionID && run.owner.buildAttemptID == buildAttemptID && run.owner.generation == genStr {
			target = run
			break
		}
	}
	if target == nil {
		s.mu.Unlock()
		return RunSettlement{Found: false, Status: "NOT_FOUND"}, nil
	}
	if cancellationID != "" {
		target.cancellations[cancellationID] = struct{}{}
	}
	runID := target.runID
	cancel := target.cancel
	done := target.done
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}

	select {
	case <-done:
	case <-ctx.Done():
		return RunSettlement{Found: true, RunID: runID, Status: "RUNNING", Observed: false}, ctx.Err()
	}

	s.mu.Lock()
	status := target.status
	wsID := target.workspaceID
	digest := ""
	if target.result != nil {
		digest = target.result.ResultDigest
	}
	s.mu.Unlock()

	observed := status != "UNRESOLVED" && status != "RUNNING" && digest != ""
	return RunSettlement{
		Found:       true,
		RunID:       runID,
		WorkspaceID: wsID,
		Status:      status,
		DigestHex:   digest,
		Observed:    observed,
	}, nil
}

func (s *BuildSessionStore) releaseWorkspaceLocal(ctx context.Context, workspaceID string) (alreadyReleased bool, cleanupRef string, grantID string, stateVersion uint64, err error) {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return false, "", "", 0, fmt.Errorf("%w: empty workspace id", ErrProtocolRequest)
	}

	s.mu.Lock()
	ws, ok := s.workspaces[workspaceID]
	if !ok {
		s.mu.Unlock()
		if s.journal == nil {
			return false, "", "", 0, fmt.Errorf("%w: workspace %s not found (fail closed)", ErrProtocolRequest, workspaceID)
		}
		jw, jerr := s.journal.GetWorkspace(ctx, workspaceID)
		if jerr != nil {
			return false, "", "", 0, fmt.Errorf("load workspace %s from journal: %w", workspaceID, jerr)
		}
		if jw.State == WorkspaceStateReleased && jw.CleanupVerified {
			return true, jw.CleanupEvidenceRef, "", jw.StateVersion, nil
		}
		if s.scratchProvider != nil && isRecoverableBtrfsScratchWorkspace(jw) {
			owner := attemptOwnerKey{
				workerID:       jw.WorkerID,
				executionID:    jw.ExecutionID,
				buildAttemptID: jw.BuildAttemptID,
				generation:     jw.Generation,
			}
			sw := build.ScratchWorkspace{
				Path:                jw.DaemonPath,
				WorkerPath:          jw.LocalPath,
				OwnerIdentity:       attemptScratchIdentity(owner),
				AccessUID:           jw.AccessUID,
				AccessGID:           jw.AccessGID,
				QuotaEnforced:       jw.QuotaEnforced,
				EffectiveLimitBytes: jw.EffectiveLimitBytes,
				QgroupIdentity:      jw.ScratchQgroup,
			}
			relErr := s.scratchProvider.Release(ctx, sw)
			if relErr != nil && jw.State == WorkspaceStateReleasing {
				if verifier, ok := s.scratchProvider.(interface {
					ConfirmReleased(context.Context, build.ScratchWorkspace) error
				}); ok {
					relErr = verifier.ConfirmReleased(ctx, sw)
				}
			}
			if relErr != nil {
				s.markJournalWorkspaceUnresolved(jw)
				return false, "", "", 0, fmt.Errorf("release journal scratch workspace: %w", relErr)
			}
			cleanupRef = "recovery:btrfs:" + strings.ReplaceAll(jw.ScratchQgroup, "/", "-") + ":removed"
			if err := s.journal.MarkWorkspaceReleased(context.Background(), jw.WorkspaceID, cleanupRef); err != nil {
				s.markJournalWorkspaceUnresolved(jw)
				return false, "", "", 0, fmt.Errorf("persist released journal workspace: %w", err)
			}
			return false, cleanupRef, "", jw.StateVersion + 1, nil
		}
		return false, "", "", 0, fmt.Errorf("%w: workspace %s cannot be safely released from journal (state=%s quotaPolicy=%s)", ErrProtocolRequest, workspaceID, jw.State, jw.QuotaPolicy)
	}

	if ws.state == "RELEASED" {
		stateVersion = ws.stateVersion
		grantID = ws.lastGrantID
		s.mu.Unlock()
		return true, "", grantID, stateVersion, nil
	}
	if ws.state == "BUILDING" || ws.state == "RELEASING" || ws.state == "UNRESOLVED" || len(ws.activeUseLeases) > 0 {
		s.mu.Unlock()
		return false, "", "", 0, fmt.Errorf("%w: workspace in use or unresolved", ErrProtocolRequest)
	}
	prevState := ws.state
	prevVer := ws.stateVersion
	ws.state = "RELEASING"
	ws.stateVersion++
	wsSnap := snapshotWorkspaceLocked(ws, ws.state, ws.stateVersion)
	localPath := ws.localPath
	scratch := ws.scratch
	grantID = ws.lastGrantID
	s.mu.Unlock()

	if s.journal != nil {
		if err := s.journal.UpsertWorkspace(ctx, wsSnap); err != nil {
			s.mu.Lock()
			ws.state = prevState
			ws.stateVersion = prevVer
			s.mu.Unlock()
			return false, "", "", 0, fmt.Errorf("persist releasing workspace: %w", err)
		}
	}

	cleanupRef = "dir:" + wsSnap.WorkspaceID + ":removed"
	if s.scratchProvider != nil && scratch != nil {
		if scratch.QgroupIdentity != "" {
			cleanupRef = "btrfs:" + scratch.QgroupIdentity + ":removed"
		} else {
			cleanupRef = "scratch:" + wsSnap.WorkspaceID + ":removed"
		}
		if err := s.scratchProvider.Release(ctx, *scratch); err != nil {
			s.markJournalWorkspaceUnresolved(wsSnap)
			s.mu.Lock()
			ws.state = "UNRESOLVED"
			ws.stateVersion++
			s.mu.Unlock()
			return false, "", "", 0, fmt.Errorf("release scratch workspace: %w", err)
		}
	} else if localPath != "" {
		safePath, err := s.safeHostWorkspacePath(wsSnap.WorkspaceID)
		if err != nil || safePath != localPath {
			s.markJournalWorkspaceUnresolved(wsSnap)
			s.mu.Lock()
			ws.state = "UNRESOLVED"
			ws.stateVersion++
			s.mu.Unlock()
			return false, "", "", 0, fmt.Errorf("%w: unsafe release path", ErrProtocolRequest)
		}
		if err := os.RemoveAll(safePath); err != nil {
			s.markJournalWorkspaceUnresolved(wsSnap)
			s.mu.Lock()
			ws.state = "UNRESOLVED"
			ws.stateVersion++
			s.mu.Unlock()
			return false, "", "", 0, fmt.Errorf("remove workspace directory: %w", err)
		}
	}

	if s.journal != nil {
		if err := s.journal.MarkWorkspaceReleased(context.Background(), wsSnap.WorkspaceID, cleanupRef); err != nil {
			s.markJournalWorkspaceUnresolved(wsSnap)
			s.mu.Lock()
			ws.state = "UNRESOLVED"
			ws.stateVersion++
			s.mu.Unlock()
			return false, "", "", 0, fmt.Errorf("persist released workspace: %w", err)
		}
	}

	s.mu.Lock()
	ws.state = "RELEASED"
	ws.stateVersion++
	stateVersion = ws.stateVersion
	s.mu.Unlock()
	return false, cleanupRef, grantID, stateVersion, nil
}

func (s *BuildSessionStore) ReleaseWorkspaceHandler() OperationHandler {
	return func(ctx context.Context, peer AuthenticatedPeer, _ RequestEnvelope, body []byte) (OperationResult, error) {
		req, err := DecodeRequest[ReleaseWorkspaceRequest](body)
		if err != nil {
			return OperationResult{}, err
		}
		owner := attemptOwnerKey{
			workerID:       peer.WorkerID(),
			executionID:    req.ExecutionID,
			buildAttemptID: req.BuildAttemptID,
			generation:     req.Generation,
		}

		s.mu.Lock()
		ws, ok := s.workspaces[req.WorkspaceID]
		if !ok || ws.owner != owner {
			s.mu.Unlock()
			return OperationResult{}, fmt.Errorf("%w: workspace ownership mismatch", ErrProtocolRequest)
		}
		s.mu.Unlock()

		alreadyReleased, cleanupRef, grantID, stateVersion, err := s.releaseWorkspaceLocal(ctx, req.WorkspaceID)
		if err != nil {
			return OperationResult{}, err
		}
		if alreadyReleased {
			return OperationResult{
				StatusCode: http.StatusOK,
				Data: map[string]any{
					"workspaceId":  req.WorkspaceID,
					"state":        "RELEASED",
					"stateVersion": strconv.FormatUint(stateVersion, 10),
				},
			}, nil
		}

		if s.backendAuth != nil && grantID != "" {
			if settler, ok := s.backendAuth.(launchGrantSettler); ok {
				epoch := s.fencingEpoch()
				sum := sha256.Sum256([]byte(req.WorkspaceID + "\x00" + grantID + "\x00" + cleanupRef + "\x00" + req.ReleaseReason))
				evidenceRef := strings.Map(func(r rune) rune {
					if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == ':' || r == '-' {
						return r
					}
					return '_'
				}, cleanupRef)
				if len(evidenceRef) > 128 {
					evidenceRef = evidenceRef[:128]
				}
				settleCtx, cancelSettle := context.WithTimeout(ctx, defaultBackendCallTimeout)
				_, settleErr := settler.SettleLaunchGrant(settleCtx, grantID, LaunchGrantSettlementRequest{
					FencingEpoch:      epoch,
					EvidenceDigestHex: hex.EncodeToString(sum[:]),
					EvidenceReference: evidenceRef,
					ReleaseReason:     req.ReleaseReason,
				})
				cancelSettle()
				if settleErr != nil {
					var beErr *BackendControlError
					if !(req.ReleaseReason != "BUILD_COMPLETE" && errors.As(settleErr, &beErr) && beErr.Code == "GRANT_NOT_SETTLEABLE") {
						return OperationResult{}, fmt.Errorf("settle launch grant after workspace release: %w", settleErr)
					}
				}
			}
		}

		return OperationResult{
			StatusCode: http.StatusOK,
			Data: map[string]any{
				"workspaceId":  req.WorkspaceID,
				"state":        "RELEASED",
				"stateVersion": strconv.FormatUint(stateVersion, 10),
			},
		}, nil
	}
}

// NewSessionBuildHTTPHandler exposes the Step 3 Build lifecycle operations on /v1.
func NewSessionBuildHTTPHandler(store *BuildSessionStore) http.Handler {
	return NewProtocolHandler(map[string]OperationHandler{
		"AcquireWorkspace":  store.AcquireWorkspaceHandler(),
		"BeginWorkspaceUse": store.BeginWorkspaceUseHandler(),
		"EndWorkspaceUse":   store.EndWorkspaceUseHandler(),
		"RunBuild":          store.RunBuildHandler(),
		"GetBuildResult":    store.GetBuildResultHandler(),
		"CancelBuild":       store.CancelBuildHandler(),
		"ReleaseWorkspace":  store.ReleaseWorkspaceHandler(),
	})
}

func snapshotWorkspaceLocked(ws *workspaceRecord, state string, version uint64) JournalWorkspace {
	out := JournalWorkspace{
		WorkspaceID:         ws.workspaceID,
		WorkerID:            ws.owner.workerID,
		ExecutionID:         ws.owner.executionID,
		BuildJobID:          ws.buildJobID,
		BuildAttemptID:      ws.owner.buildAttemptID,
		Generation:          ws.owner.generation,
		WorkerBootID:        ws.workerBootID,
		AuthorizationID:     ws.authorizationID,
		LocalPath:           ws.localPath,
		DaemonPath:          ws.daemonPath,
		WorkerPath:          ws.workerPath,
		QuotaPolicy:         ws.quotaPolicy,
		RequestedLimitBytes: ws.requestedLimitBytes,
		ToolchainPolicy:     ws.toolchainPolicy,
		State:               state,
		StateVersion:        version,
	}
	if ws.scratch != nil {
		out.AccessUID = ws.scratch.AccessUID
		out.AccessGID = ws.scratch.AccessGID
		out.EffectiveLimitBytes = ws.scratch.EffectiveLimitBytes
		out.QuotaEnforced = ws.scratch.QuotaEnforced
		out.ScratchQgroup = ws.scratch.QgroupIdentity
		out.ScratchSubvolumeID = parseSubvolumeIDFromQgroup(ws.scratch.QgroupIdentity)
	}
	return out
}

func parseSubvolumeIDFromQgroup(qgroup string) uint64 {
	qgroup = strings.TrimSpace(qgroup)
	if !strings.HasPrefix(qgroup, "0/") {
		return 0
	}
	id, err := strconv.ParseUint(strings.TrimPrefix(qgroup, "0/"), 10, 64)
	if err != nil {
		return 0
	}
	return id
}

func (s *BuildSessionStore) markJournalWorkspaceUnresolved(ws JournalWorkspace) {
	if s.journal == nil || ws.WorkspaceID == "" {
		return
	}
	ws.State = WorkspaceStateUnresolved
	if ws.StateVersion == 0 {
		ws.StateVersion = 1
	}
	_ = s.journal.UpsertWorkspace(context.Background(), ws)
}

// IsWorkspaceReleased reports whether the workspace cleanup is durably verified.
func (s *BuildSessionStore) IsWorkspaceReleased(ctx context.Context, workspaceID string) bool {
	workspaceID = strings.TrimSpace(workspaceID)
	if workspaceID == "" {
		return false
	}
	s.mu.Lock()
	ws, ok := s.workspaces[workspaceID]
	memReleased := ok && ws.state == "RELEASED"
	s.mu.Unlock()
	if ok && !memReleased {
		return false
	}
	if s.journal != nil {
		jw, err := s.journal.GetWorkspace(ctx, workspaceID)
		return err == nil && jw.State == WorkspaceStateReleased && jw.CleanupVerified
	}
	return memReleased
}
