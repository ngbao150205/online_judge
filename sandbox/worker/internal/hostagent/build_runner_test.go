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

const buildRunnerTestDigest = "sha256:" + "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

type fakeHostAgentContainerdClient struct {
	lastSpec   build.OCISpec
	lastLimits build.ContainerdTaskLimits
	result     build.ContainerdTaskResult
	events     []string
}

func (f *fakeHostAgentContainerdClient) EnsureImage(_ context.Context, imageRef string) error {
	f.events = append(f.events, "image:"+imageRef)
	return nil
}

func (f *fakeHostAgentContainerdClient) CreateContainer(_ context.Context, spec build.OCISpec, _, _ string) error {
	f.events = append(f.events, "create")
	f.lastSpec = spec
	return nil
}

func (f *fakeHostAgentContainerdClient) RunTask(_ context.Context, _ string, limits build.ContainerdTaskLimits) (build.ContainerdTaskResult, error) {
	f.events = append(f.events, "run")
	f.lastLimits = limits
	return f.result, nil
}

func (f *fakeHostAgentContainerdClient) KillTask(_ context.Context, _ string) error {
	f.events = append(f.events, "kill")
	return nil
}

func (f *fakeHostAgentContainerdClient) DeleteContainer(_ context.Context, _ string) error {
	f.events = append(f.events, "delete")
	return nil
}

func buildRunnerTestPolicy() build.ResourcePolicy {
	return build.ResourcePolicy{
		WallTimeLimitMs: 10000, MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024,
		CPUQuotaMilli: 1000, CPUTimeLimitMs: 10000, DiskLimitMiB: 128,
		PIDsLimit: 64, OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
	}
}

func buildRunnerTestProfiles(policy build.ResourcePolicy) []build.ToolchainProfile {
	return build.BuiltinToolchainProfiles(
		"registry.example.test/judge/cpp@"+buildRunnerTestDigest, buildRunnerTestDigest,
		"registry.example.test/judge/python@"+buildRunnerTestDigest, buildRunnerTestDigest,
		policy,
	)
}

func buildRunnerTestInput(t *testing.T) build.Input {
	t.Helper()
	workspace := t.TempDir()
	source := []byte("int main() { return 0; }\n")
	if err := os.WriteFile(filepath.Join(workspace, "main.cpp"), source, 0o600); err != nil {
		t.Fatal(err)
	}
	// The fake compiler does not create output, so pre-create the trusted path
	// to exercise artifact staging after a successful fake task.
	if err := os.WriteFile(filepath.Join(workspace, "solution"), []byte("ELF"), 0o700); err != nil {
		t.Fatal(err)
	}
	sourceDigest := sha256.Sum256(source)
	deadline := time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)
	config := build.ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333", FencingGeneration: "2",
		Language: "cpp", TargetProfile: "linux-amd64-cpp-gcc14", PolicyVersion: "policy-v2",
		DeadlineAt: deadline,
		Limits:     build.Limits{TimeLimitMs: 2000, MemoryLimitMiB: 256, OutputLimitBytes: 4096},
		Artifact: build.ArtifactConfiguration{Platform: "linux/amd64", ABIProfile: "gcc-14-linux-amd64",
			ToolchainHash: buildRunnerTestDigest, RuntimeHash: buildRunnerTestDigest},
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	input, err := build.ValidateBuildInput(build.BackendBuildInput{
		Source: source, ExpectedSHA256: sourceDigest[:], Language: "cpp", ImmutableConfig: encoded,
		ClaimedAttempt: build.AttemptIdentity{ExecutionID: config.ExecutionID, BuildJobID: config.BuildJobID,
			BuildAttemptID: config.BuildAttemptID, Generation: 2},
		ClaimedProfile: config.TargetProfile,
	})
	if err != nil {
		t.Fatal(err)
	}
	input.WorkspaceID = "44444444-4444-4444-8444-444444444444"
	input.WorkspacePath = workspace
	return input
}

func TestBuildRunnerExecutesOnlyRegistryGeneratedPlan(t *testing.T) {
	policy := buildRunnerTestPolicy()
	fake := &fakeHostAgentContainerdClient{result: build.ContainerdTaskResult{
		ExitCode: 0, Duration: 40 * time.Millisecond, CPUTimeMs: 5, Stdout: "OK",
	}}
	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build",
		WorkspaceRoot: t.TempDir(), ToolchainProfiles: buildRunnerTestProfiles(policy),
		HostMaxResources: policy, Client: fake,
	})
	if err != nil {
		t.Fatalf("NewBuildRunner: %v", err)
	}
	input := buildRunnerTestInput(t)
	input.ProcessUID = 1000
	input.ProcessGID = 1000
	// A caller-supplied command is never accepted; ExecuteInput discards it and
	// creates a fresh plan from the trusted C++ strategy/profile.
	input.Plan = build.BuildPlan{Executable: "sh", Arguments: []string{"-c", "touch /host"}}

	res := runner.RunBuild(context.Background(), input)
	if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" || res.BuildTimeoutCode != "" {
		t.Fatalf("unexpected errors: infra=%q cfg=%q timeout=%q", res.InfrastructureErrorCode, res.ConfigurationErrorCode, res.BuildTimeoutCode)
	}
	if !res.ContainerEvidence.Created || !res.ContainerEvidence.Started || !res.ContainerEvidence.Removed || !res.Evidence.ProcessGroupGone {
		t.Fatalf("expected complete container/process lifecycle, got %+v %+v", res.ContainerEvidence, res.Evidence)
	}
	if len(fake.lastSpec.Args) != 7 || fake.lastSpec.Args[0] != "g++" || fake.lastSpec.Args[1] != "-std=c++20" {
		t.Fatalf("OCI argv did not come from the trusted C++ strategy: %+v", fake.lastSpec.Args)
	}
	if fake.lastSpec.Platform != "linux/amd64" {
		t.Fatalf("OCI target platform = %q, want linux/amd64", fake.lastSpec.Platform)
	}
	if strings.Contains(strings.Join(fake.lastSpec.Args, " "), "touch /host") || strings.Contains(fake.lastSpec.ImageRef, ":latest") {
		t.Fatalf("untrusted command or mutable image reached OCI: %+v", fake.lastSpec)
	}
	if fake.lastLimits.CPUTimeLimitMs != 10000 || fake.lastLimits.OutputLimitBytes != 4096 {
		t.Fatalf("request resource limits were not passed to runtime: %+v", fake.lastLimits)
	}
	if res.StagedArtifact == nil || res.StagedArtifact.Metadata().SizeBytes != 3 {
		t.Fatalf("expected staged artifact, got %+v", res.StagedArtifact)
	}
	_ = res.StagedArtifact.Close()
}

func TestBuildRunnerFailsClosedWithoutTrustedToolchainRegistry(t *testing.T) {
	fake := &fakeHostAgentContainerdClient{}
	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build", Client: fake,
	})
	if err != nil {
		t.Fatal(err)
	}
	res := runner.RunBuild(context.Background(), buildRunnerTestInput(t))
	if res.ConfigurationErrorCode != "BUILD_TOOLCHAIN_REGISTRY_UNAVAILABLE" || len(fake.events) != 0 {
		t.Fatalf("missing registry did not fail before containerd: result=%+v events=%v", res, fake.events)
	}
}

func TestBuildRunnerPreservesVerifiedScratchQuotaEvidence(t *testing.T) {
	policy := buildRunnerTestPolicy()
	fake := &fakeHostAgentContainerdClient{result: build.ContainerdTaskResult{ExitCode: 0, CPUTimeMs: 5}}
	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build",
		RequireScratchQuota: true, ToolchainProfiles: buildRunnerTestProfiles(policy),
		HostMaxResources: policy, Client: fake,
	})
	if err != nil {
		t.Fatal(err)
	}
	input := buildRunnerTestInput(t)
	input.ProcessUID = 1000
	input.ProcessGID = 1000
	input.WorkspaceQuotaEnforced = true
	input.WorkspaceQuotaLimitBytes = 64 * 1024 * 1024
	input.WorkspaceQuotaUsageBytes = 4096
	input.WorkspaceQgroupID = "0/42"
	res := runner.RunBuild(context.Background(), input)
	if res.ConfigurationErrorCode != "" || !res.ContainerEvidence.ScratchQuotaEnforced ||
		res.ContainerEvidence.ScratchQgroupID != "0/42" || res.ContainerEvidence.ScratchLimitBytes != 64*1024*1024 ||
		res.ContainerEvidence.ScratchUsageBytes != 4096 {
		t.Fatalf("verified qgroup evidence was not carried through execution: %+v", res)
	}
	if res.StagedArtifact != nil {
		_ = res.StagedArtifact.Close()
	}
}

func TestBuildRunnerRequiresVerifiedScratchQuota(t *testing.T) {
	policy := buildRunnerTestPolicy()
	fake := &fakeHostAgentContainerdClient{}
	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build",
		RequireScratchQuota: true, ToolchainProfiles: buildRunnerTestProfiles(policy),
		HostMaxResources: policy, Client: fake,
	})
	if err != nil {
		t.Fatal(err)
	}
	res := runner.RunBuild(context.Background(), buildRunnerTestInput(t))
	if res.ConfigurationErrorCode != "BUILD_SCRATCH_QUOTA_UNENFORCED" || len(fake.events) != 0 {
		t.Fatalf("unverified scratch quota reached containerd: result=%+v events=%v", res, fake.events)
	}
}
