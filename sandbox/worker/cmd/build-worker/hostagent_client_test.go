package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

func TestHostAgentClientLifecycleOverUDS(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "ha-*")
	if err != nil {
		t.Fatalf("create short tmp dir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })
	socketPath := filepath.Join(tmpDir, "agent.sock")
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		t.Fatalf("listen unix socket: %v", err)
	}
	defer listener.Close()

	var seenOps []string
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/op", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		op, _ := body["operation"].(string)
		seenOps = append(seenOps, op)
		w.Header().Set("Content-Type", "application/json")
		switch op {
		case "AcquireWorkspace":
			_ = json.NewEncoder(w).Encode(map[string]any{"workspaceId": "ws-1"})
		case "RunBuild":
			_ = json.NewEncoder(w).Encode(map[string]any{"runId": "run-1"})
		case "GetBuildResult":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"runId":               "run-1",
				"status":              "SUCCEEDED",
				"resultDigest":        "abc123",
				"artifactDisposition": "STAGED",
			})
		case "CancelBuild", "ReleaseWorkspace":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			http.Error(w, "unknown op", http.StatusBadRequest)
		}
	})

	srv := &http.Server{Handler: mux}
	go srv.Serve(listener)
	defer srv.Close()

	client, err := newHostAgentClient(socketPath, "worker-1", 2*time.Second)
	if err != nil {
		t.Fatalf("newHostAgentClient: %v", err)
	}
	identity := build.AttemptIdentity{
		ExecutionID:    "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333",
		Generation:     1,
	}
	ctx := context.Background()

	ws, err := client.AcquireWorkspace(ctx, "req-1", identity, AcquireWorkspaceRequest{
		WorkerBootID:        "boot-1",
		LeaseToken:          "lease.token",
		QuotaPolicy:         "default",
		RequestedLimitBytes: "1048576",
		ToolchainPolicy:     "cpp20",
	})
	if err != nil || ws.WorkspaceID != "ws-1" {
		t.Fatalf("AcquireWorkspace failed: ws=%+v err=%v", ws, err)
	}
	run, err := client.RunBuild(ctx, "req-2", identity, RunBuildRequest{
		WorkerBootID:       "boot-1",
		WorkspaceID:        ws.WorkspaceID,
		LeaseToken:         "lease.token",
		ToolchainProfile:   "cpp20",
		ResourcePolicyID:   "default",
		SourceRelativePath: "main.cpp",
		SourceSHA256:       "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		Deadline:           time.Now().Add(time.Minute).UTC().Format(time.RFC3339),
	})
	if err != nil || run.RunID != "run-1" {
		t.Fatalf("RunBuild failed: run=%+v err=%v", run, err)
	}
	res, err := client.GetBuildResult(ctx, "req-3", identity, ws.WorkspaceID, run.RunID)
	if err != nil || res.Status != "SUCCEEDED" {
		t.Fatalf("GetBuildResult failed: res=%+v err=%v", res, err)
	}
	if err := client.CancelBuild(ctx, "req-4", identity, ws.WorkspaceID, run.RunID, "cancel-1", "WORKER_ABORT"); err != nil {
		t.Fatalf("CancelBuild failed: %v", err)
	}
	if err := client.ReleaseWorkspace(ctx, "req-5", identity, ws.WorkspaceID, "BUILD_COMPLETE"); err != nil {
		t.Fatalf("ReleaseWorkspace failed: %v", err)
	}
	if len(seenOps) != 5 {
		t.Fatalf("expected 5 ops, got %d (%v)", len(seenOps), seenOps)
	}
}
