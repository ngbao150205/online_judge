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

	const (
		leaseID    = "55555555-5555-4555-8555-555555555555"
		leaseToken = "lease.0123456789abcdef0123456789abcdef0123456789a"
		bootID     = "44444444-4444-4444-8444-444444444444"
		wsID       = "66666666-6666-4666-8666-666666666666"
		runID      = "77777777-7777-4777-8777-777777777777"
		cancelID   = "88888888-8888-4888-8888-888888888888"
		shaHex     = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	)

	var seenOps []string
	mismatchReqID := false
	mux := http.NewServeMux()
	mux.HandleFunc("/v1", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.RawQuery != "" {
			http.Error(w, "bad method or query", http.StatusNotFound)
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		reqID, _ := body["requestId"].(string)
		op, _ := body["operation"].(string)
		seenOps = append(seenOps, op)

		if op == "AcquireWorkspace" || op == "RunBuild" {
			lease, ok := body["lease"].(map[string]any)
			if !ok || len(lease) != 2 || lease["leaseId"] != leaseID || lease["leaseToken"] != leaseToken {
				http.Error(w, "invalid lease object", http.StatusBadRequest)
				return
			}
		}

		respReqID := reqID
		if mismatchReqID {
			respReqID = "ffffffff-ffff-4fff-8fff-ffffffffffff"
		}

		var data any
		switch op {
		case "AcquireWorkspace":
			data = map[string]any{"workspaceId": wsID}
		case "RunBuild":
			if body["buildInputVersion"] != float64(2) || body["language"] != "cpp" {
				http.Error(w, "missing immutable build input contract", http.StatusBadRequest)
				return
			}
			immutableConfig, ok := body["immutableConfig"].(map[string]any)
			if !ok || immutableConfig["schemaVersion"] != float64(1) || immutableConfig["language"] != "cpp" {
				http.Error(w, "immutableConfig must be embedded as a JSON object", http.StatusBadRequest)
				return
			}
			if body["buildJobId"] != "22222222-2222-4222-8222-222222222222" {
				http.Error(w, "buildJobId was not bound to RunBuild", http.StatusBadRequest)
				return
			}
			data = map[string]any{"runId": runID}
		case "GetBuildResult":
			data = map[string]any{
				"runId":               runID,
				"status":              "SUCCEEDED",
				"resultDigest":        shaHex,
				"artifactDisposition": "STAGED",
			}
		case "CancelBuild", "ReleaseWorkspace":
			data = map[string]any{"ok": true}
		default:
			http.Error(w, "unknown op", http.StatusBadRequest)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"apiVersion": 1,
			"requestId":  respReqID,
			"data":       data,
		})
	})

	srv := &http.Server{Handler: mux}
	go srv.Serve(listener)
	defer srv.Close()

	client, err := newHostAgentClient(socketPath, "build-worker-01", 2*time.Second)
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

	if _, err := client.AcquireWorkspace(ctx, "a0000000-0000-4000-8000-000000000000", identity, AcquireWorkspaceRequest{
		WorkerBootID:        bootID,
		LeaseToken:          leaseToken,
		QuotaPolicy:         "default",
		RequestedLimitBytes: "1048576",
		ToolchainPolicy:     "linux-amd64-cpp-gcc14",
	}); err == nil {
		t.Fatalf("expected error when LeaseID is empty")
	}

	ws, err := client.AcquireWorkspace(ctx, "a0000000-0000-4000-8000-000000000001", identity, AcquireWorkspaceRequest{
		WorkerBootID:        bootID,
		LeaseID:             leaseID,
		LeaseToken:          leaseToken,
		QuotaPolicy:         "default",
		RequestedLimitBytes: "1048576",
		ToolchainPolicy:     "linux-amd64-cpp-gcc14",
	})
	if err != nil || ws.WorkspaceID != wsID {
		t.Fatalf("AcquireWorkspace failed: ws=%+v err=%v", ws, err)
	}
	run, err := client.RunBuild(ctx, "a0000000-0000-4000-8000-000000000002", identity, RunBuildRequest{
		WorkerBootID:       bootID,
		WorkspaceID:        ws.WorkspaceID,
		LeaseID:            leaseID,
		LeaseToken:         leaseToken,
		Language:           "cpp",
		ImmutableConfig:    json.RawMessage(`{"schemaVersion":1,"language":"cpp"}`),
		ToolchainProfile:   "linux-amd64-cpp-gcc14",
		ResourcePolicyID:   "default",
		SourceRelativePath: "main.cpp",
		SourceSHA256:       shaHex,
		Deadline:           time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
	})
	if err != nil || run.RunID != runID {
		t.Fatalf("RunBuild failed: run=%+v err=%v", run, err)
	}
	if _, err := client.RunBuild(ctx, "a0000000-0000-4000-8000-000000000007", identity, RunBuildRequest{
		WorkerBootID: bootID, WorkspaceID: ws.WorkspaceID, LeaseID: leaseID, LeaseToken: leaseToken,
		Language: "cpp", ToolchainProfile: "linux-amd64-cpp-gcc14", ResourcePolicyID: "default",
		SourceRelativePath: "main.cpp", SourceSHA256: shaHex,
		Deadline: time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
	}); err == nil {
		t.Fatal("RunBuild must reject missing immutableConfig before sending UDS request")
	}
	res, err := client.GetBuildResult(ctx, "a0000000-0000-4000-8000-000000000003", identity, ws.WorkspaceID, run.RunID)
	if err != nil || res.Status != "SUCCEEDED" {
		t.Fatalf("GetBuildResult failed: res=%+v err=%v", res, err)
	}
	if err := client.CancelBuild(ctx, "a0000000-0000-4000-8000-000000000004", identity, ws.WorkspaceID, run.RunID, cancelID, "WORKER_ABORT"); err != nil {
		t.Fatalf("CancelBuild failed: %v", err)
	}
	if err := client.ReleaseWorkspace(ctx, "a0000000-0000-4000-8000-000000000005", identity, ws.WorkspaceID, "BUILD_COMPLETE"); err != nil {
		t.Fatalf("ReleaseWorkspace failed: %v", err)
	}
	if len(seenOps) != 5 {
		t.Fatalf("expected 5 ops, got %d (%v)", len(seenOps), seenOps)
	}

	mismatchReqID = true
	if _, err := client.GetBuildResult(ctx, "a0000000-0000-4000-8000-000000000006", identity, ws.WorkspaceID, run.RunID); err == nil {
		t.Fatalf("expected error on response requestId mismatch")
	}
}
