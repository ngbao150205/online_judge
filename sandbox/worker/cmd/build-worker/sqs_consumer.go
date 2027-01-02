package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
	"github.com/aws/aws-sdk-go-v2/service/sqs/types"
	"google.golang.org/grpc/status"
	workerv1 "kltn-worker/gen/judge/worker/v1"
	"kltn-worker/internal/build"
)

const (
	maxBuildCommandBytes = 65_536
	minSQSVisibilitySec  = 15
	maxSQSVisibilitySec  = 43_200
)

type claimRejectedError struct {
	disposition   workerv1.ClaimDisposition
	safeErrorCode string
}

func (e *claimRejectedError) Error() string {
	if e.safeErrorCode != "" {
		return fmt.Sprintf("build claim rejected: %s", e.safeErrorCode)
	}
	return fmt.Sprintf("build claim rejected: %s", e.disposition.String())
}

type reportRejectedError struct {
	disposition   workerv1.MessageDisposition
	safeErrorCode string
}

func (e *reportRejectedError) Error() string {
	if e.safeErrorCode != "" {
		return fmt.Sprintf("build result rejected: %s", e.safeErrorCode)
	}
	return fmt.Sprintf("build result rejected: %s", e.disposition.String())
}

type attemptOutcomeReportedError struct {
	disposition   workerv1.MessageDisposition
	safeErrorCode string
	err           error
}

func (e *attemptOutcomeReportedError) Error() string {
	return e.err.Error()
}

func (e *attemptOutcomeReportedError) Unwrap() error {
	return e.err
}

type sqsAPI interface {
	ReceiveMessage(ctx context.Context, params *sqs.ReceiveMessageInput, optFns ...func(*sqs.Options)) (*sqs.ReceiveMessageOutput, error)
	ChangeMessageVisibility(ctx context.Context, params *sqs.ChangeMessageVisibilityInput, optFns ...func(*sqs.Options)) (*sqs.ChangeMessageVisibilityOutput, error)
	DeleteMessage(ctx context.Context, params *sqs.DeleteMessageInput, optFns ...func(*sqs.Options)) (*sqs.DeleteMessageOutput, error)
}

type buildCommandEnvelope struct {
	SchemaVersion     int            `json:"schemaVersion"`
	EventID           string         `json:"eventId"`
	EventType         string         `json:"eventType"`
	IdempotencyKey    string         `json:"idempotencyKey"`
	ExecutionID       string         `json:"executionId"`
	BuildJobID        string         `json:"buildJobId"`
	BuildAttemptID    string         `json:"buildAttemptId"`
	FencingGeneration string         `json:"fencingGeneration"`
	SourceRef         string         `json:"sourceRef"`
	SourceDigest      string         `json:"sourceDigest"`
	Language          string         `json:"language"`
	TargetPlatform    string         `json:"targetPlatform"`
	ToolchainProfile  string         `json:"toolchainProfile"`
	Limits            map[string]any `json:"limits"`
	DeadlineAt        string         `json:"deadlineAt"`
	ArtifactID        string         `json:"artifactId"`
	ArtifactVersion   int            `json:"artifactVersion"`
	ObjectKey         string         `json:"objectKey"`
	ManifestKey       string         `json:"manifestKey"`
	ArtifactKey       string         `json:"artifactKey"`

	generation uint64
}

type sqsConsumerConfig struct {
	canAccept               func() bool
	queueURL                string
	profile                 string
	waitTimeSeconds         int32
	visibilityTimeout       int32
	maxBackoff              time.Duration
	visibilityRenewInterval time.Duration
	pollErrorBackoff        time.Duration
	profileMismatchBackoff  time.Duration
	randFloat               func() float64
	logf                    func(format string, args ...any)
}

type attemptRunner func(ctx context.Context, attempt attemptParams) (attemptOutcome, error)

type sqsAction uint8

const (
	sqsActionDelete sqsAction = iota + 1
	sqsActionBackoff
	sqsActionLeave
)

type buildSQSConsumer struct {
	client sqsAPI
	cfg    sqsConsumerConfig
	runner attemptRunner

	mu       sync.Mutex
	inFlight map[string]struct{}
}

func envOrDefault(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func normalizeQueueURL(raw string) string {
	return strings.TrimRight(strings.TrimSpace(raw), "/")
}

func validateHTTPURL(raw, flagName string) error {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return fmt.Errorf("--%s must be a valid http or https URL", flagName)
	}
	return nil
}

func validateSQSConfig(cfg config) error {
	if strings.TrimSpace(cfg.sqsQueueURL) == "" {
		if strings.TrimSpace(cfg.sqsEndpointURL) != "" {
			if err := validateHTTPURL(cfg.sqsEndpointURL, "sqs-endpoint-url"); err != nil {
				return err
			}
		}
		return nil
	}
	if err := validateHTTPURL(cfg.sqsQueueURL, "sqs-queue-url"); err != nil {
		return err
	}
	if strings.TrimSpace(cfg.sqsEndpointURL) != "" {
		if err := validateHTTPURL(cfg.sqsEndpointURL, "sqs-endpoint-url"); err != nil {
			return err
		}
	}
	if strings.TrimSpace(cfg.awsRegion) == "" {
		return errors.New("--aws-region must not be empty when --sqs-queue-url is set")
	}
	if cfg.sqsWaitTimeSeconds < 0 || cfg.sqsWaitTimeSeconds > 20 {
		return errors.New("--sqs-wait-time-seconds must be between 0 and 20")
	}
	if cfg.sqsVisibilityTimeout < minSQSVisibilitySec || cfg.sqsVisibilityTimeout > maxSQSVisibilitySec {
		return fmt.Errorf("--sqs-visibility-timeout must be between %d and %d", minSQSVisibilitySec, maxSQSVisibilitySec)
	}
	if cfg.sqsMaxBackoff <= 0 {
		return errors.New("--sqs-max-backoff must be positive")
	}
	buildQueue := normalizeQueueURL(cfg.sqsQueueURL)
	for _, key := range []string{"SQS_QUEUE_URL", "RESULT_QUEUE_URL"} {
		if other := normalizeQueueURL(os.Getenv(key)); other != "" && other == buildQueue {
			return fmt.Errorf("--sqs-queue-url must be distinct from %s", key)
		}
	}
	return nil
}

func hasSingleShotAttemptFlags(attempt attemptParams) bool {
	return strings.TrimSpace(attempt.attemptID) != "" ||
		strings.TrimSpace(attempt.executionID) != "" ||
		strings.TrimSpace(attempt.buildJobID) != ""
}

func newBuildCommandSQSClient(ctx context.Context, cfg config) (*sqs.Client, error) {
	awsCfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(strings.TrimSpace(cfg.awsRegion)))
	if err != nil {
		return nil, fmt.Errorf("load AWS config for build SQS consumer: %w", err)
	}
	endpoint := strings.TrimSpace(cfg.sqsEndpointURL)
	client := sqs.NewFromConfig(awsCfg, func(o *sqs.Options) {
		if endpoint != "" {
			o.BaseEndpoint = aws.String(endpoint)
		}
	})
	return client, nil
}

func newBuildSQSConsumer(client sqsAPI, cfg sqsConsumerConfig, runner attemptRunner) *buildSQSConsumer {
	if cfg.visibilityTimeout <= 0 {
		cfg.visibilityTimeout = 60
	}
	if cfg.maxBackoff <= 0 {
		cfg.maxBackoff = 60 * time.Second
	}
	if cfg.visibilityRenewInterval <= 0 {
		renew := time.Duration(cfg.visibilityTimeout) * time.Second / 3
		if renew < 5*time.Second {
			renew = 5 * time.Second
		}
		if renew > 5*time.Minute {
			renew = 5 * time.Minute
		}
		cfg.visibilityRenewInterval = renew
	}
	if cfg.pollErrorBackoff <= 0 {
		cfg.pollErrorBackoff = 2 * time.Second
	}
	if cfg.profileMismatchBackoff <= 0 {
		cfg.profileMismatchBackoff = 15 * time.Second
	}
	if cfg.randFloat == nil {
		cfg.randFloat = rand.Float64
	}
	if cfg.logf == nil {
		cfg.logf = func(format string, args ...any) {
			fmt.Fprintf(os.Stderr, format+"\n", args...)
		}
	}
	return &buildSQSConsumer{
		client:   client,
		cfg:      cfg,
		runner:   runner,
		inFlight: make(map[string]struct{}),
	}
}

func isHexChar(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

func isValidUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		switch i {
		case 8, 13, 18, 23:
			if s[i] != '-' {
				return false
			}
		default:
			if !isHexChar(s[i]) {
				return false
			}
		}
	}
	return true
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		if !isHexChar(s[i]) {
			return false
		}
	}
	return true
}

func parsePositiveCanonicalUint64(s string) (uint64, bool) {
	if s == "" {
		return 0, false
	}
	v, err := strconv.ParseUint(s, 10, 64)
	if err != nil || v == 0 {
		return 0, false
	}
	if strconv.FormatUint(v, 10) != s {
		return 0, false
	}
	return v, true
}

func parseAndValidateBuildCommand(body string, attrs map[string]types.MessageAttributeValue) (buildCommandEnvelope, error) {
	if len(body) == 0 {
		return buildCommandEnvelope{}, errors.New("EMPTY_BODY")
	}
	if len(body) > maxBuildCommandBytes {
		return buildCommandEnvelope{}, errors.New("PAYLOAD_TOO_LARGE")
	}
	var env buildCommandEnvelope
	dec := json.NewDecoder(strings.NewReader(body))
	if err := dec.Decode(&env); err != nil {
		return buildCommandEnvelope{}, errors.New("INVALID_JSON")
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return buildCommandEnvelope{}, errors.New("INVALID_JSON_TRAILING")
	}
	if env.SchemaVersion != 1 {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_SCHEMA_VERSION")
	}
	if env.EventType != "BuildRequested" {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_EVENT_TYPE")
	}
	if strings.TrimSpace(env.EventID) == "" || strings.TrimSpace(env.IdempotencyKey) == "" {
		return buildCommandEnvelope{}, errors.New("MISSING_EVENT_IDENTITY")
	}
	if env.IdempotencyKey != env.EventID {
		return buildCommandEnvelope{}, errors.New("IDEMPOTENCY_KEY_MISMATCH")
	}
	if !isValidUUID(env.ExecutionID) || !isValidUUID(env.BuildJobID) || !isValidUUID(env.BuildAttemptID) || !isValidUUID(env.ArtifactID) {
		return buildCommandEnvelope{}, errors.New("INVALID_IDENTIFIER_UUID")
	}
	gen, ok := parsePositiveCanonicalUint64(env.FencingGeneration)
	if !ok {
		return buildCommandEnvelope{}, errors.New("INVALID_FENCING_GENERATION")
	}
	env.generation = gen
	if strings.TrimSpace(env.SourceRef) == "" {
		return buildCommandEnvelope{}, errors.New("MISSING_SOURCE_REF")
	}
	if !isValidSHA256Hex(env.SourceDigest) {
		return buildCommandEnvelope{}, errors.New("INVALID_SOURCE_DIGEST")
	}
	env.SourceDigest = strings.ToLower(env.SourceDigest)
	_, nodeLanguage := build.NodeContractForLanguage(env.Language)
	_, javaGoLanguage := build.JavaOrGoContractForLanguage(env.Language)
	if env.Language != "cpp" && env.Language != "python" && env.Language != "c" && !nodeLanguage && !javaGoLanguage {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_LANGUAGE")
	}
	if env.TargetPlatform != "linux/amd64" && env.TargetPlatform != "linux/arm64" {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_TARGET_PLATFORM")
	}
	if env.Language == "c" && (env.TargetPlatform != "linux/amd64" || env.ToolchainProfile != "linux-amd64-c-gcc14") {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_TOOLCHAIN_PROFILE")
	}
	if !build.ValidateNodeWorkerIdentity(env.Language, env.ToolchainProfile, env.TargetPlatform) {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_TOOLCHAIN_PROFILE")
	}
	if !build.ValidateJavaGoWorkerIdentity(env.Language, env.ToolchainProfile, env.TargetPlatform) {
		return buildCommandEnvelope{}, errors.New("UNSUPPORTED_TOOLCHAIN_PROFILE")
	}
	if strings.TrimSpace(env.ToolchainProfile) == "" {
		return buildCommandEnvelope{}, errors.New("MISSING_TOOLCHAIN_PROFILE")
	}
	if env.Limits == nil {
		return buildCommandEnvelope{}, errors.New("MISSING_LIMITS")
	}
	if _, err := time.Parse(time.RFC3339Nano, env.DeadlineAt); err != nil {
		if _, err2 := time.Parse(time.RFC3339, env.DeadlineAt); err2 != nil {
			return buildCommandEnvelope{}, errors.New("INVALID_DEADLINE_AT")
		}
	}
	if env.ArtifactVersion < 1 {
		return buildCommandEnvelope{}, errors.New("INVALID_ARTIFACT_VERSION")
	}
	if strings.TrimSpace(env.ObjectKey) == "" || strings.TrimSpace(env.ManifestKey) == "" || strings.TrimSpace(env.ArtifactKey) == "" {
		return buildCommandEnvelope{}, errors.New("MISSING_ARTIFACT_KEYS")
	}
	if env.ArtifactKey != env.ObjectKey {
		return buildCommandEnvelope{}, errors.New("ARTIFACT_KEY_MISMATCH")
	}

	if v, exists := attrs["eventType"]; exists && strings.TrimSpace(aws.ToString(v.StringValue)) != env.EventType {
		return buildCommandEnvelope{}, errors.New("ATTR_EVENT_TYPE_MISMATCH")
	}
	if v, exists := attrs["eventVersion"]; exists && strings.TrimSpace(aws.ToString(v.StringValue)) != strconv.Itoa(env.SchemaVersion) {
		return buildCommandEnvelope{}, errors.New("ATTR_EVENT_VERSION_MISMATCH")
	}
	if v, exists := attrs["eventId"]; exists && strings.TrimSpace(aws.ToString(v.StringValue)) != env.EventID {
		return buildCommandEnvelope{}, errors.New("ATTR_EVENT_ID_MISMATCH")
	}
	return env, nil
}

func parseReceiveCount(raw string) int {
	n, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || n < 1 {
		return 1
	}
	return n
}

func clampVisibilitySeconds(sec int32) int32 {
	if sec < 1 {
		return 1
	}
	if sec > maxSQSVisibilitySec {
		return maxSQSVisibilitySec
	}
	return sec
}

func computeSQSRetryVisibilitySeconds(receiveCount int, maxBackoff time.Duration, randFloat func() float64) int32 {
	if maxBackoff <= 0 {
		maxBackoff = 60 * time.Second
	}
	exp := receiveCount - 1
	if exp < 0 {
		exp = 0
	}
	if exp > 10 {
		exp = 10
	}
	base := 2 * time.Second * (1 << exp)
	if base > maxBackoff {
		base = maxBackoff
	}
	r := 0.5
	if randFloat != nil {
		r = randFloat()
	}
	if r < 0 {
		r = 0
	}
	if r > 1 {
		r = 1
	}
	half := base / 2
	delay := half + time.Duration(float64(half)*r)
	secs := int32((delay + time.Second - 1) / time.Second)
	return clampVisibilitySeconds(secs)
}

func isReceiptInvalidError(err error) bool {
	if err == nil {
		return false
	}
	var coded interface{ ErrorCode() string }
	if errors.As(err, &coded) {
		code := coded.ErrorCode()
		if code == "ReceiptHandleIsInvalid" || code == "AWS.SimpleQueueService.ReceiptHandleIsInvalid" {
			return true
		}
	}
	msg := err.Error()
	return strings.Contains(msg, "ReceiptHandleIsInvalid")
}

func classifyAttemptResult(ctxErr error, err error) (sqsAction, string) {
	if ctxErr == nil && errors.Is(err, errSlotQuarantined) {
		return sqsActionBackoff, "SLOT_QUARANTINED"
	}
	if err == nil {
		return sqsActionDelete, "SUCCEEDED"
	}
	var reportedErr *attemptOutcomeReportedError
	if errors.As(err, &reportedErr) {
		return sqsActionDelete, "OUTCOME_REPORTED"
	}
	var reportRejErr *reportRejectedError
	if errors.As(err, &reportRejErr) {
		if reportRejErr.disposition == workerv1.MessageDisposition_STALE_EPOCH {
			return sqsActionDelete, "REPORT_STALE_EPOCH"
		}
		if reportRejErr.safeErrorCode == "BUILD_ATTEMPT_ALREADY_REPORTED" {
			return sqsActionDelete, "BUILD_ATTEMPT_ALREADY_REPORTED"
		}
		if reportRejErr.safeErrorCode != "" {
			return sqsActionBackoff, reportRejErr.safeErrorCode
		}
		return sqsActionBackoff, "REPORT_" + reportRejErr.disposition.String()
	}
	var claimErr *claimRejectedError
	if errors.As(err, &claimErr) {
		switch claimErr.disposition {
		case workerv1.ClaimDisposition_STALE:
			return sqsActionDelete, "CLAIM_STALE"
		case workerv1.ClaimDisposition_GATE_CLOSED:
			return sqsActionDelete, "CLAIM_GATE_CLOSED"
		case workerv1.ClaimDisposition_CONFLICT:
			if claimErr.safeErrorCode == "BUILD_ATTEMPT_ALREADY_CLAIMED" {
				return sqsActionDelete, "BUILD_ATTEMPT_ALREADY_CLAIMED"
			}
			if claimErr.safeErrorCode != "" {
				return sqsActionBackoff, claimErr.safeErrorCode
			}
			return sqsActionBackoff, "CLAIM_CONFLICT"
		case workerv1.ClaimDisposition_NO_CAPACITY:
			return sqsActionBackoff, "CLAIM_NO_CAPACITY"
		case workerv1.ClaimDisposition_ALREADY_CLAIMED:
			return sqsActionBackoff, "CLAIM_ALREADY_CLAIMED"
		default:
			return sqsActionBackoff, "CLAIM_" + claimErr.disposition.String()
		}
	}
	if ctxErr != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
		return sqsActionLeave, "SHUTDOWN_ABORT"
	}
	// A local errno is not durable release evidence. Preserve queue
	// backoff and reconciliation of the existing attempt.
	var quotaErr *scratchQuotaExceededError
	if errors.As(err, &quotaErr) {
		return sqsActionBackoff, buildScratchQuotaExceeded
	}
	if st, ok := status.FromError(err); ok {
		return sqsActionBackoff, "GRPC_" + st.Code().String()
	}
	return sqsActionBackoff, "TRANSIENT_ERROR"
}

func (c *buildSQSConsumer) markInFlight(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.inFlight[key]; exists {
		return false
	}
	c.inFlight[key] = struct{}{}
	return true
}

func (c *buildSQSConsumer) unmarkInFlight(key string) {
	c.mu.Lock()
	delete(c.inFlight, key)
	c.mu.Unlock()
}

func (c *buildSQSConsumer) deleteMessage(receipt string) {
	delCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := c.client.DeleteMessage(delCtx, &sqs.DeleteMessageInput{
		QueueUrl:      aws.String(c.cfg.queueURL),
		ReceiptHandle: aws.String(receipt),
	}); err != nil {
		c.cfg.logf("build-worker: sqs action=delete_failed code=SQS_DELETE_FAILED")
	}
}

func (c *buildSQSConsumer) changeVisibility(receipt string, seconds int32) {
	visCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := c.client.ChangeMessageVisibility(visCtx, &sqs.ChangeMessageVisibilityInput{
		QueueUrl:          aws.String(c.cfg.queueURL),
		ReceiptHandle:     aws.String(receipt),
		VisibilityTimeout: clampVisibilitySeconds(seconds),
	}); err != nil {
		c.cfg.logf("build-worker: sqs action=visibility_failed code=SQS_CHANGE_VISIBILITY_FAILED")
	}
}

func (c *buildSQSConsumer) processMessage(ctx context.Context, msg types.Message) {
	receipt := aws.ToString(msg.ReceiptHandle)
	if receipt == "" {
		c.cfg.logf("build-worker: sqs message skipped code=MISSING_RECEIPT_HANDLE")
		return
	}
	receiveCount := parseReceiveCount(msg.Attributes[string(types.MessageSystemAttributeNameApproximateReceiveCount)])
	retrySecs := computeSQSRetryVisibilitySeconds(receiveCount, c.cfg.maxBackoff, c.cfg.randFloat)

	env, err := parseAndValidateBuildCommand(aws.ToString(msg.Body), msg.MessageAttributes)
	if err != nil {
		c.cfg.logf("build-worker: sqs message action=backoff receiveCount=%d code=%s", receiveCount, err.Error())
		c.changeVisibility(receipt, retrySecs)
		return
	}
	if env.ToolchainProfile != c.cfg.profile {
		mismatchSecs := clampVisibilitySeconds(int32((c.cfg.profileMismatchBackoff + time.Second - 1) / time.Second))
		c.cfg.logf("build-worker: sqs message action=backoff reason=BUILD_PROFILE_MISMATCH eventId=%s attemptId=%s profile=%s wantProfile=%s receiveCount=%d",
			env.EventID, env.BuildAttemptID, env.ToolchainProfile, c.cfg.profile, receiveCount)
		c.changeVisibility(receipt, mismatchSecs)
		return
	}

	inFlightKey := fmt.Sprintf("%s:%d", env.BuildAttemptID, env.generation)
	if !c.markInFlight(inFlightKey) {
		c.cfg.logf("build-worker: sqs message action=delete reason=DUPLICATE_IN_FLIGHT eventId=%s attemptId=%s generation=%d",
			env.EventID, env.BuildAttemptID, env.generation)
		c.deleteMessage(receipt)
		return
	}
	defer c.unmarkInFlight(inFlightKey)

	var visibilityLost atomic.Bool
	renewCtx, cancelRenew := context.WithCancel(ctx)
	renewDone := make(chan struct{})
	go func() {
		defer close(renewDone)
		ticker := time.NewTicker(c.cfg.visibilityRenewInterval)
		defer ticker.Stop()
		for {
			select {
			case <-renewCtx.Done():
				return
			case <-ticker.C:
				callCtx, cancelCall := context.WithTimeout(renewCtx, 5*time.Second)
				_, renewErr := c.client.ChangeMessageVisibility(callCtx, &sqs.ChangeMessageVisibilityInput{
					QueueUrl:          aws.String(c.cfg.queueURL),
					ReceiptHandle:     aws.String(receipt),
					VisibilityTimeout: c.cfg.visibilityTimeout,
				})
				cancelCall()
				if renewErr != nil {
					if renewCtx.Err() != nil {
						return
					}
					if isReceiptInvalidError(renewErr) {
						visibilityLost.Store(true)
						c.cfg.logf("build-worker: sqs visibility_lost eventId=%s attemptId=%s generation=%d code=RECEIPT_HANDLE_INVALID",
							env.EventID, env.BuildAttemptID, env.generation)
						return
					}
					c.cfg.logf("build-worker: sqs visibility_renew_failed eventId=%s attemptId=%s generation=%d",
						env.EventID, env.BuildAttemptID, env.generation)
				}
			}
		}
	}()

	attempt := attemptParams{
		executionID:    env.ExecutionID,
		buildJobID:     env.BuildJobID,
		attemptID:      env.BuildAttemptID,
		generation:     env.generation,
		idempotencyKey: env.IdempotencyKey,
		targetProfile:  env.ToolchainProfile,
		sourceRef:      env.SourceRef,
		expectedSHA256: env.SourceDigest,
	}
	outcome, runErr := c.runner(ctx, attempt)

	cancelRenew()
	<-renewDone

	action, reason := classifyAttemptResult(ctx.Err(), runErr)
	switch action {
	case sqsActionDelete:
		if visibilityLost.Load() {
			c.cfg.logf("build-worker: sqs message action=skip_delete reason=VISIBILITY_LOST outcome=%s eventId=%s executionId=%s buildJobId=%s attemptId=%s generation=%d",
				reason, env.EventID, env.ExecutionID, env.BuildJobID, env.BuildAttemptID, env.generation)
			return
		}
		c.deleteMessage(receipt)
		c.cfg.logf("build-worker: sqs message action=delete reason=%s eventId=%s executionId=%s buildJobId=%s attemptId=%s generation=%d artifactLifecycle=%s buildJobStatus=%s",
			reason, env.EventID, env.ExecutionID, env.BuildJobID, env.BuildAttemptID, env.generation, outcome.ArtifactLifecycle, outcome.BuildJobStatus)
	case sqsActionBackoff:
		if visibilityLost.Load() {
			c.cfg.logf("build-worker: sqs message action=skip_backoff reason=VISIBILITY_LOST code=%s eventId=%s executionId=%s buildJobId=%s attemptId=%s generation=%d",
				reason, env.EventID, env.ExecutionID, env.BuildJobID, env.BuildAttemptID, env.generation)
			return
		}
		c.changeVisibility(receipt, retrySecs)
		c.cfg.logf("build-worker: sqs message action=backoff reason=%s retrySecs=%d receiveCount=%d eventId=%s executionId=%s buildJobId=%s attemptId=%s generation=%d",
			reason, retrySecs, receiveCount, env.EventID, env.ExecutionID, env.BuildJobID, env.BuildAttemptID, env.generation)
	case sqsActionLeave:
		c.cfg.logf("build-worker: sqs message action=leave reason=%s eventId=%s executionId=%s buildJobId=%s attemptId=%s generation=%d",
			reason, env.EventID, env.ExecutionID, env.BuildJobID, env.BuildAttemptID, env.generation)
	}
}

func (c *buildSQSConsumer) Run(ctx context.Context) error {
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if c.cfg.canAccept != nil && !c.cfg.canAccept() {
			c.cfg.logf("build-worker: sqs consumer stopped reason=SLOT_QUARANTINED")
			return errSlotQuarantined
		}
		resp, err := c.client.ReceiveMessage(ctx, &sqs.ReceiveMessageInput{
			QueueUrl:            aws.String(c.cfg.queueURL),
			MaxNumberOfMessages: 1,
			WaitTimeSeconds:     c.cfg.waitTimeSeconds,
			VisibilityTimeout:   c.cfg.visibilityTimeout,
			MessageSystemAttributeNames: []types.MessageSystemAttributeName{
				types.MessageSystemAttributeNameApproximateReceiveCount,
			},
			MessageAttributeNames: []string{"All"},
		})
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			c.cfg.logf("build-worker: sqs receive_failed backoff=%s", c.cfg.pollErrorBackoff)
			timer := time.NewTimer(c.cfg.pollErrorBackoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
			continue
		}
		if resp == nil || len(resp.Messages) == 0 {
			continue
		}
		for _, msg := range resp.Messages {
			c.processMessage(ctx, msg)
			if ctx.Err() != nil {
				return ctx.Err()
			}
		}
	}
}
