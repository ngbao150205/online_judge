// Command build-worker is the production Go worker entrypoint for STEP 63 P2.
// It maintains an mTLS Control registration with the Backend WorkerGateway,
// handles graceful shutdown via SIGINT/SIGTERM, and executes claimed build
// attempts with periodic lease renewal and Host Agent UDS binding.
package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	workerv1 "kltn-worker/gen/judge/worker/v1"
	"kltn-worker/internal/build"
)

type config struct {
	target             string
	serverName         string
	caFile             string
	certFile           string
	keyFile            string
	hostAgentSocket    string
	workerID           string
	bootID             string
	hostID             string
	profile            string
	capability         string
	maxSlots           uint64
	leaseRenewInterval time.Duration
	shutdownTimeout    time.Duration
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
	ExecutionID string `json:"executionId"`
	BuildJobID  string `json:"buildJobId"`
	AttemptID   string `json:"attemptId"`
	Generation  uint64 `json:"generation"`
	LeaseID     string `json:"leaseId"`
	SourceHash  string `json:"sourceHash"`
	Renewals    uint64 `json:"renewals"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	RunID       string `json:"runId,omitempty"`
	BuildStatus string `json:"buildStatus,omitempty"`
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
	flag.StringVar(&cfg.workerID, "worker-id", "", "Provisioned Worker ID")
	flag.StringVar(&cfg.bootID, "boot-id", "", "Worker boot identity")
	flag.StringVar(&cfg.hostID, "host-id", "", "Stable host identity")
	flag.StringVar(&cfg.profile, "profile", "", "Provisioned build profile")
	flag.StringVar(&cfg.capability, "capability", "", "Provisioned build capability")
	flag.Uint64Var(&cfg.maxSlots, "max-slots", 1, "Maximum concurrent build slots")
	flag.DurationVar(&cfg.leaseRenewInterval, "lease-renew-interval", 15*time.Second, "Interval between build lease renewals")
	flag.DurationVar(&cfg.shutdownTimeout, "shutdown-timeout", 10*time.Second, "Graceful shutdown timeout")

	flag.StringVar(&attempt.executionID, "execution-id", "", "Optional single-shot execution ID")
	flag.StringVar(&attempt.buildJobID, "build-job-id", "", "Optional single-shot build job ID")
	flag.StringVar(&attempt.attemptID, "attempt-id", "", "Optional single-shot attempt ID")
	flag.Uint64Var(&attempt.generation, "generation", 1, "Fencing generation for single-shot attempt")
	flag.StringVar(&attempt.idempotencyKey, "idempotency-key", "", "Idempotency key for single-shot attempt")
	flag.StringVar(&attempt.targetProfile, "target-profile", "", "Target profile for single-shot attempt")
	flag.StringVar(&attempt.sourceRef, "source-ref", "", "Immutable source ref for single-shot attempt")
	flag.StringVar(&attempt.expectedSHA256, "expected-sha256", "", "Expected source SHA-256 hex")

	flag.Parse()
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

func executeAttempt(
	ctx context.Context,
	client workerv1.WorkerGatewayClient,
	hostAgent *hostAgentClient,
	workerBootID string,
	connection *workerv1.ConnectionMetadata,
	attempt attemptParams,
	renewInterval time.Duration,
) (attemptOutcome, error) {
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
		return attemptOutcome{}, fmt.Errorf("build claim rejected: %s", claim.GetSafeErrorCode())
	}

	renewCtx, cancelRenew := context.WithCancel(ctx)
	renewDone := make(chan uint64, 1)
	go func() {
		defer close(renewDone)
		ticker := time.NewTicker(renewInterval)
		defer ticker.Stop()
		var seq uint64
		for {
			select {
			case <-renewCtx.Done():
				renewDone <- seq
				return
			case <-ticker.C:
				seq++
				_, renewErr := client.RenewBuildLease(renewCtx, &workerv1.RenewLeaseRequest{
					Connection:      connection,
					Attempt:         ref,
					RequestId:       fmt.Sprintf("bw-renew-%s-%d", attempt.attemptID, seq),
					LeaseId:         claim.GetLeaseId(),
					LeaseToken:      claim.GetLeaseToken(),
					RenewalSequence: seq,
				})
				if renewErr != nil {
					renewDone <- seq - 1
					return
				}
			}
		}
	}()

	inputResp, fetchErr := client.FetchBuildInput(ctx, &workerv1.BuildInputRequest{
		Connection: connection,
		Attempt:    ref,
		RequestId:  fmt.Sprintf("bw-fetch-%s", attempt.attemptID),
		LeaseId:    claim.GetLeaseId(),
		SourceRef:  attempt.sourceRef,
		LeaseToken: claim.GetLeaseToken(),
	})
	cancelRenew()
	renewals := <-renewDone
	if fetchErr != nil {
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

	outcome := attemptOutcome{
		ExecutionID: attempt.executionID,
		BuildJobID:  attempt.buildJobID,
		AttemptID:   attempt.attemptID,
		Generation:  attempt.generation,
		LeaseID:     claim.GetLeaseId(),
		SourceHash:  actualHash,
		Renewals:    renewals,
	}

	backendInput := buildBackendInput(attempt, inputResp)
	if _, err := build.ValidateBuildInput(backendInput); err != nil {
		return attemptOutcome{}, fmt.Errorf("validate backend build input: %w", err)
	}

	if hostAgent != nil {
		identity := backendInput.ClaimedAttempt
		ws, err := hostAgent.AcquireWorkspace(ctx, fmt.Sprintf("bw-acq-%s", attempt.attemptID), identity, AcquireWorkspaceRequest{
			WorkerBootID:        workerBootID,
			LeaseToken:          claim.GetLeaseToken(),
			QuotaPolicy:         "default",
			RequestedLimitBytes: "134217728",
			ToolchainPolicy:     attempt.targetProfile,
		})
		if err != nil {
			return attemptOutcome{}, err
		}
		outcome.WorkspaceID = ws.WorkspaceID
		releaseReason := "BUILD_FAILED"
		defer func() {
			relCtx, cancelRel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancelRel()
			_ = hostAgent.ReleaseWorkspace(relCtx, fmt.Sprintf("bw-rel-%s", attempt.attemptID), identity, ws.WorkspaceID, releaseReason)
		}()

		run, err := hostAgent.RunBuild(ctx, fmt.Sprintf("bw-run-%s", attempt.attemptID), identity, RunBuildRequest{
			WorkerBootID:       workerBootID,
			WorkspaceID:        ws.WorkspaceID,
			LeaseToken:         claim.GetLeaseToken(),
			ToolchainProfile:   attempt.targetProfile,
			ResourcePolicyID:   "default",
			SourceRelativePath: "main",
			SourceSHA256:       actualHash,
			Deadline:           time.Now().Add(2 * time.Minute).UTC().Format(time.RFC3339),
		})
		if err != nil {
			return attemptOutcome{}, err
		}
		outcome.RunID = run.RunID

		res, err := hostAgent.GetBuildResult(ctx, fmt.Sprintf("bw-res-%s", attempt.attemptID), identity, ws.WorkspaceID, run.RunID)
		if err != nil {
			cancelCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = hostAgent.CancelBuild(cancelCtx, fmt.Sprintf("bw-cancel-%s", attempt.attemptID), identity, ws.WorkspaceID, run.RunID, fmt.Sprintf("cancel-%s", attempt.attemptID), "WORKER_ABORT")
			return attemptOutcome{}, err
		}
		outcome.BuildStatus = res.Status
		if res.Status == "SUCCEEDED" {
			releaseReason = "BUILD_COMPLETE"
		}
	}

	return outcome, nil
}

func run() error {
	cfg, attempt := parseFlags()
	if err := validateConfig(cfg); err != nil {
		return err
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
		grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(4<<20), grpc.MaxCallSendMsgSize(4<<20)),
	)
	if err != nil {
		return fmt.Errorf("connect backend worker gateway: %w", err)
	}
	defer conn.Close()

	client := workerv1.NewWorkerGatewayClient(conn)
	stream, err := client.Control(ctx)
	if err != nil {
		return fmt.Errorf("open control stream: %w", err)
	}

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
	ack := frame.GetRegistered()
	if ack == nil || ack.GetConnection() == nil {
		return errors.New("backend returned empty registration acknowledgement")
	}

	if attempt.attemptID != "" {
		hostAgent, err := newHostAgentClient(cfg.hostAgentSocket, cfg.workerID, 15*time.Second)
		if err != nil {
			return err
		}
		outcome, err := executeAttempt(ctx, client, hostAgent, cfg.bootID, ack.GetConnection(), attempt, cfg.leaseRenewInterval)
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(outcome)
	}

	<-ctx.Done()
	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), cfg.shutdownTimeout)
	defer cancelShutdown()
	_ = shutdownCtx
	_ = stream.CloseSend()
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "build-worker: %v\n", err)
		os.Exit(1)
	}
}
