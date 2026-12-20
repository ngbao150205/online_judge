package build

import (
	"context"
	"testing"
	"time"
)

type fakeContainerdClient struct {
	events  []string
	lastSpec OCISpec
	result  ContainerdTaskResult
	runErr  error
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
