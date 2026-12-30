//go:build linux

package hostagent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

func TestBuildRunnerContainerdEndToEndD2B2(t *testing.T) {
	if strings.TrimSpace(os.Getenv("JUDGE_CONTAINERD_INTEGRATION")) != "true" {
		t.Skip("set JUDGE_CONTAINERD_INTEGRATION=true to run the real Host Agent -> BuildExecutor -> containerd acceptance")
	}
	imageReference := strings.TrimSpace(os.Getenv("JUDGE_CONTAINERD_IMAGE_REF"))
	if imageReference == "" {
		t.Fatal("JUDGE_CONTAINERD_IMAGE_REF must name a locally available linux/amd64 manifest pinned by @sha256 digest")
	}
	imageDigest, err := build.PinnedImageDigest(imageReference)
	if err != nil {
		t.Fatalf("invalid JUDGE_CONTAINERD_IMAGE_REF: %v", err)
	}

	workspace := t.TempDir()
	source := []byte("#include <iostream>\nint main() { std::cout << \"D2B2_OK\\n\"; return 0; }\n")
	if err := os.WriteFile(filepath.Join(workspace, "main.cpp"), source, 0o600); err != nil {
		t.Fatal(err)
	}
	sourceDigest := sha256.Sum256(source)
	policy := build.ResourcePolicy{
		WallTimeLimitMs: 30000, MemoryLimitMiB: 512, MemorySwapLimitMiB: 512,
		CPUQuotaMilli: 1000, CPUTimeLimitMs: 30000, DiskLimitMiB: 1024,
		PIDsLimit: 128, OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
	}
	profiles := build.BuiltinToolchainProfiles(imageReference, imageDigest, imageReference, imageDigest, policy)[:1]
	deadline := time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano)
	immutable := build.ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333", FencingGeneration: "2",
		Language: "cpp", TargetProfile: "linux-amd64-cpp-gcc14", PolicyVersion: "policy-v2",
		DeadlineAt: deadline,
		Limits:     build.Limits{TimeLimitMs: 15000, MemoryLimitMiB: 256, OutputLimitBytes: 1 << 20},
		Artifact: build.ArtifactConfiguration{Platform: "linux/amd64", ABIProfile: "gcc-14-linux-amd64",
			ToolchainHash: imageDigest, RuntimeHash: imageDigest},
	}
	encoded, err := json.Marshal(immutable)
	if err != nil {
		t.Fatal(err)
	}
	input, err := build.ValidateBuildInput(build.BackendBuildInput{
		Source: source, ExpectedSHA256: sourceDigest[:], Language: "cpp", ImmutableConfig: encoded,
		ClaimedAttempt: build.AttemptIdentity{ExecutionID: immutable.ExecutionID, BuildJobID: immutable.BuildJobID,
			BuildAttemptID: immutable.BuildAttemptID, Generation: 2},
		ClaimedProfile: immutable.TargetProfile,
	})
	if err != nil {
		t.Fatal(err)
	}
	input.WorkspaceID = "44444444-4444-4444-8444-444444444444"
	input.WorkspacePath = workspace
	input.ProcessUID = 1000
	input.ProcessGID = 1000
	if os.Geteuid() == 0 {
		if err := os.Chown(workspace, 1000, 1000); err != nil {
			t.Fatalf("chown workspace: %v", err)
		}
		entries, err := os.ReadDir(workspace)
		if err != nil {
			t.Fatalf("readdir workspace: %v", err)
		}
		for _, entry := range entries {
			if err := os.Chown(filepath.Join(workspace, entry.Name()), 1000, 1000); err != nil {
				t.Fatalf("chown workspace entry %s: %v", entry.Name(), err)
			}
		}
	}
	// A forged command in the caller's Input must be discarded by ExecuteInput.
	input.Plan = build.BuildPlan{Executable: "sh", Arguments: []string{"-c", "exit 0"}}

	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build",
		WorkspaceRoot: workspace, RequireScratchQuota: false,
		ToolchainProfiles: profiles, HostMaxResources: policy,
	})
	if err != nil {
		t.Fatalf("NewBuildRunner: %v", err)
	}
	result := runner.RunBuild(context.Background(), input)
	if result.ConfigurationErrorCode != "" || result.InfrastructureErrorCode != "" || result.BuildTimeoutCode != "" || result.CompilerRejected {
		t.Fatalf("D2-B2 end-to-end build failed: config=%q infra=%q timeout=%q rejected=%v output=%q",
			result.ConfigurationErrorCode, result.InfrastructureErrorCode, result.BuildTimeoutCode,
			result.CompilerRejected, string(result.Output.Stdout))
	}
	if !result.Evidence.ProcessExited || !result.Evidence.TerminationObserved || !result.Evidence.ProcessGroupGone ||
		!result.ContainerEvidence.Created || !result.ContainerEvidence.Started || !result.ContainerEvidence.Removed {
		t.Fatalf("container/process termination evidence incomplete: %+v %+v", result.Evidence, result.ContainerEvidence)
	}
	if result.StagedArtifact == nil {
		t.Fatal("successful C++ build did not return a staged artifact")
	}
	defer result.StagedArtifact.Close()
	if result.StagedArtifact.Metadata().SizeBytes == 0 || result.StagedArtifact.Metadata().Platform != "linux/amd64" {
		t.Fatalf("unexpected staged artifact metadata: %+v", result.StagedArtifact.Metadata())
	}
}
