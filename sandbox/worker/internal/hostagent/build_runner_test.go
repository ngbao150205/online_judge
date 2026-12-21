package hostagent

import (
	"context"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

type fakeHostAgentContainerdClient struct {
	lastSpec build.OCISpec
	result   build.ContainerdTaskResult
}

func (f *fakeHostAgentContainerdClient) EnsureImage(_ context.Context, _ string) error {
	return nil
}

func (f *fakeHostAgentContainerdClient) CreateContainer(_ context.Context, spec build.OCISpec, _, _ string) error {
	f.lastSpec = spec
	return nil
}

func (f *fakeHostAgentContainerdClient) RunTask(_ context.Context, _ string) (build.ContainerdTaskResult, error) {
	return f.result, nil
}

func (f *fakeHostAgentContainerdClient) KillTask(_ context.Context, _ string) error {
	return nil
}

func (f *fakeHostAgentContainerdClient) DeleteContainer(_ context.Context, _ string) error {
	return nil
}

func TestBuildRunnerWithInjectedClient(t *testing.T) {
	fake := &fakeHostAgentContainerdClient{
		result: build.ContainerdTaskResult{
			ExitCode: 0,
			Duration: 40 * time.Millisecond,
			Stdout:   "OK",
		},
	}

	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath:     "/run/containerd/containerd.sock",
		Namespace:      "kltn-build",
		ImageRef:       "ghcr.io/kltn/cpp20:latest",
		WorkspaceRoot:  "/var/lib/kltn-build/workspaces",
		MemoryLimitMiB: 512,
		PidsLimit:      64,
		Client:         fake,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	res := runner.RunBuild(context.Background(), build.Input{
		ExecutionID:    "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333",
		Generation:     1,
		Profile:        "cpp20",
		Plan: build.BuildPlan{
			Executable: "/bin/sh",
			Arguments:  []string{"-c", "echo OK"},
		},
	})
	if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" {
		t.Fatalf("unexpected errors: infra=%q cfg=%q", res.InfrastructureErrorCode, res.ConfigurationErrorCode)
	}
	if !res.ContainerEvidence.Created || !res.ContainerEvidence.Started || !res.ContainerEvidence.Removed {
		t.Fatalf("expected full lifecycle evidence, got %+v", res.ContainerEvidence)
	}
	if len(fake.lastSpec.Args) != 3 || fake.lastSpec.Args[0] != "/bin/sh" {
		t.Fatalf("unexpected OCI args: %+v", fake.lastSpec.Args)
	}
}
