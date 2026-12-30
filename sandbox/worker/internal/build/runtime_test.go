package build

import (
	"context"
	"testing"
)

func TestContainerdSandboxRuntimeValidationAndPrepare(t *testing.T) {
	if _, err := NewContainerdSandboxRuntime(ContainerdConfig{}); err == nil {
		t.Fatal("expected error for empty containerd config")
	}

	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
		SocketPath: "/run/containerd/containerd.sock",
		Namespace:  "kltn-build",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if rt.Kind() != RuntimeKindContainerd {
		t.Fatalf("got kind %q, want %q", rt.Kind(), RuntimeKindContainerd)
	}
	if rt.Config().Snapshotter != "overlayfs" {
		t.Fatalf("expected default snapshotter overlayfs, got %q", rt.Config().Snapshotter)
	}

	spec := RuntimePrepareSpec{
		Attempt: AttemptIdentity{
			ExecutionID:    "11111111-1111-4111-8111-111111111111",
			BuildJobID:     "22222222-2222-4222-8222-222222222222",
			BuildAttemptID: "33333333-3333-4333-8333-333333333333",
			Generation:     1,
		},
		TargetProfile:   "cpp20",
		ReadOnlyRootFS:  true,
		DisableNetwork:  true,
		MemoryLimitMiB:  512,
		PidsLimit:       64,
		CPUQuotaMicros:  100000,
		CPUPeriodMicros: 100000,
	}
	if err := rt.Prepare(context.Background(), spec); err != nil {
		t.Fatalf("expected prepare success, got %v", err)
	}

	badNet := spec
	badNet.DisableNetwork = false
	if err := rt.Prepare(context.Background(), badNet); err == nil {
		t.Fatal("expected error when DisableNetwork is false")
	}
}
