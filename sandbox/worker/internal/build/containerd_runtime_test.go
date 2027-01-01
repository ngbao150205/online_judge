package build

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const containerdTestDigest = "sha256:" + "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const containerdTestImage = "registry.example.test/judge/cpp@" + containerdTestDigest

type fakeContainerdClient struct {
	events     []string
	lastSpec   OCISpec
	lastLimits ContainerdTaskLimits
	result     ContainerdTaskResult
	runErr     error
}

func (f *fakeContainerdClient) EnsureImage(_ context.Context, imageRef string) error {
	f.events = append(f.events, "image:"+imageRef)
	return nil
}

func (f *fakeContainerdClient) CreateContainer(_ context.Context, spec OCISpec, _, _ string) error {
	f.events = append(f.events, "create:"+spec.ContainerID)
	f.lastSpec = spec
	return nil
}

func (f *fakeContainerdClient) RunTask(_ context.Context, id string, limits ContainerdTaskLimits) (ContainerdTaskResult, error) {
	f.events = append(f.events, "run:"+id)
	f.lastLimits = limits
	return f.result, f.runErr
}

func (f *fakeContainerdClient) KillTask(_ context.Context, id string) error {
	f.events = append(f.events, "kill:"+id)
	return nil
}

func (f *fakeContainerdClient) DeleteContainer(_ context.Context, id string) error {
	f.events = append(f.events, "delete:"+id)
	return nil
}

func containerdTestResources(memoryMiB, pids, cpuMilli uint64) ResourcePolicy {
	return ResourcePolicy{
		WallTimeLimitMs: 10000, MemoryLimitMiB: memoryMiB, MemorySwapLimitMiB: memoryMiB,
		CPUQuotaMilli: cpuMilli, CPUTimeLimitMs: 10000, DiskLimitMiB: 128,
		PIDsLimit: pids, OutputLimitBytes: 4096, ArtifactLimitBytes: 16 << 20,
	}
}

func containerdTestInput(resources ResourcePolicy, executable string, args, artifactPaths []string) (Input, RuntimePrepareSpec) {
	input := Input{
		ExecutionID:    "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333",
		Generation:     2, Profile: "linux-amd64-cpp-gcc14", Language: "cpp",
		ProcessUID: 1000, ProcessGID: 1000,
	}
	input.Plan = BuildPlan{
		Key:            ToolchainKey{Language: "cpp", Profile: input.Profile, Platform: "linux/amd64", ToolchainVersion: "14"},
		ImageReference: containerdTestImage, ImageDigest: containerdTestDigest, RuntimeDigest: containerdTestDigest,
		ToolchainIdentity: "GCC 14", ProfileRevision: "v1", SandboxPolicyRevision: "policy-v2",
		ABIProfile: "gcc-14-linux-amd64", Architecture: "amd64", Executable: executable,
		Arguments:        append([]string(nil), args...),
		Environment:      []string{"PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8"},
		WorkingDirectory: "/workspace", SourceFilename: "main.cpp",
		Artifact:                 ArtifactOutputSpec{Kind: "EXECUTABLE", Paths: append([]string(nil), artifactPaths...)},
		SourceRejectionExitCodes: []int{1}, Resources: resources,
	}
	prep := RuntimePrepareSpec{
		Attempt: AttemptIdentity{ExecutionID: input.ExecutionID, BuildJobID: input.BuildJobID,
			BuildAttemptID: input.BuildAttemptID, Generation: input.Generation},
		TargetProfile: input.Profile, ReadOnlyRootFS: true, DisableNetwork: true,
		MemoryLimitMiB: resources.MemoryLimitMiB, PidsLimit: int64(resources.PIDsLimit),
		CPUQuotaMicros: int64(resources.CPUQuotaMilli * 100), CPUPeriodMicros: 100000,
	}
	return input, prep
}

func TestBuildOCISpecAndRunBuildWithClient(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"-std=c++20", "main.cpp", "-o", "solution"}, nil)
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatalf("NewContainerdSandboxRuntime: %v", err)
	}
	fake := &fakeContainerdClient{result: ContainerdTaskResult{
		ExitCode: 0, Duration: 150 * time.Millisecond, CPUTimeMs: 90, Stdout: "ok",
	}}

	res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
	if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" {
		t.Fatalf("unexpected error codes: infra=%q cfg=%q", res.InfrastructureErrorCode, res.ConfigurationErrorCode)
	}
	if !res.ContainerEvidence.Created || !res.ContainerEvidence.Started || !res.ContainerEvidence.Removed || !res.Evidence.ProcessGroupGone {
		t.Fatalf("expected full lifecycle and process-group evidence, got %+v %+v", res.ContainerEvidence, res.Evidence)
	}
	if !fake.lastSpec.ReadOnlyRootFS || !fake.lastSpec.DisableNetwork || !fake.lastSpec.NoNewPrivileges {
		t.Fatalf("expected hardened OCI spec, got %+v", fake.lastSpec)
	}
	if fake.lastSpec.Resources.MemoryLimitBytes != 256*1024*1024 || fake.lastSpec.Resources.MemorySwapBytes != 256*1024*1024 {
		t.Fatalf("expected swap disabled and 256MiB memory limit, got %+v", fake.lastSpec.Resources)
	}
	if fake.lastLimits.CPUTimeLimitMs != resources.CPUTimeLimitMs || fake.lastLimits.OutputLimitBytes != resources.OutputLimitBytes {
		t.Fatalf("trusted task limits not passed to containerd: %+v", fake.lastLimits)
	}
	if len(fake.lastSpec.Args) == 0 || fake.lastSpec.Args[0] != "g++" {
		t.Fatalf("OCI process did not use trusted compiler argv: %+v", fake.lastSpec.Args)
	}
	if fake.lastSpec.Platform != "linux/amd64" {
		t.Fatalf("OCI platform = %q, want linux/amd64", fake.lastSpec.Platform)
	}
	if len(fake.events) != 4 {
		t.Fatalf("expected 4 lifecycle events, got %d (%v)", len(fake.events), fake.events)
	}
}

func TestContainerdSandboxRuntimeRunBuild(t *testing.T) {
	resources := containerdTestResources(512, 64, 1000)
	input, _ := containerdTestInput(resources, "g++", []string{"-std=c++20", "main.cpp", "-o", "solution"}, nil)

	t.Run("nil client is unavailable", func(t *testing.T) {
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		res := rt.RunBuild(context.Background(), input)
		if res.InfrastructureErrorCode != "CONTAINERD_CLIENT_UNAVAILABLE" {
			t.Fatalf("expected CONTAINERD_CLIENT_UNAVAILABLE, got %q", res.InfrastructureErrorCode)
		}
	})

	t.Run("injected client receives BuildPlan and plan resource limits", func(t *testing.T) {
		fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: 0, Duration: 50 * time.Millisecond, CPUTimeMs: 25}}
		workspaceRoot := t.TempDir()
		if err := os.Mkdir(filepath.Join(workspaceRoot, input.BuildAttemptID), 0o700); err != nil {
			t.Fatal(err)
		}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
			SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build",
			Client: fake, WorkspaceRoot: workspaceRoot,
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		var sandbox BuildSandbox = rt
		res := sandbox.RunBuild(context.Background(), input)
		if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" {
			t.Fatalf("unexpected errors: infra=%q cfg=%q", res.InfrastructureErrorCode, res.ConfigurationErrorCode)
		}
		if !res.ContainerEvidence.Created || !res.ContainerEvidence.Started || !res.ContainerEvidence.Removed {
			t.Fatalf("expected full lifecycle evidence, got %+v", res.ContainerEvidence)
		}
		if fake.lastSpec.Resources.MemoryLimitBytes != 512*1024*1024 || fake.lastSpec.Resources.PidsLimit != 64 {
			t.Fatalf("unexpected resource limits: %+v", fake.lastSpec.Resources)
		}
		if len(fake.lastSpec.Mounts) == 0 || fake.lastSpec.Mounts[0].Source != workspaceRoot+"/"+input.BuildAttemptID {
			t.Fatalf("unexpected workspace mount: %+v", fake.lastSpec.Mounts)
		}
	})
}

func TestBuildOCISpecUsesInputPlanWithoutShellFallback(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"-std=c++20", "-O2", "main.cpp", "-o", "solution"}, nil)
	workspace := t.TempDir()
	spec, err := BuildOCISpec(prep, input, containerdTestImage, workspace)
	if err != nil {
		t.Fatalf("BuildOCISpec: %v", err)
	}
	if len(spec.Args) != 6 || spec.Args[0] != "g++" || spec.Args[5] != "solution" {
		t.Fatalf("unexpected argv from BuildPlan: %+v", spec.Args)
	}
	if len(spec.Env) != 2 || spec.Env[0] != "PATH=/usr/local/bin:/usr/bin:/bin" {
		t.Fatalf("unexpected env from BuildPlan: %+v", spec.Env)
	}
	if spec.WorkingDir != "/workspace" {
		t.Fatalf("unexpected workdir: %q", spec.WorkingDir)
	}
	if spec.Platform != "linux/amd64" {
		t.Fatalf("unexpected OCI platform: %q", spec.Platform)
	}

	input.Plan = BuildPlan{}
	if _, err := BuildOCISpec(prep, input, containerdTestImage, workspace); err == nil {
		t.Fatal("missing BuildPlan must not fall back to /bin/sh -c true")
	}
}

func TestBuildOCISpecRejectsSymlinkWorkspaceRoot(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "workspace-link")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if _, err := BuildOCISpec(prep, input, containerdTestImage, link); err == nil {
		t.Fatal("symlink workspace root must be rejected before container creation")
	}
}

func TestContainerdTaskResultOutputAndCPUTimeoutClassifications(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("output cap", func(t *testing.T) {
		fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: 137, OutputLimitExceeded: true}}
		res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
		if res.InfrastructureErrorCode != "BUILD_OUTPUT_LIMIT_EXCEEDED" {
			t.Fatalf("got %q", res.InfrastructureErrorCode)
		}
	})

	t.Run("CPU time cap", func(t *testing.T) {
		fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: 137, CPUTimeExceeded: true}}
		res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
		if res.BuildTimeoutCode != "BUILD_CPU_TIME_LIMIT_EXCEEDED" || res.Evidence.Reason != TerminationBuildTimeout {
			t.Fatalf("unexpected CPU timeout result: %+v", res)
		}
	})
}

func TestContainerdRunBuildWithClientRequiresQuotaEvidence(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	fake := &fakeContainerdClient{}
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
		SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build",
		Client: fake, RequireScratchQuota: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
	if res.ConfigurationErrorCode != "BUILD_SCRATCH_QUOTA_UNENFORCED" || len(fake.events) != 0 {
		t.Fatalf("unverified scratch quota reached containerd: result=%+v events=%v", res, fake.events)
	}
	input.WorkspaceQuotaEnforced = true
	input.WorkspaceQuotaLimitBytes = 64 * 1024 * 1024
	input.WorkspaceQuotaUsageBytes = 4096
	input.WorkspaceQgroupID = "0/42"
	res = rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
	if res.ConfigurationErrorCode != "" || !res.ContainerEvidence.ScratchQuotaEnforced ||
		res.ContainerEvidence.ScratchQgroupID != "0/42" || res.ContainerEvidence.ScratchLimitBytes != 64*1024*1024 ||
		res.ContainerEvidence.ScratchUsageBytes != 4096 {
		t.Fatalf("verified scratch quota evidence was not preserved: %+v", res)
	}
}

func TestPinnedImageDigestRejectsMutableTags(t *testing.T) {
	if _, err := PinnedImageDigest("registry.example.test/judge/cpp:latest"); err == nil {
		t.Fatal("mutable image tag was accepted")
	}
	digest, err := PinnedImageDigest(containerdTestImage)
	if err != nil || digest != containerdTestDigest {
		t.Fatalf("PinnedImageDigest = %q, %v", digest, err)
	}
}

func TestContainerdTestDigestIsValid(t *testing.T) {
	if !strings.HasPrefix(containerdTestDigest, "sha256:") {
		t.Fatal("test fixture digest malformed")
	}
}

func TestContainerdCompilerDiagnosticsAreNotQuotaEvidence(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	input.WorkspaceQuotaEnforced = true
	input.WorkspaceQuotaLimitBytes = 32 << 20
	input.WorkspaceQuotaUsageBytes = (32 << 20) - 16384
	input.WorkspaceQgroupID = "0/299"
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name         string
		exit         uint32
		diagnostic   string
		wantRejected bool
		wantCode     string
	}{
		{"syntax error", 1, "expected expression", true, ""},
		{"spoofed quota diagnostic", 1, "error -122: Disk quota exceeded", true, ""},
		{"compiler infrastructure exit", 2, "No space left on device", false, "CONTAINERD_PROCESS_EXIT_NONZERO"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: tc.exit, Stderr: tc.diagnostic}}
			res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
			if res.CompilerRejected != tc.wantRejected || res.InfrastructureErrorCode != tc.wantCode ||
				res.StagedArtifact != nil || !res.ContainerEvidence.Removed {
				t.Fatalf("unexpected compiler result: %+v", res)
			}
		})
	}
}
func TestContainerdScratchQuotaClassificationPrecedenceAndFailClosed(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	input.WorkspaceQuotaEnforced = true
	input.WorkspaceQuotaLimitBytes = 32 << 20
	input.WorkspaceQuotaUsageBytes = (32 << 20) - 16384
	input.WorkspaceQgroupID = "0/299"
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name         string
		task         ContainerdTaskResult
		wantRejected bool
		wantInfra    string
		wantTimeout  string
	}{
		{
			name: "data_edquot_exit1",
			task: ContainerdTaskResult{
				ExitCode: 1, Stderr: "No space left on device",
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1},
			},
			wantInfra: scratchQuotaExceededCode,
		},
		{
			name: "meta_edquot_exit2",
			task: ContainerdTaskResult{
				ExitCode: 2,
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 2, BtrfsMetaEDQUOT: 5},
			},
			wantInfra: scratchQuotaExceededCode,
		},
		{
			name: "oom_beats_scratch_quota",
			task: ContainerdTaskResult{
				ExitCode: 137, OOMKilled: true,
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1},
			},
			wantInfra: "BUILD_OOM_KILLED",
		},
		{
			name: "output_limit_beats_scratch_quota",
			task: ContainerdTaskResult{
				ExitCode: 137, OutputLimitExceeded: true,
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1},
			},
			wantInfra: "BUILD_OUTPUT_LIMIT_EXCEEDED",
		},
		{
			name: "cpu_limit_beats_scratch_quota",
			task: ContainerdTaskResult{
				ExitCode: 137, CPUTimeExceeded: true,
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, BtrfsDataEDQUOT: 1},
			},
			wantTimeout: "BUILD_CPU_TIME_LIMIT_EXCEEDED",
		},
		{
			name: "enospc_forces_fail_closed",
			task: ContainerdTaskResult{
				ExitCode: 1, Stderr: "error -122: Disk quota exceeded",
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: true, SysEDQUOT: 1, SysENOSPC: 1, BtrfsDataEDQUOT: 1},
			},
			wantRejected: true,
		},
		{
			name: "unhealthy_observer_forces_fail_closed",
			task: ContainerdTaskResult{
				ExitCode: 2,
				ScratchQuota: ScratchQuotaEvidence{Active: true, ObservationOK: false, SysEDQUOT: 1, BtrfsDataEDQUOT: 1, ObserverError: "verifier error"},
			},
			wantInfra: "CONTAINERD_PROCESS_EXIT_NONZERO",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := &fakeContainerdClient{result: tc.task}
			res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, t.TempDir())
			if res.CompilerRejected != tc.wantRejected || res.InfrastructureErrorCode != tc.wantInfra ||
				res.BuildTimeoutCode != tc.wantTimeout || res.StagedArtifact != nil || !res.ContainerEvidence.Removed {
				t.Fatalf("unexpected result: rejected=%t infra=%q timeout=%q staged=%t removed=%t",
					res.CompilerRejected, res.InfrastructureErrorCode, res.BuildTimeoutCode, res.StagedArtifact != nil, res.ContainerEvidence.Removed)
			}
		})
	}
}