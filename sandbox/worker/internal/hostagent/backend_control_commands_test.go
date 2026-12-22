package hostagent

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const (
	testCmdHostID     = "host-test-62-2-10"
	testCmdInstanceID = "11111111-1111-4111-8111-111111111111"
	testCmdBootID     = "22222222-2222-4222-8222-222222222222"
)

func newTestCommandClient(t *testing.T, handler http.HandlerFunc) (*BackendControlClient, AgentIdentity) {
	t.Helper()
	server := httptest.NewUnstartedServer(handler)
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS13}
	server.StartTLS()
	t.Cleanup(server.Close)

	identity := AgentIdentity{
		stableHostIdentity: testCmdHostID,
		instanceIdentity:   testCmdInstanceID,
		bootIdentity:       testCmdBootID,
	}
	tlsConfig := server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	tlsConfig.MinVersion = tls.VersionTLS13
	tlsConfig.InsecureSkipVerify = false

	client, err := newBackendControlClient(server.URL, tlsConfig, identity, 5*time.Second)
	if err != nil {
		t.Fatalf("newBackendControlClient failed: %v", err)
	}
	return client, identity
}

func TestBackendControlClientCommandLifecycle(t *testing.T) {
	const (
		cmdID        = "33333333-3333-4333-8333-333333333333"
		execID       = "44444444-4444-4444-8444-444444444444"
		jobID        = "55555555-5555-4555-8555-555555555555"
		attemptID    = "66666666-6666-4666-8666-666666666666"
		grantID      = "77777777-7777-4777-8777-777777777777"
		fencingEpoch = "7"
	)
	digestHex := strings.Repeat("ab", 32)
	evidenceRef := "ev-ref-62-2-10"

	client, _ := newTestCommandClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("expected POST, got %s", r.Method)
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatalf("decode request body: %v", err)
		}
		if body["agentInstanceId"] != testCmdInstanceID || body["hostBootId"] != testCmdBootID || body["fencingEpoch"] != fencingEpoch {
			t.Fatalf("unexpected identity fields: %#v", body)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/internal/host-agent/v1/commands/poll":
			if body["afterCursor"] != "0" || body["limit"] != float64(10) {
				t.Fatalf("unexpected poll params: %#v", body)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"nextCursor": "42",
					"commands": []map[string]any{{
						"commandId":          cmdID,
						"commandCursor":      "42",
						"commandType":        "CANCEL_BUILD",
						"cancellationId":     "cancel-62-2-10",
						"cancellationReason": "USER_STOP",
						"executionId":        execID,
						"buildJobId":         jobID,
						"buildAttemptId":     attemptID,
						"generation":         "1",
						"grantId":            grantID,
						"status":             "DELIVERED",
						"deliveryCount":      1,
						"lastDeliveredAt":    "2026-12-19T09:00:00.000Z",
						"stateVersion":       "2",
					}},
				},
			})
		case "/internal/host-agent/v1/commands/" + cmdID + "/ack":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"commandId":        cmdID,
					"status":           "ACKNOWLEDGED",
					"acknowledgedAt":   "2026-12-19T09:00:01.000Z",
					"stateVersion":     "3",
					"idempotentReplay": false,
				},
			})
		case "/internal/host-agent/v1/commands/" + cmdID + "/settlement-report":
			if body["evidenceDigestHex"] != digestHex || body["evidenceReference"] != evidenceRef {
				t.Fatalf("unexpected settlement body: %#v", body)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": map[string]any{
					"commandId":            cmdID,
					"grantId":              grantID,
					"status":               "SETTLEMENT_REPORTED",
					"settlementReportedAt": "2026-12-19T09:00:02.000Z",
					"settledAt":            nil,
					"stateVersion":         "4",
					"idempotentReplay":     false,
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "NOT_FOUND"})
		}
	})

	ctx := context.Background()
	pollResp, err := client.PollCommands(ctx, CommandsPollRequest{
		FencingEpoch: fencingEpoch,
		AfterCursor:  "0",
		Limit:        10,
	})
	if err != nil {
		t.Fatalf("PollCommands failed: %v", err)
	}
	if pollResp.NextCursor != "42" || len(pollResp.Commands) != 1 || pollResp.Commands[0].CommandID != cmdID {
		t.Fatalf("unexpected poll response: %#v", pollResp)
	}

	ackResp, err := client.AckCommand(ctx, cmdID, CommandAckRequest{FencingEpoch: fencingEpoch})
	if err != nil {
		t.Fatalf("AckCommand failed: %v", err)
	}
	if ackResp.Status != "ACKNOWLEDGED" || ackResp.IdempotentReplay {
		t.Fatalf("unexpected ack response: %#v", ackResp)
	}

	reportResp, err := client.ReportCommandSettlement(ctx, cmdID, CommandSettlementReportRequest{
		FencingEpoch:      fencingEpoch,
		EvidenceDigestHex: digestHex,
		EvidenceReference: evidenceRef,
	})
	if err != nil {
		t.Fatalf("ReportCommandSettlement failed: %v", err)
	}
	if reportResp.Status != "SETTLEMENT_REPORTED" || reportResp.GrantID != grantID || reportResp.SettledAt != nil {
		t.Fatalf("unexpected settlement report response: %#v", reportResp)
	}
}

func TestBackendControlClientCommandValidationAndConflict(t *testing.T) {
	const cmdID = "33333333-3333-4333-8333-333333333333"
	client, _ := newTestCommandClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "SETTLEMENT_EVIDENCE_CONFLICT"})
	})

	ctx := context.Background()
	if _, err := client.PollCommands(ctx, CommandsPollRequest{FencingEpoch: "0"}); !errors.Is(err, ErrProtocolRequest) {
		t.Fatalf("expected ErrProtocolRequest for zero fencingEpoch, got %v", err)
	}
	if _, err := client.PollCommands(ctx, CommandsPollRequest{FencingEpoch: "1", Limit: 101}); !errors.Is(err, ErrProtocolRequest) {
		t.Fatalf("expected ErrProtocolRequest for limit > 100, got %v", err)
	}
	if _, err := client.AckCommand(ctx, "not-a-uuid", CommandAckRequest{FencingEpoch: "1"}); !errors.Is(err, ErrProtocolRequest) {
		t.Fatalf("expected ErrProtocolRequest for invalid commandId, got %v", err)
	}
	if _, err := client.ReportCommandSettlement(ctx, cmdID, CommandSettlementReportRequest{
		FencingEpoch:      "1",
		EvidenceDigestHex: "short",
	}); !errors.Is(err, ErrProtocolRequest) {
		t.Fatalf("expected ErrProtocolRequest for invalid digest, got %v", err)
	}

	_, err := client.ReportCommandSettlement(ctx, cmdID, CommandSettlementReportRequest{
		FencingEpoch:      "1",
		EvidenceDigestHex: strings.Repeat("cd", 32),
	})
	var backendErr *BackendControlError
	if !errors.As(err, &backendErr) || backendErr.HTTPStatus != http.StatusConflict || backendErr.Code != "SETTLEMENT_EVIDENCE_CONFLICT" {
		t.Fatalf("expected 409 SETTLEMENT_EVIDENCE_CONFLICT, got %v", err)
	}
}
