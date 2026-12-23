package hostagent

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

type holFakeCommandClient struct {
	commands []HostAgentCommand
	next     string
	acked    []string
	reported []string
	ackErrBy map[string]error
}

func (f *holFakeCommandClient) PollCommands(_ context.Context, _ CommandsPollRequest) (CommandsPollResponse, error) {
	return CommandsPollResponse{Commands: f.commands, NextCursor: f.next}, nil
}

func (f *holFakeCommandClient) AckCommand(_ context.Context, id string, _ CommandAckRequest) (CommandAckResponse, error) {
	if err := f.ackErrBy[id]; err != nil {
		return CommandAckResponse{}, err
	}
	f.acked = append(f.acked, id)
	return CommandAckResponse{}, nil
}

func (f *holFakeCommandClient) ReportCommandSettlement(_ context.Context, id string, _ CommandSettlementReportRequest) (CommandSettlementReportResponse, error) {
	f.reported = append(f.reported, id)
	return CommandSettlementReportResponse{}, nil
}

func TestCommandLoopAvoidsHeadOfLineBlockingAndKeepsCursor(t *testing.T) {
	client := &holFakeCommandClient{
		commands: []HostAgentCommand{
			{CommandID: "cmd-1", CommandCursor: "11", CommandType: CommandTypeCancelBuild},
			{CommandID: "cmd-2", CommandCursor: "12", CommandType: CommandTypeCancelBuild},
		},
		next: "12",
	}
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:        client,
		FencingEpoch:  "1",
		InitialCursor: "0",
		PollLimit:     10,
		PollInterval:  time.Second,
		Handler: func(_ context.Context, cmd HostAgentCommand) (SettlementEvidence, error) {
			if cmd.CommandID == "cmd-1" {
				return SettlementEvidence{}, errors.New("run not found")
			}
			return SettlementEvidence{DigestHex: strings.Repeat("a", 64), Reference: "run:r2"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}
	processed, err := loop.RunOnce(context.Background())
	if err == nil {
		t.Fatalf("expected error from cmd-1")
	}
	if processed != 1 {
		t.Fatalf("expected processed=1 (cmd-2 settled), got %d", processed)
	}
	if len(client.reported) != 1 || client.reported[0] != "cmd-2" {
		t.Fatalf("expected cmd-2 reported, got %v", client.reported)
	}
	if loop.Cursor() != "0" {
		t.Fatalf("expected cursor to stay at 0 before failed cmd-1, got %q", loop.Cursor())
	}
}

func TestCommandLoopFastFailsOnFatalFencingError(t *testing.T) {
	client := &holFakeCommandClient{
		commands: []HostAgentCommand{
			{CommandID: "cmd-1", CommandCursor: "11", CommandType: CommandTypeCancelBuild},
			{CommandID: "cmd-2", CommandCursor: "12", CommandType: CommandTypeCancelBuild},
		},
		next: "12",
		ackErrBy: map[string]error{
			"cmd-1": &BackendControlError{HTTPStatus: http.StatusForbidden, Code: "STALE_AGENT_INSTANCE"},
		},
	}
	called := 0
	loop, err := NewCommandLoop(CommandLoopConfig{
		Client:        client,
		FencingEpoch:  "1",
		InitialCursor: "0",
		PollLimit:     10,
		PollInterval:  time.Second,
		Handler: func(_ context.Context, _ HostAgentCommand) (SettlementEvidence, error) {
			called++
			return SettlementEvidence{DigestHex: strings.Repeat("b", 64), Reference: "run:x"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewCommandLoop: %v", err)
	}
	_, err = loop.RunOnce(context.Background())
	if !isFatalBackendControlError(err) {
		t.Fatalf("expected fatal backend error, got %v", err)
	}
	if called != 0 {
		t.Fatalf("expected cmd-2 handler not called after fatal fencing error, got %d", called)
	}
}
