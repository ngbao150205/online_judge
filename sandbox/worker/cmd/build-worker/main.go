// Command build-worker is the production Go worker entrypoint for STEP 63 P2.
// It maintains an mTLS Control registration with the Backend WorkerGateway,
// handles graceful shutdown via SIGINT/SIGTERM, and executes claimed build
// attempts with periodic lease renewal and Host Agent UDS binding.
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	workerv1 "kltn-worker/gen/judge/worker/v1"
	"kltn-worker/internal/build"
)

type config struct {
	target               string
	serverName           string
	caFile               string
	certFile             string
	keyFile              string
	hostAgentSocket      string
	hostAgentTimeout     time.Duration
	workerID             string
	bootID               string
	hostID               string
	profile              string
	capability           string
	maxSlots             uint64
	leaseRenewInterval   time.Duration
	shutdownTimeout      time.Duration
	quotaPolicy          string
	workspaceQuotaBytes  int64
	resourcePolicyID     string
	sqsQueueURL          string
	sqsEndpointURL       string
	awsRegion            string
	sqsWaitTimeSeconds   int
	sqsVisibilityTimeout int
	sqsMaxBackoff        time.Duration
	metricsListen        string
}

type attemptParams struct {
	executionID    string
	buildJobID     string
	attemptID      string
	generation     uint64
	idempotencyKey string
	targetProfile  string
	sourceRef      string
	expectedSHA256 string
}

type attemptOutcome struct {
	ExecutionID       string `json:"executionId"`
	BuildJobID        string `json:"buildJobId"`
	AttemptID         string `json:"attemptId"`
	Generation        uint64 `json:"generation"`
	LeaseID           string `json:"leaseId"`
	SourceHash        string `json:"sourceHash"`
	Renewals          uint64 `json:"renewals"`
	WorkspaceID       string `json:"workspaceId,omitempty"`
	RunID             string `json:"runId,omitempty"`
	BuildStatus       string `json:"buildStatus,omitempty"`
	ArtifactID        string `json:"artifactId,omitempty"`
	ArtifactSHA256    string `json:"artifactSha256,omitempty"`
	ArtifactSizeBytes uint64 `json:"artifactSizeBytes,omitempty"`
	ArtifactLifecycle string `json:"artifactLifecycle,omitempty"`
	BuildJobStatus    string `json:"buildJobStatus,omitempty"`
	ReportDisposition string `json:"reportDisposition,omitempty"`
}

func parseFlags() (config, attemptParams) {
	var cfg config
	var attempt attemptParams

	flag.StringVar(&cfg.target, "target", "", "Backend gRPC address")
	flag.StringVar(&cfg.serverName, "server-name", "localhost", "TLS server name for Backend gRPC")
	flag.StringVar(&cfg.caFile, "ca", "", "Worker control CA PEM path")
	flag.StringVar(&cfg.certFile, "cert", "", "Worker client certificate PEM path")
	flag.StringVar(&cfg.keyFile, "key", "", "Worker client private key PEM path")
	flag.StringVar(&cfg.hostAgentSocket, "host-agent-socket", "", "Host Agent UDS socket path")
	flag.DurationVar(&cfg.hostAgentTimeout, "host-agent-timeout", 150*time.Second, "Timeout for synchronous Host Agent UDS operations")
	flag.StringVar(&cfg.workerID, "worker-id", "", "Provisioned Worker ID")
	flag.StringVar(&cfg.bootID, "boot-id", "", "Worker boot identity")
	flag.StringVar(&cfg.hostID, "host-id", "", "Stable host identity")
	flag.StringVar(&cfg.profile, "profile", "", "Provisioned build profile")
	flag.StringVar(&cfg.capability, "capability", "", "Provisioned build capability")
	flag.Uint64Var(&cfg.maxSlots, "max-slots", 1, "Maximum concurrent build slots")
	flag.DurationVar(&cfg.leaseRenewInterval, "lease-renew-interval", 15*time.Second, "Interval between build lease renewals")
	flag.DurationVar(&cfg.shutdownTimeout, "shutdown-timeout", 10*time.Second, "Graceful shutdown timeout")
	flag.StringVar(&cfg.quotaPolicy, "quota-policy", "default", "Host Agent workspace quota policy")
	flag.Int64Var(&cfg.workspaceQuotaBytes, "workspace-quota-bytes", 134217728, "Requested Btrfs workspace quota in bytes")
	flag.StringVar(&cfg.resourcePolicyID, "resource-policy-id", "default", "Host Agent resource policy ID")
	flag.StringVar(&cfg.sqsQueueURL, "sqs-queue-url", "", "Standard SQS Build Command queue URL (defaults to BUILD_COMMAND_QUEUE_URL when not running single-shot)")
	flag.StringVar(&cfg.sqsEndpointURL, "sqs-endpoint-url", envOrDefault("SQS_ENDPOINT_URL", ""), "Optional SQS endpoint URL override")
	flag.StringVar(&cfg.awsRegion, "aws-region", envOrDefault("AWS_REGION", "ap-southeast-1"), "AWS region for Build Command SQS consumer")
	flag.IntVar(&cfg.sqsWaitTimeSeconds, "sqs-wait-time-seconds", 20, "SQS long-poll wait time seconds (0-20)")
	flag.IntVar(&cfg.sqsVisibilityTimeout, "sqs-visibility-timeout", 60, "SQS message visibility timeout seconds (15-43200)")
	flag.DurationVar(&cfg.sqsMaxBackoff, "sqs-max-backoff", 60*time.Second, "Maximum retry visibility backoff for Build Command SQS consumer")
	flag.StringVar(&cfg.metricsListen, "metrics-listen", envOrDefault("BUILD_WORKER_METRICS_LISTEN", ""), "Optional HTTP listen address for /metrics (disabled when empty)")

	flag.StringVar(&attempt.executionID, "execution-id", "", "Optional single-shot execution ID")
	flag.StringVar(&attempt.buildJobID, "build-job-id", "", "Optional single-shot build job ID")
	flag.StringVar(&attempt.attemptID, "attempt-id", "", "Optional single-shot attempt ID")
	flag.Uint64Var(&attempt.generation, "generation", 1, "Fencing generation for single-shot attempt")
	flag.StringVar(&attempt.idempotencyKey, "idempotency-key", "", "Idempotency key for single-shot attempt")
	flag.StringVar(&attempt.targetProfile, "target-profile", "", "Target profile for single-shot attempt")
	flag.StringVar(&attempt.sourceRef, "source-ref", "", "Immutable source ref for single-shot attempt")
	flag.StringVar(&attempt.expectedSHA256, "expected-sha256", "", "Expected source SHA-256 hex")

	flag.Parse()
	if strings.TrimSpace(cfg.sqsQueueURL) == "" && !hasSingleShotAttemptFlags(attempt) {
		cfg.sqsQueueURL = envOrDefault("BUILD_COMMAND_QUEUE_URL", "")
	}
	return cfg, attempt
}

func validateConfig(cfg config) error {
	required := []struct {
		name  string
		value string
	}{
		{"target", cfg.target},
		{"ca", cfg.caFile},
		{"cert", cfg.certFile},
		{"key", cfg.keyFile},
		{"host-agent-socket", cfg.hostAgentSocket},
		{"worker-id", cfg.workerID},
		{"boot-id", cfg.bootID},
		{"host-id", cfg.hostID},
		{"profile", cfg.profile},
		{"capability", cfg.capability},
		{"quota-policy", cfg.quotaPolicy},
		{"resource-policy-id", cfg.resourcePolicyID},
	}
	for _, field := range required {
		if strings.TrimSpace(field.value) == "" {
			return fmt.Errorf("missing required flag --%s", field.name)
		}
	}
	if cfg.maxSlots == 0 {
		return errors.New("--max-slots must be greater than 0")
	}
	if cfg.leaseRenewInterval <= 0 {
		return errors.New("--lease-renew-interval must be positive")
	}
	if cfg.shutdownTimeout <= 0 {
		return errors.New("--shutdown-timeout must be positive")
	}
	if cfg.hostAgentTimeout <= 0 {
		return errors.New("--host-agent-timeout must be positive")
	}
	if cfg.workspaceQuotaBytes <= 0 {
		return errors.New("--workspace-quota-bytes must be greater than 0")
	}
	if contract, ok := build.NodeContractForProfile(cfg.profile); ok {
		if cfg.capability != contract.Capability || cfg.workspaceQuotaBytes > build.NodeBuildMaxWorkspaceBytes {
			return errors.New("Node worker requires exact capability and workspace quota <= 96 MiB")
		}
	} else if cfg.capability == "javascript.node24" || cfg.capability == "typescript.tsc59" {
		return errors.New("Node capability requires exact Node profile")
	}
	if strings.TrimSpace(cfg.metricsListen) != "" {
		if _, _, err := net.SplitHostPort(strings.TrimSpace(cfg.metricsListen)); err != nil {
			return fmt.Errorf("invalid --metrics-listen: %w", err)
		}
	}
	if err := validateSQSConfig(cfg); err != nil {
		return err
	}
	return nil
}

func loadTLSConfig(caFile, certFile, keyFile, serverName string) (*tls.Config, error) {
	caPEM, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("read CA PEM: %w", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		return nil, errors.New("CA PEM is invalid")
	}
	identity, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("load worker identity: %w", err)
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS12,
		RootCAs:      roots,
		Certificates: []tls.Certificate{identity},
		ServerName:   serverName,
	}, nil
}

func verifySourceDigest(payload []byte, expectedHex string) (string, error) {
	sum := sha256.Sum256(payload)
	actualHex := hex.EncodeToString(sum[:])
	expected := strings.ToLower(strings.TrimSpace(expectedHex))
	if expected == "" {
		return actualHex, errors.New("expected SHA-256 digest is empty")
	}
	if actualHex != expected {
		return actualHex, fmt.Errorf("source digest mismatch: got %s, want %s", actualHex, expected)
	}
	return actualHex, nil
}

func stageSourceFile(workspaceDir, relPath string, payload []byte) error {
	if !filepath.IsAbs(workspaceDir) || filepath.Clean(workspaceDir) != workspaceDir {
		return errors.New("workspace path from host agent must be absolute and clean")
	}
	if relPath == "" || strings.HasPrefix(relPath, "/") || strings.ContainsAny(relPath, "\\\x00\r\n") {
		return errors.New("invalid source relative path")
	}
	cleanRel := filepath.Clean(filepath.FromSlash(relPath))
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		return errors.New("source relative path escapes workspace")
	}
	rootInfo, err := os.Lstat(workspaceDir)
	if err != nil || !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("workspace directory invalid or symlink: %s", workspaceDir)
	}
	destPath := filepath.Join(workspaceDir, cleanRel)
	relCheck, err := filepath.Rel(workspaceDir, destPath)
	if err != nil || relCheck != cleanRel {
		return errors.New("staged source path escaped workspace root")
	}
	if parentRel := filepath.Dir(cleanRel); parentRel != "." {
		cur := workspaceDir
		for _, seg := range strings.Split(parentRel, string(filepath.Separator)) {
			cur = filepath.Join(cur, seg)
			if err := os.Mkdir(cur, 0o750); err != nil && !errors.Is(err, os.ErrExist) {
				return fmt.Errorf("create source parent dir: %w", err)
			}
			segInfo, err := os.Lstat(cur)
			if err != nil || !segInfo.IsDir() || segInfo.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("source parent path invalid or symlink: %s", cur)
			}
		}
	}
	f, err := os.OpenFile(destPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o640)
	if err != nil {
		return fmt.Errorf("open staged source file: %w", err)
	}
	n, writeErr := f.Write(payload)
	syncErr := f.Sync()
	closeErr := f.Close()
	if writeErr == nil && n != len(payload) {
		writeErr = errors.New("short write")
	}
	// Durability errors can arrive at sync or close rather than write.
	return errors.Join(wrapSourceStageError("write", writeErr),
		wrapSourceStageError("sync", syncErr), wrapSourceStageError("close", closeErr))
}

func newUUIDv4() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}

func sourceRelativePathForLanguage(language string) (string, error) {
	if contract, ok := build.NodeContractForLanguage(language); ok {
		return contract.SourcePath, nil
	}
	if contract, ok := build.JavaOrGoContractForLanguage(language); ok {
		return contract.SourcePath, nil
	}
	switch strings.ToLower(strings.TrimSpace(language)) {
	case "c":
		return "main.c", nil
	case "cpp":
		return "main.cpp", nil
	case "python":
		return "main.py", nil
	default:
		return "", fmt.Errorf("unsupported build language %q for source filename", language)
	}
}

func executeAttempt(
	ctx context.Context,
	client workerv1.WorkerGatewayClient,
	hostAgent *hostAgentClient,
	workerBootID string,
	connection *workerv1.ConnectionMetadata,
	attempt attemptParams,
	renewInterval time.Duration,
	quotaPolicy string,
	workspaceQuotaBytes int64,
	resourcePolicyID string,
	slots *localSlotTracker,
) (outcome attemptOutcome, retErr error) {
	if slots == nil {
		slots = newLocalSlotTracker(0, nil)
	}
	if err := slots.Reserve(attempt.attemptID); err != nil {
		return attemptOutcome{}, err
	}
	var (
		cleanupRelease     func(reason string) (string, error)
		cleanupReason      = "BUILD_FAILED"
		cleanupEndUse      func() error
		cleanupFailed      bool
		cleanupFailureCode string
		cleanupExtraErr    error
	)
	defer func() {
		slots.EnterResetting(cleanupReason, attempt.attemptID)
		if cleanupExtraErr != nil {
			retErr = errors.Join(retErr, cleanupExtraErr)
		}
		if cleanupEndUse != nil {
			if endErr := cleanupEndUse(); endErr != nil {
				cleanupFailed = true
				if cleanupFailureCode == "" {
					cleanupFailureCode = "END_WORKSPACE_USE_FAILED"
				}
				retErr = errors.Join(retErr, endErr)
			}
		}
		if cleanupRelease != nil {
			if code, relErr := cleanupRelease(cleanupReason); relErr != nil {
				cleanupFailed = true
				if cleanupFailureCode == "" {
					cleanupFailureCode = code
				}
				retErr = errors.Join(retErr, relErr)
			}
		}
		if cleanupFailed {
			slots.Quarantine(cleanupFailureCode, attempt.attemptID)
		} else {
			slots.FinishReset(cleanupReason, attempt.attemptID)
		}
	}()

	ref := &workerv1.AttemptRef{
		ExecutionId:       attempt.executionID,
		BuildJobId:        attempt.buildJobID,
		AttemptId:         attempt.attemptID,
		FencingGeneration: attempt.generation,
	}

	claimReq := &workerv1.BuildClaimRequest{
		Connection:     connection,
		Attempt:        ref,
		RequestId:      fmt.Sprintf("bw-claim-%s-g%d", attempt.attemptID, attempt.generation),
		IdempotencyKey: attempt.idempotencyKey,
		TargetProfile:  attempt.targetProfile,
	}
	claim, err := client.ClaimBuildAttempt(ctx, claimReq)
	if err != nil {
		return attemptOutcome{}, fmt.Errorf("claim build attempt: %w", err)
	}
	if claim.GetDisposition() != workerv1.ClaimDisposition_CLAIMED || claim.GetLeaseId() == "" || claim.GetLeaseToken() == "" {
		return attemptOutcome{}, &claimRejectedError{
			disposition:   claim.GetDisposition(),
			safeErrorCode: claim.GetSafeErrorCode(),
		}
	}

	workCtx, cancelWork := context.WithCancelCause(ctx)
	defer cancelWork(nil)
	renewCtx, cancelRenew := context.WithCancel(ctx)
	renewDone := make(chan renewResult, 1)
	go func() {
		defer close(renewDone)
		renewDone <- runLeaseRenewLoop(
			renewCtx,
			renewInterval,
			connection,
			ref,
			attempt.attemptID,
			claim.GetLeaseId(),
			claim.GetLeaseToken(),
			attempt.generation,
			func(callCtx context.Context, req *workerv1.RenewLeaseRequest) (*workerv1.LeaseResponse, error) {
				return client.RenewBuildLease(callCtx, req)
			},
			cancelWork,
		)
	}()
	renewStopped := false
	stopRenew := func() renewResult {
		cancelRenew()
		renewStopped = true
		return <-renewDone
	}
	defer func() {
		if !renewStopped {
			cancelRenew()
			<-renewDone
		}
	}()

	inputResp, fetchErr := client.FetchBuildInput(workCtx, &workerv1.BuildInputRequest{
		Connection: connection,
		Attempt:    ref,
		RequestId:  fmt.Sprintf("bw-fetch-%s", attempt.attemptID),
		LeaseId:    claim.GetLeaseId(),
		SourceRef:  attempt.sourceRef,
		LeaseToken: claim.GetLeaseToken(),
	})
	if fetchErr != nil {
		if cause := context.Cause(workCtx); cause != nil && !errors.Is(cause, context.Canceled) {
			return attemptOutcome{}, cause
		}
		return attemptOutcome{}, fmt.Errorf("fetch build input: %w", fetchErr)
	}

	actualHash, err := verifySourceDigest(inputResp.GetSource(), attempt.expectedSHA256)
	if err != nil {
		return attemptOutcome{}, err
	}
	if expectedFromBackend := hex.EncodeToString(inputResp.GetExpectedSha256()); expectedFromBackend != actualHash {
		return attemptOutcome{}, fmt.Errorf("backend expected_sha256 mismatch: got %s, source %s", expectedFromBackend, actualHash)
	}
	if inputResp.GetLanguage() == "" || len(inputResp.GetImmutableConfig()) == 0 {
		return attemptOutcome{}, errors.New("build input omitted language or immutable_config")
	}

	outcome = attemptOutcome{
		ExecutionID: attempt.executionID,
		BuildJobID:  attempt.buildJobID,
		AttemptID:   attempt.attemptID,
		Generation:  attempt.generation,
		LeaseID:     claim.GetLeaseId(),
		SourceHash:  actualHash,
	}

	reportAccepted := false
	backendInput := buildBackendInput(attempt, inputResp)
	validatedInput, err := build.ValidateBuildInput(backendInput)
	if err != nil {
		return attemptOutcome{}, fmt.Errorf("validate backend build input: %w", err)
	}

	if !build.ValidateNodeWorkerIdentity(validatedInput.Language, validatedInput.Profile, validatedInput.Artifact.Platform) {
		return attemptOutcome{}, errors.New("Node immutable build identity mismatch")
	}
	if _, isNode := build.NodeContractForLanguage(validatedInput.Language); isNode && (hostAgent == nil || workspaceQuotaBytes <= 0 || workspaceQuotaBytes > build.NodeBuildMaxWorkspaceBytes) {
		return attemptOutcome{}, errors.New("Node build requires Host Agent and bounded workspace quota")
	}
	if !build.ValidateJavaGoWorkerIdentity(validatedInput.Language, validatedInput.Profile, validatedInput.Artifact.Platform) {
		return attemptOutcome{}, errors.New("Java/Go immutable build identity mismatch")
	}
	if contract, isExt := build.JavaOrGoContractForPlatform(validatedInput.Language, validatedInput.Artifact.Platform); isExt && (hostAgent == nil || workspaceQuotaBytes <= 0 || workspaceQuotaBytes > contract.MaxBuildWorkspaceBytes) {
		return attemptOutcome{}, fmt.Errorf("%s build requires Host Agent and bounded workspace quota", contract.Language)
	}
	if hostAgent != nil {
		identity := backendInput.ClaimedAttempt
		srcRelPath, err := sourceRelativePathForLanguage(validatedInput.Language)
		if err != nil {
			return attemptOutcome{}, err
		}

		acqReqID, err := newUUIDv4()
		if err != nil {
			return attemptOutcome{}, fmt.Errorf("generate AcquireWorkspace requestId: %w", err)
		}
		ws, err := hostAgent.AcquireWorkspace(workCtx, acqReqID, identity, AcquireWorkspaceRequest{
			WorkerBootID:        workerBootID,
			LeaseID:             claim.GetLeaseId(),
			LeaseToken:          claim.GetLeaseToken(),
			QuotaPolicy:         quotaPolicy,
			RequestedLimitBytes: strconv.FormatInt(workspaceQuotaBytes, 10),
			ToolchainPolicy:     attempt.targetProfile,
		})
		if err != nil {
			if cause := context.Cause(workCtx); cause != nil && !errors.Is(cause, context.Canceled) {
				return attemptOutcome{}, cause
			}
			return attemptOutcome{}, err
		}
		outcome.WorkspaceID = ws.WorkspaceID
		if wsID := ws.WorkspaceID; wsID != "" {
			cleanupRelease = func(reason string) (string, error) {
				relReqID, idErr := newUUIDv4()
				if idErr != nil {
					return "RELEASE_WORKSPACE_ID_FAILED", fmt.Errorf("generate ReleaseWorkspace requestId: %w", idErr)
				}
				relCtx, cancelRel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancelRel()
				if relErr := hostAgent.ReleaseWorkspace(relCtx, relReqID, identity, wsID, reason); relErr != nil {
					return "RELEASE_WORKSPACE_FAILED", fmt.Errorf("release workspace: %w", relErr)
				}
				return "", nil
			}
		}

		if strings.TrimSpace(ws.WorkerPath) == "" {
			return attemptOutcome{}, errors.New("host agent AcquireWorkspace omitted workerPath")
		}
		beginReqID, err := newUUIDv4()
		if err != nil {
			return attemptOutcome{}, fmt.Errorf("generate BeginWorkspaceUse requestId: %w", err)
		}
		useLease, err := hostAgent.BeginWorkspaceUse(workCtx, beginReqID, identity, ws.WorkspaceID, "SOURCE_STAGING")
		if err != nil {
			if cause := context.Cause(workCtx); cause != nil && !errors.Is(cause, context.Canceled) {
				return attemptOutcome{}, cause
			}
			return attemptOutcome{}, err
		}
		useEnded := false
		endUse := func() error {
			if useEnded {
				return nil
			}
			useEnded = true
			endReqID, idErr := newUUIDv4()
			if idErr != nil {
				return fmt.Errorf("generate EndWorkspaceUse requestId: %w", idErr)
			}
			endCtx, cancelEnd := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancelEnd()
			if endErr := hostAgent.EndWorkspaceUse(endCtx, endReqID, identity, ws.WorkspaceID, useLease.WorkspaceUseLeaseID); endErr != nil {
				return fmt.Errorf("end workspace use: %w", endErr)
			}
			return nil
		}
		cleanupEndUse = endUse
		if err := stageSourceFile(ws.WorkerPath, srcRelPath, inputResp.GetSource()); err != nil {
			classified := classifyWorkspaceSourceError(err, ws.Quota)
			var quotaErr *scratchQuotaExceededError
			if !errors.As(classified, &quotaErr) {
				return outcome, classified
			}
			// This commits a failed outcome only. The Host Agent publishes
			// verified cleanup independently from its durable journal.
			slots.EnterSettling(attempt.attemptID)
			response, reportErr := client.ReportBuildResult(workCtx, &workerv1.ReportBuildResultRequest{
				Connection: connection, Attempt: ref,
				RequestId: fmt.Sprintf("bw-report-%s-g%d", attempt.attemptID, attempt.generation),
				EventId:   fmt.Sprintf("build-result:%s:%d", attempt.attemptID, attempt.generation),
				LeaseId:   claim.GetLeaseId(), LeaseToken: claim.GetLeaseToken(),
				Status:      workerv1.BuildResultStatus_BUILD_RESULT_SYSTEM_ERROR,
				FailureCode: buildScratchQuotaExceeded,
			})
			if reportErr != nil {
				return outcome, errors.Join(classified, fmt.Errorf("report source staging failure: %w", reportErr))
			}
			if _, receiptErr := validateBuildReportReceipt(workerv1.BuildResultStatus_BUILD_RESULT_SYSTEM_ERROR, response); receiptErr != nil {
				return outcome, errors.Join(classified, receiptErr)
			}
			outcome.BuildStatus = "SYSTEM_ERROR"
			outcome.ArtifactLifecycle = response.GetArtifactLifecycle()
			outcome.BuildJobStatus = response.GetBuildJobStatus()
			outcome.ReportDisposition = response.GetDisposition().String()
			return outcome, &attemptOutcomeReportedError{disposition: response.GetDisposition(),
				safeErrorCode: response.GetSafeErrorCode(), err: classified}
		}
		if err := endUse(); err != nil {
			cleanupFailed = true
			cleanupFailureCode = "END_WORKSPACE_USE_FAILED"
			return attemptOutcome{}, err
		}
		deadline := validatedInput.DeadlineAt
		if deadline.IsZero() {
			deadline = time.Now().Add(2 * time.Minute).UTC()
		}
		runReqID, err := newUUIDv4()
		if err != nil {
			return attemptOutcome{}, fmt.Errorf("generate RunBuild requestId: %w", err)
		}
		slots.EnterBusy(attempt.attemptID)
		run, err := hostAgent.RunBuild(workCtx, runReqID, identity, RunBuildRequest{
			WorkerBootID:       workerBootID,
			WorkspaceID:        ws.WorkspaceID,
			LeaseID:            claim.GetLeaseId(),
			LeaseToken:         claim.GetLeaseToken(),
			Language:           validatedInput.Language,
			ImmutableConfig:    json.RawMessage(append([]byte(nil), inputResp.GetImmutableConfig()...)),
			ToolchainProfile:   attempt.targetProfile,
			ResourcePolicyID:   resourcePolicyID,
			SourceRelativePath: srcRelPath,
			SourceSHA256:       actualHash,
			Deadline:           deadline.UTC().Format(time.RFC3339Nano),
		})
		if err != nil {
			if cause := context.Cause(workCtx); cause != nil && !errors.Is(cause, context.Canceled) {
				return attemptOutcome{}, cause
			}
			return attemptOutcome{}, err
		}
		outcome.RunID = run.RunID

		resReqID, err := newUUIDv4()
		if err != nil {
			return attemptOutcome{}, fmt.Errorf("generate GetBuildResult requestId: %w", err)
		}
		res, err := hostAgent.GetBuildResult(workCtx, resReqID, identity, ws.WorkspaceID, run.RunID)
		if err != nil {
			if cancelReqID, idErr1 := newUUIDv4(); idErr1 == nil {
				if cancelID, idErr2 := newUUIDv4(); idErr2 == nil {
					cancelCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					_ = hostAgent.CancelBuild(cancelCtx, cancelReqID, identity, ws.WorkspaceID, run.RunID, cancelID, "WORKER_ABORT")
					cancel()
				}
			}
			if cause := context.Cause(workCtx); cause != nil && !errors.Is(cause, context.Canceled) {
				return attemptOutcome{}, cause
			}
			return attemptOutcome{}, err
		}
		outcome.BuildStatus = res.Status
		if uploadTarget := inputResp.GetArtifactUpload(); uploadTarget != nil {
			cfgMeta, metaErr := parseImmutableBuildConfig(inputResp.GetImmutableConfig())
			if metaErr != nil {
				return outcome, metaErr
			}
			outcome.ArtifactID = cfgMeta.Artifact.ArtifactID
			completionEventID := fmt.Sprintf("build-result:%s:%d", attempt.attemptID, attempt.generation)
			reportedStatus, reportedFailureCode := mapHostBuildStatus(res.Status, res.FailureCode)
			reportReq := &workerv1.ReportBuildResultRequest{
				Connection:              connection,
				Attempt:                 ref,
				RequestId:               fmt.Sprintf("bw-report-%s-g%d", attempt.attemptID, attempt.generation),
				EventId:                 completionEventID,
				LeaseId:                 claim.GetLeaseId(),
				LeaseToken:              claim.GetLeaseToken(),
				Status:                  reportedStatus,
				FailureCode:             reportedFailureCode,
				ArtifactId:              cfgMeta.Artifact.ArtifactID,
				ArtifactVersion:         uint32(cfgMeta.Artifact.Version),
				ObjectKey:               cfgMeta.Artifact.ObjectKey,
				ManifestKey:             cfgMeta.Artifact.ManifestKey,
				HostRunId:               run.RunID,
				HostResultDigest:        res.ResultDigest,
				HostArtifactDisposition: res.ArtifactDisposition,
			}

			var uploadErr error
			if reportedStatus == workerv1.BuildResultStatus_BUILD_RESULT_SUCCEEDED {
				slots.EnterUploading(attempt.attemptID)
				stageArtifact := func() ([]byte, uint64, error) {
					artBeginReqID, idErr := newUUIDv4()
					if idErr != nil {
						return nil, 0, fmt.Errorf("generate artifact BeginWorkspaceUse requestId: %w", idErr)
					}
					artLease, beginErr := hostAgent.BeginWorkspaceUse(workCtx, artBeginReqID, identity, ws.WorkspaceID, "ARTIFACT_STAGING")
					if beginErr != nil {
						return nil, 0, beginErr
					}
					defer func() {
						artEndReqID, idErr := newUUIDv4()
						if idErr != nil {
							cleanupFailed = true
							if cleanupFailureCode == "" {
								cleanupFailureCode = "END_ARTIFACT_USE_ID_FAILED"
							}
							cleanupExtraErr = errors.Join(cleanupExtraErr, fmt.Errorf("generate artifact EndWorkspaceUse requestId: %w", idErr))
							return
						}
						endCtx, cancelEnd := context.WithTimeout(context.Background(), 5*time.Second)
						defer cancelEnd()
						if artEndErr := hostAgent.EndWorkspaceUse(endCtx, artEndReqID, identity, ws.WorkspaceID, artLease.WorkspaceUseLeaseID); artEndErr != nil {
							cleanupFailed = true
							if cleanupFailureCode == "" {
								cleanupFailureCode = "END_ARTIFACT_USE_FAILED"
							}
							cleanupExtraErr = errors.Join(cleanupExtraErr, fmt.Errorf("end artifact workspace use: %w", artEndErr))
						}
					}()
					return uploadArtifactAndManifest(workCtx, ws.WorkerPath, cfgMeta, uploadTarget, completionEventID)
				}
				artSHA, artSize, stageErr := stageArtifact()
				if stageErr != nil {
					uploadErr = stageErr
					reportReq.Status = workerv1.BuildResultStatus_BUILD_RESULT_SYSTEM_ERROR
					reportReq.FailureCode = "ARTIFACT_UPLOAD_ERROR"
					reportReq.RetryableHint = true
					reportReq.Diagnostics = truncateDiagnostics(stageErr.Error(), 4096)
				} else {
					reportReq.ArtifactSha256 = artSHA
					reportReq.ArtifactSizeBytes = artSize
					outcome.ArtifactSHA256 = hex.EncodeToString(artSHA)
					outcome.ArtifactSizeBytes = artSize
				}
			}

			slots.EnterSettling(attempt.attemptID)
			reportResp, reportErr := client.ReportBuildResult(workCtx, reportReq)
			if reportErr != nil {
				if uploadErr != nil {
					return outcome, errors.Join(fmt.Errorf("artifact upload failed: %w", uploadErr), fmt.Errorf("report build result: %w", reportErr))
				}
				if cause := context.Cause(workCtx); cause != nil && !errors.Is(cause, context.Canceled) {
					return outcome, cause
				}
				return outcome, fmt.Errorf("report build result: %w", reportErr)
			}
			outcome.ArtifactLifecycle = reportResp.GetArtifactLifecycle()
			outcome.BuildJobStatus = reportResp.GetBuildJobStatus()
			outcome.ReportDisposition = reportResp.GetDisposition().String()

			committedSuccess, receiptErr := validateBuildReportReceipt(
				reportReq.GetStatus(), reportResp,
			)
			if receiptErr != nil {
				if uploadErr != nil {
					return outcome, errors.Join(uploadErr, receiptErr)
				}
				return outcome, receiptErr
			}

			reportAccepted = true
			if !committedSuccess {
				failure := errors.New("backend committed failed build outcome")
				if uploadErr != nil {
					failure = fmt.Errorf("artifact upload failed: %w", uploadErr)
				}
				return outcome, &attemptOutcomeReportedError{
					disposition:   reportResp.GetDisposition(),
					safeErrorCode: reportResp.GetSafeErrorCode(),
					err:           failure,
				}
			}

			cleanupReason = "BUILD_COMPLETE"
		} else if res.Status == "SUCCEEDED" {
			cleanupReason = "BUILD_COMPLETE"
		}
	}

	rr := stopRenew()
	outcome.Renewals = rr.seq
	if rr.err != nil {
		if reportAccepted {
			fmt.Fprintf(os.Stderr, "build-worker: ignoring post-report lease renewal error attemptId=%s: %v\n", attempt.attemptID, rr.err)
		} else {
			return attemptOutcome{}, rr.err
		}
	}
	return outcome, nil
}

func run() error {
	cfg, attempt := parseFlags()
	if err := validateConfig(cfg); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.sqsQueueURL) != "" && hasSingleShotAttemptFlags(attempt) {
		return errors.New("cannot combine single-shot attempt flags with --sqs-queue-url")
	}

	tlsConfig, err := loadTLSConfig(cfg.caFile, cfg.certFile, cfg.keyFile, cfg.serverName)
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	dialCtx, cancelDial := context.WithTimeout(ctx, 20*time.Second)
	defer cancelDial()

	conn, err := grpc.DialContext(
		dialCtx,
		cfg.target,
		grpc.WithTransportCredentials(credentials.NewTLS(tlsConfig)),
		grpc.WithBlock(),
		grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(1<<20), grpc.MaxCallSendMsgSize(1<<20)),
	)
	if err != nil {
		return fmt.Errorf("connect backend worker gateway: %w", err)
	}
	defer conn.Close()

	client := workerv1.NewWorkerGatewayClient(conn)
	streamCtx, cancelStream := context.WithCancel(context.Background())
	defer cancelStream()
	hbCtx, cancelHB := context.WithCancelCause(ctx)
	defer cancelHB(context.Canceled)
	stream, err := client.Control(streamCtx)
	if err != nil {
		return fmt.Errorf("open control stream: %w", err)
	}

	stopRegCancel := context.AfterFunc(ctx, cancelStream)
	defer stopRegCancel()

	registerReqID := fmt.Sprintf("bw-register-%s-%d", cfg.workerID, time.Now().UnixNano())
	if err := stream.Send(&workerv1.WorkerControlFrame{
		ProtocolMajor: 1,
		EventId:       registerReqID,
		Body: &workerv1.WorkerControlFrame_Register{
			Register: &workerv1.RegisterRequest{
				WorkerId:           cfg.workerID,
				BootId:             cfg.bootID,
				Pool:               workerv1.WorkerPool_BUILD,
				StableHostIdentity: cfg.hostID,
				Profile:            cfg.profile,
				ProtocolMajor:      1,
				MinMinor:           0,
				MaxMinor:           0,
				Capabilities:       []string{cfg.capability},
				Capacity: &workerv1.ResourceCapacity{
					MaxSlots:    uint32(cfg.maxSlots),
					ActiveSlots: 0,
				},
				RequestId: registerReqID,
			},
		},
	}); err != nil {
		return fmt.Errorf("send worker registration: %w", err)
	}

	frame, err := stream.Recv()
	if err != nil {
		return fmt.Errorf("receive worker registration ack: %w", err)
	}
	if !stopRegCancel() {
		return ctx.Err()
	}
	ack := frame.GetRegistered()
	if ack == nil || ack.GetConnection() == nil {
		return errors.New("backend returned empty registration acknowledgement")
	}

	hbInterval := time.Duration(ack.GetHeartbeatIntervalSeconds()) * time.Second
	if hbInterval <= 0 {
		hbInterval = 5 * time.Second
	}
	slots := newLocalSlotTracker(0, func(format string, args ...any) {
		fmt.Fprintf(os.Stderr, format+"\n", args...)
	})
	if addr := strings.TrimSpace(cfg.metricsListen); addr != "" {
		mux := http.NewServeMux()
		mux.Handle("/metrics", slots.metricsHandler())
		metricsSrv := &http.Server{
			Addr:              addr,
			Handler:           mux,
			ReadHeaderTimeout: 5 * time.Second,
		}
		ln, listenErr := net.Listen("tcp", addr)
		if listenErr != nil {
			return fmt.Errorf("listen metrics endpoint %s: %w", addr, listenErr)
		}
		fmt.Fprintf(os.Stderr, "build-worker: metrics endpoint listening addr=%s\n", ln.Addr().String())
		go func() {
			if serveErr := metricsSrv.Serve(ln); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
				fmt.Fprintf(os.Stderr, "build-worker: metrics server error: %v\n", serveErr)
			}
		}()
		defer func() {
			shutCtx, cancelShut := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancelShut()
			_ = metricsSrv.Shutdown(shutCtx)
		}()
	}
	drainCh := make(chan string, 1)
	drainAckCh := make(chan *workerv1.DrainAck, 1)
	hbDone := make(chan struct{})
	recvDone := make(chan struct{})

	go func() {
		defer close(recvDone)
		for {
			resp, recvErr := stream.Recv()
			if recvErr != nil {
				if hbCtx.Err() == nil {
					cancelHB(fmt.Errorf("control stream closed: %w", recvErr))
				}
				return
			}
			if hbAck := resp.GetHeartbeatAck(); hbAck != nil {
				switch hbAck.GetDisposition() {
				case workerv1.MessageDisposition_REJECTED, workerv1.MessageDisposition_STALE_EPOCH:
					cancelHB(fmt.Errorf("heartbeat rejected: %s", hbAck.GetDisposition().String()))
					return
				}
			}
			if dAck := resp.GetDrainAck(); dAck != nil {
				fmt.Fprintf(os.Stderr, "build-worker: drained (status=%s, disposition=%s)\n", dAck.GetStatus().String(), dAck.GetDisposition().String())
				select {
				case drainAckCh <- dAck:
				default:
				}
				return
			}
		}
	}()

	sendDrain := func(reason string) {
		if reason == "" || streamCtx.Err() != nil {
			_ = stream.CloseSend()
			return
		}
		drainID := fmt.Sprintf("bw-drain-%s-e%d", cfg.workerID, ack.GetConnection().GetConnectionEpoch())
		if sendErr := stream.Send(&workerv1.WorkerControlFrame{
			ProtocolMajor: 1,
			EventId:       drainID,
			Body: &workerv1.WorkerControlFrame_Drain{
				Drain: &workerv1.DrainRequest{
					Connection: ack.GetConnection(),
					DrainId:    drainID,
					ReasonCode: reason,
				},
			},
		}); sendErr != nil {
			fmt.Fprintf(os.Stderr, "build-worker: send drain failed: %v\n", sendErr)
		}
		_ = stream.CloseSend()
	}

	go func() {
		defer close(hbDone)
		ticker := time.NewTicker(hbInterval)
		defer ticker.Stop()
		var seq uint64
		for {
			select {
			case reason := <-drainCh:
				sendDrain(reason)
				return
			case <-hbCtx.Done():
				select {
				case reason := <-drainCh:
					sendDrain(reason)
				case <-streamCtx.Done():
				}
				return
			case <-streamCtx.Done():
				return
			case <-ticker.C:
				seq++
				eventID := fmt.Sprintf("bw-hb-%s-e%d-%d", cfg.workerID, ack.GetConnection().GetConnectionEpoch(), seq)
				sendErr := stream.Send(&workerv1.WorkerControlFrame{
					ProtocolMajor: 1,
					EventId:       eventID,
					Body: &workerv1.WorkerControlFrame_Heartbeat{
						Heartbeat: &workerv1.HeartbeatRequest{
							Connection:        ack.GetConnection(),
							HeartbeatSequence: seq,
							RenewalSequence:   seq,
							Capacity: &workerv1.ResourceCapacity{
								MaxSlots:    uint32(cfg.maxSlots),
								ActiveSlots: slots.ActiveSlots(),
							},
							Healthy:   slots.Healthy(),
							RequestId: eventID,
						},
					},
				})
				if sendErr != nil {
					if hbCtx.Err() == nil {
						cancelHB(fmt.Errorf("send worker heartbeat: %w", sendErr))
					}
					return
				}
			}
		}
	}()

	stopControl := func(drainReason string) {
		cancelHB(context.Canceled)
		select {
		case drainCh <- drainReason:
		default:
		}
		if drainReason != "" && streamCtx.Err() == nil {
			timer := time.NewTimer(cfg.shutdownTimeout)
			select {
			case <-drainAckCh:
			case <-recvDone:
			case <-timer.C:
			}
			timer.Stop()
		}
		cancelStream()
		<-hbDone
		<-recvDone
	}

	if attempt.attemptID != "" {
		hostAgent, err := newHostAgentClient(cfg.hostAgentSocket, cfg.workerID, cfg.hostAgentTimeout)
		if err != nil {
			stopControl("")
			return err
		}
		outcome, err := executeAttempt(hbCtx, client, hostAgent, cfg.bootID, ack.GetConnection(), attempt, cfg.leaseRenewInterval, cfg.quotaPolicy, cfg.workspaceQuotaBytes, cfg.resourcePolicyID, slots)
		cause := context.Cause(hbCtx)
		drainReason := ""
		if ctx.Err() != nil {
			drainReason = "GRACEFUL_SHUTDOWN"
		}
		stopControl(drainReason)
		if err != nil {
			if cause != nil && !errors.Is(cause, context.Canceled) {
				return fmt.Errorf("%w (control cause: %v)", err, cause)
			}
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(outcome)
	}

	if strings.TrimSpace(cfg.sqsQueueURL) != "" {
		hostAgent, err := newHostAgentClient(cfg.hostAgentSocket, cfg.workerID, cfg.hostAgentTimeout)
		if err != nil {
			stopControl("")
			return err
		}
		sqsClient, err := newBuildCommandSQSClient(ctx, cfg)
		if err != nil {
			stopControl("")
			return err
		}
		consumer := newBuildSQSConsumer(sqsClient, sqsConsumerConfig{
			queueURL:          cfg.sqsQueueURL,
			profile:           cfg.profile,
			waitTimeSeconds:   int32(cfg.sqsWaitTimeSeconds),
			visibilityTimeout: int32(cfg.sqsVisibilityTimeout),
			maxBackoff:        cfg.sqsMaxBackoff,
			canAccept:         slots.CanAccept,
		}, func(attemptCtx context.Context, a attemptParams) (attemptOutcome, error) {
			return executeAttempt(
				attemptCtx,
				client,
				hostAgent,
				cfg.bootID,
				ack.GetConnection(),
				a,
				cfg.leaseRenewInterval,
				cfg.quotaPolicy,
				cfg.workspaceQuotaBytes,
				cfg.resourcePolicyID,
				slots,
			)
		})
		fmt.Fprintf(os.Stderr, "build-worker: sqs consumer enabled (profile=%s, wait=%ds, visibility=%ds)\n", cfg.profile, cfg.sqsWaitTimeSeconds, cfg.sqsVisibilityTimeout)
		runErr := consumer.Run(hbCtx)
		cause := context.Cause(hbCtx)
		drainReason := ""
		if ctx.Err() != nil {
			drainReason = "GRACEFUL_SHUTDOWN"
		} else if errors.Is(runErr, errSlotQuarantined) {
			drainReason = "SLOT_QUARANTINED"
		}
		stopControl(drainReason)
		if ctx.Err() == nil && cause != nil && !errors.Is(cause, context.Canceled) {
			return cause
		}
		if runErr != nil && !errors.Is(runErr, context.Canceled) {
			return runErr
		}
		return nil
	}

	<-hbCtx.Done()
	cause := context.Cause(hbCtx)
	drainReason := ""
	if ctx.Err() != nil {
		drainReason = "GRACEFUL_SHUTDOWN"
	}
	stopControl(drainReason)
	if ctx.Err() == nil && cause != nil && !errors.Is(cause, context.Canceled) {
		return cause
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "build-worker: %v\n", err)
		os.Exit(1)
	}
}
