package hostagent

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
)

type fakeCommandClient struct {
	pollResp      CommandsPollResponse
	pollErr       error
	ackErr        error
	reportErr     error
	calls         []string
	lastPollReq   CommandsPollRequest
	lastReportReq CommandSettlementReportRequest
}

func (f *fakeCommandClient) PollCommands(_ context.Context, req CommandsPollRequest) (CommandsPollResponse, error) {
	f.calls = append(f.calls, "poll")
	f.lastPollReq = req
	if f.pollErr != nil {
		return CommandsPollResponse{}, f.pollErr
	}
	return f.pollResp, nil
}

func (f *fakeCommandClient) AckCommand(_ context.Context, id string, _ CommandAckRequest) (CommandAckResponse, error) {
	f.calls = append(f.calls, "ack:"+id)
	if f.ackErr != nil {
		return CommandAckResponse{}, f.ackErr
	}
	return CommandAckResponse{CommandID: id, Status: "ACKNOWLEDGED"}, nil
}

func (f *fakeCommandClient) ReportCommandSettlement(_ context.Context, id string, req CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	f.calls = append(f.calls, "report:"+id)
	f.lastReportReq = req
	if f.reportErr != nil {
		return CommandSettlementReportResponse{}, f.reportErr
	}
	return CommandSettlementReportResponse{CommandID: id, Status: "SETTLEMENT_REPORTED"}, nil
}

func TestCommandLoop_HappyPath(t *testing.T) {
	client := &fakeCommandClient{
		pollResp: CommandsPollResponse{
			Commands: []HostAgentCommand{
				{CommandID: "cmd-1", CommandCursor: "11", CommandType: CommandTypeCancelBuild},
			},
			NextCursor: "11",
		},
	}
	digest := strings.Repeat("a", 64)
	ref := "journal://cancel/cmd-1"

	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:       client,
		FencingEpoch: "7",
		Handler: func(_ context.Context, cmd HostAgentCommand) (SettlementEvidence, error) {
			client.calls = append(client.calls, "handle:"+cmd.CommandID)
			return SettlementEvidence{DigestHex: digest, Reference: ref}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}

	processed, err := loop.RunOnce(context.Background())
	if err != nil {
		t.Fatalf("RunOnce: %v", err)
	}
	if processed != 1 {
		t.Fatalf("expected 1 processed, got %d", processed)
	}
	wantCalls := []string{"poll", "ack:cmd-1", "handle:cmd-1", "report:cmd-1"}
	if !reflect.DeepEqual(client.calls, wantCalls) {
		t.Fatalf("unexpected call order: got %v want %v", client.calls, wantCalls)
	}
	if loop.Cursor() != "11" {
		t.Fatalf("expected cursor 11, got %s", loop.Cursor())
	}
	if client.lastReportReq.EvidenceDigestHex != digest || client.lastReportReq.EvidenceReference != ref {
		t.Fatalf("unexpected settlement report payload: %+v", client.lastReportReq)
	}
}

func TestCommandLoop_HandlerFailureDoesNotAdvanceCursor(t *testing.T) {
	client := &fakeCommandClient{
		pollResp: CommandsPollResponse{
			Commands: []HostAgentCommand{
				{CommandID: "cmd-2", CommandCursor: "22", CommandType: CommandTypeCancelBuild},
			},
			NextCursor: "22",
		},
	}
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:        client,
		FencingEpoch:  "7",
		InitialCursor: "11",
		Handler: func(_ context.Context, _ HostAgentCommand) (SettlementEvidence, error) {
			return SettlementEvidence{}, errors.New("cleanup failed")
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}

	processed, err := loop.RunOnce(context.Background())
	if err == nil {
		t.Fatal("expected error from RunOnce")
	}
	if processed != 0 {
		t.Fatalf("expected 0 processed, got %d", processed)
	}
	if loop.Cursor() != "11" {
		t.Fatalf("cursor must remain 11 on failure, got %s", loop.Cursor())
	}
	wantCalls := []string{"poll", "ack:cmd-2"}
	if !reflect.DeepEqual(client.calls, wantCalls) {
		t.Fatalf("report must not be called on handler failure: got %v want %v", client.calls, wantCalls)
	}
}

func TestCommandLoop_RejectsUnsupportedCommandType(t *testing.T) {
	client := &fakeCommandClient{
		pollResp: CommandsPollResponse{
			Commands: []HostAgentCommand{
				{CommandID: "cmd-3", CommandCursor: "33", CommandType: "UNKNOWN_TYPE"},
			},
			NextCursor: "33",
		},
	}
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:        client,
		FencingEpoch:  "7",
		InitialCursor: "11",
		Handler: func(_ context.Context, _ HostAgentCommand) (SettlementEvidence, error) {
			t.Fatal("handler must not be invoked for unsupported command")
			return SettlementEvidence{}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}

	if _, err := loop.RunOnce(context.Background()); err == nil {
		t.Fatal("expected error for unsupported command type")
	}
	if loop.Cursor() != "11" {
		t.Fatalf("cursor must remain 11, got %s", loop.Cursor())
	}
}
