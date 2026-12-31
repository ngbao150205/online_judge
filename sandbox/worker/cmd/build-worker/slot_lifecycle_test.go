package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestLocalSlotLifecycleHappyPathAndMetrics(t *testing.T) {
	var logs []string
	slots := newLocalSlotTracker(0, func(format string, args ...any) {
		logs = append(logs, fmt.Sprintf(format, args...))
	})

	if slots.State() != slotStateReady || !slots.Healthy() || !slots.CanAccept() || slots.ActiveSlots() != 0 {
		t.Fatalf("unexpected initial state: state=%s healthy=%v canAccept=%v active=%d",
			slots.State(), slots.Healthy(), slots.CanAccept(), slots.ActiveSlots())
	}

	if err := slots.Reserve("att-1"); err != nil {
		t.Fatalf("Reserve failed: %v", err)
	}
	if slots.State() != slotStateReserved || slots.ActiveSlots() != 1 || slots.CanAccept() {
		t.Fatalf("expected RESERVED active=1 canAccept=false, got state=%s active=%d", slots.State(), slots.ActiveSlots())
	}
	if err := slots.Reserve("att-2"); !errors.Is(err, errSlotBusy) {
		t.Fatalf("expected errSlotBusy on double reserve, got %v", err)
	}

	slots.EnterBusy("att-1")
	if slots.State() != slotStateBusy {
		t.Fatalf("expected BUSY, got %s", slots.State())
	}
	slots.EnterUploading("att-1")
	if slots.State() != slotStateUploading {
		t.Fatalf("expected UPLOADING, got %s", slots.State())
	}
	slots.EnterSettling("att-1")
	if slots.State() != slotStateSettling {
		t.Fatalf("expected SETTLING, got %s", slots.State())
	}
	slots.EnterResetting("BUILD_COMPLETE", "att-1")
	if slots.State() != slotStateResetting {
		t.Fatalf("expected RESETTING, got %s", slots.State())
	}
	slots.FinishReset("BUILD_COMPLETE", "att-1")
	if slots.State() != slotStateReady || !slots.Healthy() || !slots.CanAccept() || slots.ActiveSlots() != 0 {
		t.Fatalf("expected READY after FinishReset, got state=%s healthy=%v active=%d",
			slots.State(), slots.Healthy(), slots.ActiveSlots())
	}

	joinedLogs := strings.Join(logs, "\n")
	for _, want := range []string{
		"from=READY to=RESERVED",
		"from=RESERVED to=BUSY",
		"from=BUSY to=UPLOADING",
		"from=UPLOADING to=SETTLING",
		"from=SETTLING to=RESETTING",
		"from=RESETTING to=READY",
	} {
		if !strings.Contains(joinedLogs, want) {
			t.Fatalf("missing expected log %q in:\n%s", want, joinedLogs)
		}
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	slots.metricsHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 from /metrics, got %d", rec.Code)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`build_worker_slot_state{slot_id="0",state="READY"} 1`,
		`build_worker_slot_state{slot_id="0",state="QUARANTINED"} 0`,
		`build_worker_slot_transitions_total{slot_id="0",from="READY",to="RESERVED"} 1`,
		`build_worker_slot_transitions_total{slot_id="0",from="BUSY",to="UPLOADING"} 1`,
		`build_worker_slot_transitions_total{slot_id="0",from="RESETTING",to="READY"} 1`,
		`build_worker_slot_quarantined_total{slot_id="0"} 0`,
		`build_worker_slot_reset_failures_total{slot_id="0"} 0`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing metric line %q in:\n%s", want, body)
		}
	}
}

func TestLocalSlotLifecycleCompileErrorAndQuarantineFailClosed(t *testing.T) {
	slots := newLocalSlotTracker(0, nil)

	if err := slots.Reserve("att-ce"); err != nil {
		t.Fatalf("Reserve failed: %v", err)
	}
	slots.EnterBusy("att-ce")
	slots.EnterSettling("att-ce")
	slots.EnterResetting("BUILD_FAILED", "att-ce")
	slots.FinishReset("BUILD_FAILED", "att-ce")
	if slots.State() != slotStateReady {
		t.Fatalf("expected READY after CE cleanup, got %s", slots.State())
	}

	if err := slots.Reserve("att-leak"); err != nil {
		t.Fatalf("Reserve failed: %v", err)
	}
	slots.EnterBusy("att-leak")
	slots.EnterResetting("BUILD_FAILED", "att-leak")
	slots.Quarantine("RELEASE_WORKSPACE_FAILED", "att-leak")

	if slots.State() != slotStateQuarantined || slots.Healthy() || slots.CanAccept() || slots.ActiveSlots() != 1 {
		t.Fatalf("expected QUARANTINED healthy=false canAccept=false active=1, got state=%s healthy=%v canAccept=%v active=%d",
			slots.State(), slots.Healthy(), slots.CanAccept(), slots.ActiveSlots())
	}

	slots.FinishReset("ATTEMPT_RECOVERY", "att-leak")
	if slots.State() != slotStateQuarantined {
		t.Fatalf("quarantined slot must not transition back to READY, got %s", slots.State())
	}
	if err := slots.Reserve("att-next"); !errors.Is(err, errSlotQuarantined) {
		t.Fatalf("expected errSlotQuarantined, got %v", err)
	}

	var buf bytes.Buffer
	slots.WritePrometheusMetrics(&buf)
	out := buf.String()
	for _, want := range []string{
		`build_worker_slot_state{slot_id="0",state="QUARANTINED"} 1`,
		`build_worker_slot_state{slot_id="0",state="READY"} 0`,
		`build_worker_slot_transitions_total{slot_id="0",from="RESETTING",to="QUARANTINED"} 1`,
		`build_worker_slot_quarantined_total{slot_id="0"} 1`,
		`build_worker_slot_reset_failures_total{slot_id="0"} 1`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing metric line %q in:\n%s", want, out)
		}
	}
}

func TestLocalSlotLifecycleConcurrentRaceAndSQSStopOnQuarantine(t *testing.T) {
	slots := newLocalSlotTracker(0, nil)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			_ = slots.Reserve("att-race")
			slots.EnterBusy("att-race")
			slots.EnterSettling("att-race")
			slots.EnterResetting("BUILD_COMPLETE", "att-race")
			slots.FinishReset("BUILD_COMPLETE", "att-race")
		}
	}()
	go func() {
		defer wg.Done()
		var buf bytes.Buffer
		for i := 0; i < 40; i++ {
			_ = slots.ActiveSlots()
			_ = slots.Healthy()
			_ = slots.CanAccept()
			buf.Reset()
			slots.WritePrometheusMetrics(&buf)
		}
	}()
	wg.Wait()

	consumer := newBuildSQSConsumer(nil, sqsConsumerConfig{
		queueURL: "http://127.0.0.1:4566/000000000000/build-commands",
		profile:  "cpp.gcc14",
		canAccept: func() bool {
			return false
		},
		logf: func(string, ...any) {},
	}, func(context.Context, attemptParams) (attemptOutcome, error) {
		return attemptOutcome{}, nil
	})
	if err := consumer.Run(context.Background()); !errors.Is(err, errSlotQuarantined) {
		t.Fatalf("expected errSlotQuarantined from consumer.Run, got %v", err)
	}

	action, reason := classifyAttemptResult(nil, errSlotQuarantined)
	if action != sqsActionBackoff || reason != "SLOT_QUARANTINED" {
		t.Fatalf("expected backoff/SLOT_QUARANTINED, got action=%v reason=%q", action, reason)
	}
}

func TestValidateConfigMetricsListen(t *testing.T) {
	base := config{
		target:               "127.0.0.1:50051",
		caFile:               "ca.pem",
		certFile:             "client.pem",
		keyFile:              "client.key",
		hostAgentSocket:      "/run/kltn/host-agent.sock",
		hostAgentTimeout:     10 * time.Second,
		workerID:             "w1",
		bootID:               "b1",
		hostID:               "h1",
		profile:              "cpp.gcc14",
		capability:           "cpp.gcc14",
		maxSlots:             1,
		leaseRenewInterval:   10 * time.Second,
		shutdownTimeout:      10 * time.Second,
		quotaPolicy:          "default",
		workspaceQuotaBytes:  64 * 1024 * 1024,
		resourcePolicyID:     "default",
		sqsWaitTimeSeconds:   20,
		sqsVisibilityTimeout: 60,
		sqsMaxBackoff:        60 * time.Second,
	}
	base.metricsListen = "127.0.0.1:9102"
	if err := validateConfig(base); err != nil {
		t.Fatalf("expected valid metrics-listen to pass, got %v", err)
	}
	base.metricsListen = "invalid-address"
	if err := validateConfig(base); err == nil {
		t.Fatalf("expected invalid metrics-listen to fail")
	}
}
