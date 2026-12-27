package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/sqs"
	"github.com/aws/aws-sdk-go-v2/service/sqs/types"
	workerv1 "kltn-worker/gen/judge/worker/v1"
)

type codedTestError struct {
	code string
	msg  string
}

func (e codedTestError) Error() string     { return e.msg }
func (e codedTestError) ErrorCode() string { return e.code }

type fakeSQSClient struct {
	mu                sync.Mutex
	messages          []*sqs.ReceiveMessageOutput
	receiveErrs       []error
	deletedReceipts   []string
	visibilityChanges []int32
	visibilityErr     error
	onReceive         func(call int)
	receiveCalls      int
	visCh             chan int32
}

func (f *fakeSQSClient) ReceiveMessage(ctx context.Context, _ *sqs.ReceiveMessageInput, _ ...func(*sqs.Options)) (*sqs.ReceiveMessageOutput, error) {
	f.mu.Lock()
	call := f.receiveCalls
	f.receiveCalls++
	var err error
	if len(f.receiveErrs) > 0 {
		err = f.receiveErrs[0]
		f.receiveErrs = f.receiveErrs[1:]
	}
	var out *sqs.ReceiveMessageOutput
	if err == nil && len(f.messages) > 0 {
		out = f.messages[0]
		f.messages = f.messages[1:]
	}
	onRecv := f.onReceive
	f.mu.Unlock()

	if onRecv != nil {
		onRecv(call)
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	if out != nil {
		return out, nil
	}
	return &sqs.ReceiveMessageOutput{}, nil
}

func (f *fakeSQSClient) ChangeMessageVisibility(_ context.Context, params *sqs.ChangeMessageVisibilityInput, _ ...func(*sqs.Options)) (*sqs.ChangeMessageVisibilityOutput, error) {
	f.mu.Lock()
	err := f.visibilityErr
	if err == nil {
		f.visibilityChanges = append(f.visibilityChanges, params.VisibilityTimeout)
	}
	ch := f.visCh
	f.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if ch != nil {
		select {
		case ch <- params.VisibilityTimeout:
		default:
		}
	}
	return &sqs.ChangeMessageVisibilityOutput{}, nil
}

func (f *fakeSQSClient) DeleteMessage(_ context.Context, params *sqs.DeleteMessageInput, _ ...func(*sqs.Options)) (*sqs.DeleteMessageOutput, error) {
	f.mu.Lock()
	f.deletedReceipts = append(f.deletedReceipts, aws.ToString(params.ReceiptHandle))
	f.mu.Unlock()
	return &sqs.DeleteMessageOutput{}, nil
}

func (f *fakeSQSClient) snapshot() (deleted []string, vis []int32) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.deletedReceipts...), append([]int32(nil), f.visibilityChanges...)
}

func validEnvelopeMap() map[string]any {
	executionID := "11111111-1111-4111-8111-111111111111"
	buildJobID := "22222222-2222-4222-8222-222222222222"
	attemptID := "33333333-3333-4333-8333-333333333333"
	artifactID := "44444444-4444-4444-8444-444444444444"
	eventID := fmt.Sprintf("build-request:%s:1", attemptID)
	objectKey := fmt.Sprintf("artifacts/%s/build-attempts/%s/artifact.bin", executionID, attemptID)
	manifestKey := fmt.Sprintf("artifacts/%s/build-attempts/%s/manifest.json", executionID, attemptID)
	return map[string]any{
		"schemaVersion":     1,
		"eventId":           eventID,
		"eventType":         "BuildRequested",
		"idempotencyKey":    eventID,
		"executionId":       executionID,
		"buildJobId":        buildJobID,
		"buildAttemptId":    attemptID,
		"fencingGeneration": "1",
		"sourceRef":         "interactive-execution:" + executionID,
		"sourceDigest":      strings.Repeat("a", 64),
		"language":          "cpp",
		"targetPlatform":    "linux/arm64",
		"toolchainProfile":  "linux-arm64-cpp-gcc14",
		"limits":            map[string]any{"timeLimitMs": 2000, "memoryLimitMiB": 256},
		"deadlineAt":        "2026-12-27T10:00:00.000Z",
		"artifactId":        artifactID,
		"artifactVersion":   1,
		"objectKey":         objectKey,
		"manifestKey":       manifestKey,
		"artifactKey":       objectKey,
	}
}

func validAttrs(eventID string) map[string]types.MessageAttributeValue {
	return map[string]types.MessageAttributeValue{
		"eventType":    {DataType: aws.String("String"), StringValue: aws.String("BuildRequested")},
		"eventVersion": {DataType: aws.String("Number"), StringValue: aws.String("1")},
		"eventId":      {DataType: aws.String("String"), StringValue: aws.String(eventID)},
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal json: %v", err)
	}
	return string(b)
}

func makeMsg(receipt, body string, receiveCount string, attrs map[string]types.MessageAttributeValue) types.Message {
	return types.Message{
		ReceiptHandle: aws.String(receipt),
		Body:          aws.String(body),
		Attributes: map[string]string{
			string(types.MessageSystemAttributeNameApproximateReceiveCount): receiveCount,
		},
		MessageAttributes: attrs,
	}
}

func TestParseAndValidateBuildCommand(t *testing.T) {
	base := validEnvelopeMap()
	eventID := base["eventId"].(string)
	env, err := parseAndValidateBuildCommand(mustJSON(t, base), validAttrs(eventID))
	if err != nil {
		t.Fatalf("expected valid envelope, got error: %v", err)
	}
	if env.generation != 1 {
		t.Fatalf("expected generation=1, got %d", env.generation)
	}

	// Trailing garbage
	if _, err := parseAndValidateBuildCommand(mustJSON(t, base)+" {}", nil); err == nil {
		t.Fatal("expected error for trailing JSON")
	}

	// Oversized payload
	if _, err := parseAndValidateBuildCommand(strings.Repeat("x", maxBuildCommandBytes+1), nil); err == nil {
		t.Fatal("expected error for oversized payload")
	}

	cases := []struct {
		name   string
		mutate func(m map[string]any)
		attrs  map[string]types.MessageAttributeValue
	}{
		{"wrong schemaVersion", func(m map[string]any) { m["schemaVersion"] = 2 }, nil},
		{"wrong eventType", func(m map[string]any) { m["eventType"] = "OtherEvent" }, nil},
		{"idempotencyKey mismatch", func(m map[string]any) { m["idempotencyKey"] = "other" }, nil},
		{"invalid uuid", func(m map[string]any) { m["buildAttemptId"] = "not-a-uuid" }, nil},
		{"generation zero", func(m map[string]any) { m["fencingGeneration"] = "0" }, nil},
		{"generation leading zero", func(m map[string]any) { m["fencingGeneration"] = "01" }, nil},
		{"generation negative", func(m map[string]any) { m["fencingGeneration"] = "-1" }, nil},
		{"invalid sha256", func(m map[string]any) { m["sourceDigest"] = "abcd" }, nil},
		{"unsupported language", func(m map[string]any) { m["language"] = "rust" }, nil},
		{"unsupported platform", func(m map[string]any) { m["targetPlatform"] = "darwin/arm64" }, nil},
		{"missing limits", func(m map[string]any) { m["limits"] = nil }, nil},
		{"invalid deadlineAt", func(m map[string]any) { m["deadlineAt"] = "not-a-time" }, nil},
		{"artifactVersion zero", func(m map[string]any) { m["artifactVersion"] = 0 }, nil},
		{"artifactKey mismatch", func(m map[string]any) { m["artifactKey"] = "different/key" }, nil},
		{"attr eventId mismatch", func(m map[string]any) {}, map[string]types.MessageAttributeValue{
			"eventId": {DataType: aws.String("String"), StringValue: aws.String("wrong-id")},
		}},
		{"attr eventVersion mismatch", func(m map[string]any) {}, map[string]types.MessageAttributeValue{
			"eventVersion": {DataType: aws.String("Number"), StringValue: aws.String("2")},
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := validEnvelopeMap()
			tc.mutate(m)
			if _, err := parseAndValidateBuildCommand(mustJSON(t, m), tc.attrs); err == nil {
				t.Fatalf("expected validation failure for %s", tc.name)
			}
		})
	}
}

func TestValidateSQSConfig(t *testing.T) {
	t.Setenv("SQS_QUEUE_URL", "https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-jobs")
	t.Setenv("RESULT_QUEUE_URL", "https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-results")

	cfg := validTestConfig()
	if err := validateSQSConfig(cfg); err != nil {
		t.Fatalf("empty queue URL should pass: %v", err)
	}

	cfg.sqsQueueURL = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/build-commands"
	cfg.awsRegion = "ap-southeast-1"
	cfg.sqsWaitTimeSeconds = 20
	cfg.sqsVisibilityTimeout = 60
	cfg.sqsMaxBackoff = 60 * time.Second
	if err := validateSQSConfig(cfg); err != nil {
		t.Fatalf("expected valid SQS config: %v", err)
	}

	dupLegacy := cfg
	dupLegacy.sqsQueueURL = "https://sqs.ap-southeast-1.amazonaws.com/123456789012/legacy-jobs/"
	if err := validateSQSConfig(dupLegacy); err == nil {
		t.Fatal("expected error when build queue matches SQS_QUEUE_URL")
	}

	badScheme := cfg
	badScheme.sqsQueueURL = "ftp://example.com/queue"
	if err := validateSQSConfig(badScheme); err == nil {
		t.Fatal("expected error for invalid queue URL scheme")
	}

	badVis := cfg
	badVis.sqsVisibilityTimeout = 10
	if err := validateSQSConfig(badVis); err == nil {
		t.Fatal("expected error for too-small visibility timeout")
	}

	badWait := cfg
	badWait.sqsWaitTimeSeconds = 25
	if err := validateSQSConfig(badWait); err == nil {
		t.Fatal("expected error for wait time > 20")
	}
}

func TestComputeSQSRetryVisibilitySeconds(t *testing.T) {
	if got := computeSQSRetryVisibilitySeconds(1, 60*time.Second, func() float64 { return 0 }); got != 1 {
		t.Fatalf("rc=1 r=0 want 1, got %d", got)
	}
	if got := computeSQSRetryVisibilitySeconds(1, 60*time.Second, func() float64 { return 1 }); got != 2 {
		t.Fatalf("rc=1 r=1 want 2, got %d", got)
	}
	if got := computeSQSRetryVisibilitySeconds(4, 60*time.Second, func() float64 { return 1 }); got != 16 {
		t.Fatalf("rc=4 r=1 want 16, got %d", got)
	}
	if got := computeSQSRetryVisibilitySeconds(20, 60*time.Second, func() float64 { return 1 }); got != 60 {
		t.Fatalf("rc=20 r=1 want cap 60, got %d", got)
	}
}

func TestSQSConsumerProcessMessageDispositions(t *testing.T) {
	tests := []struct {
		name        string
		runErr      error
		wantDelete  bool
		wantBackoff bool
		ctxCancel   bool
	}{
		{"success", nil, true, false, false},
		{"claim stale", &claimRejectedError{disposition: workerv1.ClaimDisposition_STALE}, true, false, false},
		{"claim gate closed", &claimRejectedError{disposition: workerv1.ClaimDisposition_GATE_CLOSED}, true, false, false},
		{"claim conflict already claimed by other", &claimRejectedError{disposition: workerv1.ClaimDisposition_CONFLICT, safeErrorCode: "BUILD_ATTEMPT_ALREADY_CLAIMED"}, true, false, false},
		{"claim conflict other code", &claimRejectedError{disposition: workerv1.ClaimDisposition_CONFLICT, safeErrorCode: "OTHER_CONFLICT"}, false, true, false},
		{"claim no capacity", &claimRejectedError{disposition: workerv1.ClaimDisposition_NO_CAPACITY}, false, true, false},
		{"claim already claimed same worker", &claimRejectedError{disposition: workerv1.ClaimDisposition_ALREADY_CLAIMED}, false, true, false},
		{"upload failed after accepted report", &attemptOutcomeReportedError{disposition: workerv1.MessageDisposition_ACCEPTED, err: errors.New("minio down")}, true, false, false},
		{"report stale epoch", &reportRejectedError{disposition: workerv1.MessageDisposition_STALE_EPOCH}, true, false, false},
		{"report already reported", &reportRejectedError{disposition: workerv1.MessageDisposition_REJECTED, safeErrorCode: "BUILD_ATTEMPT_ALREADY_REPORTED"}, true, false, false},
		{"report event conflict", &reportRejectedError{disposition: workerv1.MessageDisposition_REJECTED, safeErrorCode: "BUILD_OUTCOME_EVENT_CONFLICT"}, false, true, false},
		{"transient error", errors.New("temporary rpc error"), false, true, false},
		{"shutdown abort leaves message", context.Canceled, false, false, true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeSQSClient{}
			base := validEnvelopeMap()
			eventID := base["eventId"].(string)
			msg := makeMsg("rcpt-1", mustJSON(t, base), "2", validAttrs(eventID))

			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.ctxCancel {
				cancel()
			}

			var captured attemptParams
			c := newBuildSQSConsumer(fake, sqsConsumerConfig{
				queueURL:                "https://sqs.local/build-commands",
				profile:                 "linux-arm64-cpp-gcc14",
				visibilityTimeout:       60,
				visibilityRenewInterval: time.Hour,
				maxBackoff:              60 * time.Second,
				randFloat:               func() float64 { return 1 },
				logf:                    func(string, ...any) {},
			}, func(_ context.Context, attempt attemptParams) (attemptOutcome, error) {
				captured = attempt
				return attemptOutcome{ArtifactLifecycle: "READY", BuildJobStatus: "SUCCEEDED"}, tc.runErr
			})

			c.processMessage(ctx, msg)
			if captured.idempotencyKey != eventID || captured.generation != 1 {
				t.Fatalf("unexpected attempt params: %+v", captured)
			}
			deleted, vis := fake.snapshot()
			if tc.wantDelete && len(deleted) != 1 {
				t.Fatalf("expected 1 delete, got deleted=%v vis=%v", deleted, vis)
			}
			if !tc.wantDelete && len(deleted) != 0 {
				t.Fatalf("expected 0 deletes, got deleted=%v vis=%v", deleted, vis)
			}
			if tc.wantBackoff && len(vis) != 1 {
				t.Fatalf("expected 1 visibility backoff, got deleted=%v vis=%v", deleted, vis)
			}
			if !tc.wantBackoff && len(vis) != 0 {
				t.Fatalf("expected 0 visibility backoff, got deleted=%v vis=%v", deleted, vis)
			}
		})
	}
}

func TestSQSConsumerPoisonAndProfileMismatch(t *testing.T) {
	// Poison JSON
	fake := &fakeSQSClient{}
	var called atomic.Bool
	c := newBuildSQSConsumer(fake, sqsConsumerConfig{
		queueURL:          "https://sqs.local/build-commands",
		profile:           "linux-arm64-cpp-gcc14",
		visibilityTimeout: 60,
		maxBackoff:        60 * time.Second,
		randFloat:         func() float64 { return 1 },
		logf:              func(string, ...any) {},
	}, func(context.Context, attemptParams) (attemptOutcome, error) {
		called.Store(true)
		return attemptOutcome{}, nil
	})
	c.processMessage(context.Background(), makeMsg("rcpt-bad", "{not-json", "1", nil))
	if called.Load() {
		t.Fatal("runner must not be called on invalid JSON")
	}
	deleted, vis := fake.snapshot()
	if len(deleted) != 0 || len(vis) != 1 {
		t.Fatalf("poison message should backoff without delete: deleted=%v vis=%v", deleted, vis)
	}

	// Profile mismatch
	fake2 := &fakeSQSClient{}
	c2 := newBuildSQSConsumer(fake2, sqsConsumerConfig{
		queueURL:               "https://sqs.local/build-commands",
		profile:                "linux-amd64-cpp-gcc14",
		visibilityTimeout:      60,
		profileMismatchBackoff: 12 * time.Second,
		logf:                   func(string, ...any) {},
	}, func(context.Context, attemptParams) (attemptOutcome, error) {
		t.Fatal("runner must not be called on profile mismatch")
		return attemptOutcome{}, nil
	})
	base := validEnvelopeMap()
	c2.processMessage(context.Background(), makeMsg("rcpt-prof", mustJSON(t, base), "1", validAttrs(base["eventId"].(string))))
	del2, vis2 := fake2.snapshot()
	if len(del2) != 0 || len(vis2) != 1 || vis2[0] != 12 {
		t.Fatalf("profile mismatch expected backoff=12s without delete, got del=%v vis=%v", del2, vis2)
	}
}

func TestSQSConsumerVisibilityRenewAndLostReceipt(t *testing.T) {
	// Normal renew extends visibility and still deletes after success
	fake := &fakeSQSClient{visCh: make(chan int32, 4)}
	c := newBuildSQSConsumer(fake, sqsConsumerConfig{
		queueURL:                "https://sqs.local/build-commands",
		profile:                 "linux-arm64-cpp-gcc14",
		visibilityTimeout:       45,
		visibilityRenewInterval: 15 * time.Millisecond,
		logf:                    func(string, ...any) {},
	}, func(_ context.Context, _ attemptParams) (attemptOutcome, error) {
		select {
		case <-fake.visCh:
		case <-time.After(time.Second):
			return attemptOutcome{}, errors.New("visibility renewal never fired")
		}
		return attemptOutcome{}, nil
	})
	base := validEnvelopeMap()
	c.processMessage(context.Background(), makeMsg("rcpt-renew", mustJSON(t, base), "1", validAttrs(base["eventId"].(string))))
	deleted, vis := fake.snapshot()
	if len(deleted) != 1 || len(vis) < 1 || vis[0] != 45 {
		t.Fatalf("expected renew=45 and delete=1, got deleted=%v vis=%v", deleted, vis)
	}

	// ReceiptHandleIsInvalid marks visibilityLost -> skip final delete without aborting build
	fakeLost := &fakeSQSClient{
		visibilityErr: codedTestError{code: "ReceiptHandleIsInvalid", msg: "expired handle"},
	}
	var buildCompleted atomic.Bool
	cLost := newBuildSQSConsumer(fakeLost, sqsConsumerConfig{
		queueURL:                "https://sqs.local/build-commands",
		profile:                 "linux-arm64-cpp-gcc14",
		visibilityTimeout:       45,
		visibilityRenewInterval: 15 * time.Millisecond,
		logf:                    func(string, ...any) {},
	}, func(_ context.Context, _ attemptParams) (attemptOutcome, error) {
		time.Sleep(60 * time.Millisecond)
		buildCompleted.Store(true)
		return attemptOutcome{}, nil
	})
	cLost.processMessage(context.Background(), makeMsg("rcpt-lost", mustJSON(t, base), "1", validAttrs(base["eventId"].(string))))
	if !buildCompleted.Load() {
		t.Fatal("build should complete even if SQS visibility handle expired")
	}
	delLost, _ := fakeLost.snapshot()
	if len(delLost) != 0 {
		t.Fatalf("must skip DeleteMessage after ReceiptHandleIsInvalid, got %v", delLost)
	}
}

func TestSQSConsumerRunStopsCleanlyOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	base := validEnvelopeMap()
	msg := makeMsg("rcpt-run-1", mustJSON(t, base), "1", validAttrs(base["eventId"].(string)))

	fake := &fakeSQSClient{
		receiveErrs: []error{errors.New("transient sqs error")},
		messages:    []*sqs.ReceiveMessageOutput{{Messages: []types.Message{msg}}},
		onReceive: func(call int) {
			if call >= 2 {
				cancel()
			}
		},
	}

	var ran atomic.Int32
	c := newBuildSQSConsumer(fake, sqsConsumerConfig{
		queueURL:                "https://sqs.local/build-commands",
		profile:                 "linux-arm64-cpp-gcc14",
		visibilityTimeout:       60,
		visibilityRenewInterval: time.Hour,
		pollErrorBackoff:        10 * time.Millisecond,
		logf:                    func(string, ...any) {},
	}, func(_ context.Context, _ attemptParams) (attemptOutcome, error) {
		ran.Add(1)
		return attemptOutcome{}, nil
	})

	err := c.Run(ctx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if ran.Load() != 1 {
		t.Fatalf("expected runner called once, got %d", ran.Load())
	}
	del, _ := fake.snapshot()
	if len(del) != 1 || del[0] != "rcpt-run-1" {
		t.Fatalf("expected rcpt-run-1 deleted, got %v", del)
	}
}
