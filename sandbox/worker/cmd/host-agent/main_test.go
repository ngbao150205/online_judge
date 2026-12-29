package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kltn-worker/internal/build"
	"kltn-worker/internal/hostagent"
)

const (
	resolverExecutionID = "10000000-0000-4000-8000-000000000001"
	resolverBuildJobID  = "20000000-0000-4000-8000-000000000002"
	resolverAttemptID   = "30000000-0000-4000-8000-000000000003"
	resolverWorkspaceID = "40000000-0000-4000-8000-000000000004"
)

func resolverFixture(t *testing.T, platform string) (string, hostagent.RunBuildRequest, []byte) {
	t.Helper()
	workspace := t.TempDir()
	source := []byte("int main() { return 0; }\n")
	if err := os.WriteFile(filepath.Join(workspace, "main.cpp"), source, 0o600); err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(source)
	deadline := time.Now().UTC().Add(2 * time.Minute).Format(time.RFC3339Nano)
	config := build.ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: resolverExecutionID, BuildJobID: resolverBuildJobID,
		BuildAttemptID: resolverAttemptID, FencingGeneration: "7", Language: "cpp",
		TargetProfile: "linux-amd64-cpp-gcc14", PolicyVersion: "policy-v2", DeadlineAt: deadline,
		Limits: build.Limits{TimeLimitMs: 2000, MemoryLimitMiB: 256, OutputLimitBytes: 4096},
		Artifact: build.ArtifactConfiguration{
			Platform: platform, ABIProfile: "gcc-14-linux-amd64",
			ToolchainHash: "sha256:" + hex.EncodeToString(make([]byte, sha256.Size)),
			RuntimeHash:   "sha256:" + hex.EncodeToString(make([]byte, sha256.Size)),
		},
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	request := hostagent.RunBuildRequest{
		ExecutionID: resolverExecutionID, BuildJobID: resolverBuildJobID,
		BuildAttemptID: resolverAttemptID, Generation: "7", WorkerBootID: "50000000-0000-4000-8000-000000000005",
		WorkspaceID: resolverWorkspaceID, BuildInputVersion: hostagent.RunBuildInputContractVersion,
		Language: "cpp", ImmutableConfig: encoded, ToolchainProfile: "linux-amd64-cpp-gcc14",
		ResourcePolicyID: "default-v1", SourceRelativePath: "main.cpp",
		SourceSHA256: hex.EncodeToString(digest[:]), Deadline: deadline,
	}
	return workspace, request, source
}

func TestWorkspaceInputResolverValidatesImmutableInputAndAMD64Target(t *testing.T) {
	workspace, request, source := resolverFixture(t, "linux/amd64")
	resolver := makeWorkspaceInputResolver()
	input, err := resolver(context.Background(), hostagent.AuthenticatedPeer{}, hostagent.RequestEnvelope{}, request, workspace)
	if err != nil {
		t.Fatalf("resolver rejected valid immutable input: %v", err)
	}
	if input.ExecutionID != resolverExecutionID || input.BuildJobID != resolverBuildJobID ||
		input.BuildAttemptID != resolverAttemptID || input.Generation != 7 {
		t.Fatalf("claim identity was not preserved: %+v", input)
	}
	if input.Language != "cpp" || input.Profile != "linux-amd64-cpp-gcc14" || input.WorkspaceID != resolverWorkspaceID {
		t.Fatalf("immutable input metadata was not preserved: %+v", input)
	}
	if input.Artifact.Platform != "linux/amd64" || string(input.Source) != string(source) || input.SourceSHA256 == ([sha256.Size]byte{}) {
		t.Fatalf("source or target metadata was not validated: %+v", input)
	}
	if input.Plan.Executable != "" || len(input.Plan.Arguments) != 0 {
		t.Fatalf("D2-B1 resolver must not inject a hardcoded BuildPlan: %+v", input.Plan)
	}
	if !input.DeadlineAt.Equal(mustParseResolverDeadline(t, request.Deadline)) {
		t.Fatalf("deadline differs from immutable config: got %s want %s", input.DeadlineAt, request.Deadline)
	}
}

func mustParseResolverDeadline(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestWorkspaceInputResolverRejectsUnboundOrMutableRequestFields(t *testing.T) {
	tests := map[string]func(*hostagent.RunBuildRequest){
		"wrong contract version":     func(req *hostagent.RunBuildRequest) { req.BuildInputVersion = 1 },
		"wrong claimed attempt":      func(req *hostagent.RunBuildRequest) { req.BuildAttemptID = "30000000-0000-4000-8000-000000000099" },
		"wrong language":             func(req *hostagent.RunBuildRequest) { req.Language = "python" },
		"wrong source path":          func(req *hostagent.RunBuildRequest) { req.SourceRelativePath = "../main.cpp" },
		"wrong source digest":        func(req *hostagent.RunBuildRequest) { req.SourceSHA256 = string(make([]byte, 64)) },
		"malformed immutable config": func(req *hostagent.RunBuildRequest) { req.ImmutableConfig = json.RawMessage(`{"schemaVersion":`) },
		"request deadline tampering": func(req *hostagent.RunBuildRequest) {
			req.Deadline = time.Now().UTC().Add(3 * time.Minute).Format(time.RFC3339Nano)
		},
		"missing build job identity": func(req *hostagent.RunBuildRequest) { req.BuildJobID = "" },
	}
	for name, mutate := range tests {
		t.Run(name, func(t *testing.T) {
			workspace, request, _ := resolverFixture(t, "linux/amd64")
			mutate(&request)
			if _, err := makeWorkspaceInputResolver()(context.Background(), hostagent.AuthenticatedPeer{}, hostagent.RequestEnvelope{}, request, workspace); err == nil {
				t.Fatal("resolver accepted a request that is not bound to immutable config")
			}
		})
	}
}

func TestWorkspaceInputResolverRejectsNonAMD64ImmutableTarget(t *testing.T) {
	workspace, request, _ := resolverFixture(t, "linux/arm64")
	if _, err := makeWorkspaceInputResolver()(context.Background(), hostagent.AuthenticatedPeer{}, hostagent.RequestEnvelope{}, request, workspace); err == nil {
		t.Fatal("resolver accepted linux/arm64 after linux/amd64 target was frozen")
	}
}
