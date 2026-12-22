// Command fake-build-worker is an integration-test client for the Backend's
// Build claim gRPC contract. It never compiles or launches the retrieved source.
package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	workerv1 "kltn-worker/gen/judge/worker/v1"
)

type config struct {
	target, caFile, certFile, keyFile                          string
	workerID, bootID, hostID, profile                          string
	capability, executionID, buildJobID, attemptID, generation string
	idempotencyKey, targetProfile, sourceRef, expectedSHA256   string
}

func parseConfig() config {
	var cfg config
	flag.StringVar(&cfg.target, "target", "", "Backend gRPC address")
	flag.StringVar(&cfg.caFile, "ca", "", "Worker control CA PEM")
	flag.StringVar(&cfg.certFile, "cert", "", "Ephemeral Worker certificate PEM")
	flag.StringVar(&cfg.keyFile, "key", "", "Ephemeral Worker private key PEM")
	flag.StringVar(&cfg.workerID, "worker-id", "", "Provisioned Worker ID")
	flag.StringVar(&cfg.bootID, "boot-id", "", "Worker boot identity")
	flag.StringVar(&cfg.hostID, "host-id", "", "Stable Worker host identity")
	flag.StringVar(&cfg.profile, "profile", "", "Provisioned build profile")
	flag.StringVar(&cfg.capability, "capability", "", "Provisioned build capability")
	flag.StringVar(&cfg.executionID, "execution-id", "", "Accepted Parent Execution ID")
	flag.StringVar(&cfg.buildJobID, "build-job-id", "", "BuildJob ID")
	flag.StringVar(&cfg.attemptID, "attempt-id", "", "BuildAttempt ID")
	flag.StringVar(&cfg.generation, "generation", "1", "BuildAttempt fencing generation")
	flag.StringVar(&cfg.idempotencyKey, "idempotency-key", "", "Claim idempotency key")
	flag.StringVar(&cfg.targetProfile, "target-profile", "", "Accepted Build target profile")
	flag.StringVar(&cfg.sourceRef, "source-ref", "", "Accepted immutable source reference")
	flag.StringVar(&cfg.expectedSHA256, "expected-sha256", "", "Expected source SHA-256 hex")
	flag.Parse()
	return cfg
}

func run() error {
	cfg := parseConfig()
	for name, value := range map[string]string{
		"target": cfg.target, "ca": cfg.caFile, "cert": cfg.certFile, "key": cfg.keyFile,
		"worker-id": cfg.workerID, "boot-id": cfg.bootID, "host-id": cfg.hostID, "profile": cfg.profile,
		"capability": cfg.capability, "execution-id": cfg.executionID, "build-job-id": cfg.buildJobID,
		"attempt-id": cfg.attemptID, "idempotency-key": cfg.idempotencyKey,
		"target-profile": cfg.targetProfile, "source-ref": cfg.sourceRef, "expected-sha256": cfg.expectedSHA256,
	} {
		if value == "" {
			return fmt.Errorf("missing required integration argument %s", name)
		}
	}

	caPEM, err := os.ReadFile(cfg.caFile)
	if err != nil {
		return fmt.Errorf("read integration CA: %w", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		return fmt.Errorf("integration CA PEM is invalid")
	}
	identity, err := tls.LoadX509KeyPair(cfg.certFile, cfg.keyFile)
	if err != nil {
		return fmt.Errorf("load integration worker identity: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots, Certificates: []tls.Certificate{identity}, ServerName: "localhost"}
	conn, err := grpc.DialContext(ctx, cfg.target, grpc.WithTransportCredentials(credentials.NewTLS(tlsConfig)),
		grpc.WithBlock(), grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(1<<20), grpc.MaxCallSendMsgSize(1<<20)))
	if err != nil {
		return fmt.Errorf("connect fake build worker: %w", err)
	}
	defer conn.Close()
	client := workerv1.NewWorkerGatewayClient(conn)
	stream, err := client.Control(ctx)
	if err != nil {
		return fmt.Errorf("open fake worker registration: %w", err)
	}
	requestID := "fake-go-register-1"
	if err = stream.Send(&workerv1.WorkerControlFrame{
		ProtocolMajor: 1, EventId: requestID,
		Body: &workerv1.WorkerControlFrame_Register{Register: &workerv1.RegisterRequest{
			WorkerId: cfg.workerID, BootId: cfg.bootID, Pool: workerv1.WorkerPool_BUILD,
			StableHostIdentity: cfg.hostID, Profile: cfg.profile, ProtocolMajor: 1, MinMinor: 0, MaxMinor: 0,
			Capabilities: []string{cfg.capability}, Capacity: &workerv1.ResourceCapacity{MaxSlots: 1, ActiveSlots: 0}, RequestId: requestID,
		}},
	}); err != nil {
		return fmt.Errorf("register fake build worker: %w", err)
	}
	frame, err := stream.Recv()
	if err != nil {
		return fmt.Errorf("receive fake worker registration: %w", err)
	}
	ack := frame.GetRegistered()
	if ack == nil || ack.GetConnection() == nil {
		return fmt.Errorf("Backend returned no worker registration")
	}
	connection := ack.GetConnection()
	attempt := &workerv1.AttemptRef{ExecutionId: cfg.executionID, BuildJobId: cfg.buildJobID, AttemptId: cfg.attemptID}
	var generation uint64
	if _, err := fmt.Sscan(cfg.generation, &generation); err != nil || generation == 0 {
		return fmt.Errorf("invalid fencing generation")
	}
	attempt.FencingGeneration = generation
	claimRequest := &workerv1.BuildClaimRequest{
		Connection: connection, Attempt: attempt, RequestId: "fake-go-claim-1",
		IdempotencyKey: cfg.idempotencyKey, TargetProfile: cfg.targetProfile,
	}
	claim, err := client.ClaimBuildAttempt(ctx, claimRequest)
	if err != nil {
		return fmt.Errorf("claim build attempt: %w", err)
	}
	if claim.GetDisposition() != workerv1.ClaimDisposition_CLAIMED || claim.GetLeaseId() == "" || claim.GetLeaseToken() == "" {
		return fmt.Errorf("Build claim was not granted: %s", claim.GetSafeErrorCode())
	}
	replay, err := client.ClaimBuildAttempt(ctx, claimRequest)
	if err != nil {
		return fmt.Errorf("replay build claim: %w", err)
	}
	if replay.GetDisposition() != workerv1.ClaimDisposition_CLAIMED || replay.GetLeaseId() != claim.GetLeaseId() ||
		replay.GetLeaseToken() != claim.GetLeaseToken() {
		return fmt.Errorf("idempotent Build claim did not reproduce the durable grant")
	}
	renewal, err := client.RenewBuildLease(ctx, &workerv1.RenewLeaseRequest{
		Connection: connection, Attempt: attempt, RequestId: "fake-go-renew-1", LeaseId: claim.GetLeaseId(),
		LeaseToken: claim.GetLeaseToken(), RenewalSequence: 1,
	})
	if err != nil {
		return fmt.Errorf("renew Build lease: %w", err)
	}
	if renewal.GetDisposition() != workerv1.ClaimDisposition_CLAIMED {
		return fmt.Errorf("Build lease renewal was not accepted")
	}
	input, err := client.FetchBuildInput(ctx, &workerv1.BuildInputRequest{
		Connection: connection, Attempt: attempt, RequestId: "fake-go-fetch-1", LeaseId: claim.GetLeaseId(),
		SourceRef: cfg.sourceRef, LeaseToken: claim.GetLeaseToken(),
	})
	if err != nil {
		return fmt.Errorf("fetch immutable Build input: %w", err)
	}
	actual := sha256.Sum256(input.GetSource())
	want, err := hex.DecodeString(cfg.expectedSHA256)
	if err != nil || len(want) != sha256.Size || string(actual[:]) != string(want) || string(input.GetExpectedSha256()) != string(want) {
		return fmt.Errorf("fake Worker SHA-256 verification failed")
	}
	if input.GetLanguage() == "" || len(input.GetImmutableConfig()) == 0 {
		return fmt.Errorf("Build input omitted language or immutable config")
	}
	output := struct {
		Registered       bool   `json:"registered"`
		ClaimDisposition string `json:"claimDisposition"`
		ReplaySameGrant  bool   `json:"replaySameGrant"`
		Renewed          bool   `json:"renewed"`
		SourceSHA256     string `json:"sourceSha256"`
		SourceBytes      int    `json:"sourceBytes"`
		Language         string `json:"language"`
	}{true, claim.GetDisposition().String(), true, true, hex.EncodeToString(actual[:]), len(input.GetSource()), input.GetLanguage()}
	return json.NewEncoder(os.Stdout).Encode(output)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
