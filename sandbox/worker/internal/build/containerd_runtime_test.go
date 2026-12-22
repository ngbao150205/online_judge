package build

import (
	"context"
	"testing"
	"time"
)

type fakeContainerdClient struct {
	events   []string
	lastSpec OCISpec
	result   ContainerdTaskResult
	runErr   error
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

func (f *fakeContainerdClient) RunTask(_ context.Context, id string) (ContainerdTaskResult, error) {
	f.events = append(f.events, "run:"+id)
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

func TestBuildOCISpecAndRunBuildWithClient(t *testing.T) {
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
		SocketPath: "/run/containerd/containerd.sock",
		Namespace:  "kltn-build",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	identity := AttemptIdentity{
		ExecutionID:    "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333",
		Generation:     2,
	}
	prep := RuntimePrepareSpec{
		Attempt:        identity,
		TargetProfile:  "cpp20",
		ReadOnlyRootFS: true,
		DisableNetwork: true,
		MemoryLimitMiB: 256,
		PidsLimit:      32,
	}
	input := Input{
		ExecutionID:    identity.ExecutionID,
		BuildJobID:     identity.BuildJobID,
		BuildAttemptID: identity.BuildAttemptID,
		Generation:     identity.Generation,
	}
	fake := &fakeContainerdClient{
		result: ContainerdTaskResult{ExitCode: 0, Duration: 150 * time.Millisecond, CPUTimeMs: 90, Stdout: "ok"},
	}

	res := rt.RunBuildWithClient(context.Background(), fake, prep, input, "ghcr.io/kltn/cpp20:latest", "/var/lib/kltn-build/ws-1")
	if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" {
		t.Fatalf("unexpected error codes: infra=%q cfg=%q", res.InfrastructureErrorCode, res.ConfigurationErrorCode)
	}
	if !res.ContainerEvidence.Created || !res.ContainerEvidence.Started || !res.ContainerEvidence.Removed {
		t.Fatalf("expected full lifecycle evidence, got %+v", res.ContainerEvidence)
	}
	if !fake.lastSpec.ReadOnlyRootFS || !fake.lastSpec.DisableNetwork || !fake.lastSpec.NoNewPrivileges {
		t.Fatalf("expected hardened OCI spec, got %+v", fake.lastSpec)
	}
	if fake.lastSpec.Resources.MemoryLimitBytes != 256*1024*1024 || fake.lastSpec.Resources.MemorySwapBytes != 256*1024*1024 {
		t.Fatalf("expected swap disabled and 256MiB memory limit, got %+v", fake.lastSpec.Resources)
	}
	if len(fake.events) != 4 {
		t.Fatalf("expected 4 lifecycle events, got %d (%v)", len(fake.events), fake.events)
	}
}

func TestContainerdSandboxRuntimeRunBuild(t *testing.T) {
	input := Input{
		ExecutionID:    "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333",
		Generation:     1,
		Profile:        "cpp20",
	}

	t.Run("nil client returns not implemented", func(t *testing.T) {
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
			SocketPath: "/run/containerd/containerd.sock",
			Namespace:  "kltn-build",
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		res := rt.RunBuild(context.Background(), input)
		if res.InfrastructureErrorCode != "CONTAINERD_RUNTIME_NOT_IMPLEMENTED" {
			t.Fatalf("expected CONTAINERD_RUNTIME_NOT_IMPLEMENTED, got %q", res.InfrastructureErrorCode)
		}
	})

	t.Run("injected client delegates through BuildSandbox", func(t *testing.T) {
		fake := &fakeContainerdClient{
			result: ContainerdTaskResult{ExitCode: 0, Duration: 50 * time.Millisecond, CPUTimeMs: 25},
		}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
			SocketPath:     "/run/containerd/containerd.sock",
			Namespace:      "kltn-build",
			Client:         fake,
			ImageRef:       "ghcr.io/kltn/cpp20:latest",
			WorkspaceRoot:  "/var/lib/kltn-build/workspaces",
			MemoryLimitMiB: 512,
			PidsLimit:      64,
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
		if len(fake.lastSpec.Mounts) == 0 || fake.lastSpec.Mounts[0].Source != "/var/lib/kltn-build/workspaces/"+input.BuildAttemptID {
			t.Fatalf("unexpected workspace mount: %+v", fake.lastSpec.Mounts)
		}
	})
}

func TestBuildOCISpecUsesInputPlan(t *testing.T) {
	prep := RuntimePrepareSpec{
		Attempt: AttemptIdentity{
			ExecutionID:    "11111111-1111-4111-8111-111111111111",
			BuildJobID:     "22222222-2222-4222-8222-222222222222",
			BuildAttemptID: "33333333-3333-4333-8333-333333333333",
			Generation:     1,
		},
		TargetProfile:  "cpp20",
		ReadOnlyRootFS: true,
		DisableNetwork: true,
		MemoryLimitMiB: 256,
		PidsLimit:      32,
	}
	input := Input{
		ExecutionID:    prep.Attempt.ExecutionID,
		BuildJobID:     prep.Attempt.BuildJobID,
		BuildAttemptID: prep.Attempt.BuildAttemptID,
		Generation:     prep.Attempt.Generation,
		Plan: BuildPlan{
			Executable:       "/usr/bin/g++",
			Arguments:        []string{"-std=c++20", "-O2", "main.cpp", "-o", "main"},
			Environment:      []string{"LC_ALL=C", "PATH=/usr/bin:/bin"},
			WorkingDirectory: "/workspace/src",
		},
	}

	spec, err := BuildOCISpec(prep, input, "ghcr.io/kltn/cpp20:latest", "/var/lib/kltn-build/ws-plan")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(spec.Args) != 6 || spec.Args[0] != "/usr/bin/g++" || spec.Args[5] != "main" {
		t.Fatalf("unexpected args from BuildPlan: %+v", spec.Args)
	}
	if len(spec.Env) != 2 || spec.Env[0] != "LC_ALL=C" {
		t.Fatalf("unexpected env from BuildPlan: %+v", spec.Env)
	}
	if spec.WorkingDir != "/workspace/src" {
		t.Fatalf("unexpected workdir from BuildPlan: %q", spec.WorkingDir)
	}
}
