package build

import (
	"context"
	"errors"
	"testing"
	"time"
)

type d2b3FakeMinimalClient struct {
	runResult     ContainerdTaskResult
	runErr        error
	killedID      string
	deletedID     string
	deleteErr     error
	ensureImageOk bool
}

func (c *d2b3FakeMinimalClient) EnsureImage(context.Context, string) error {
	c.ensureImageOk = true
	return nil
}
func (c *d2b3FakeMinimalClient) CreateContainer(context.Context, OCISpec, string, string) error {
	return nil
}
func (c *d2b3FakeMinimalClient) RunTask(context.Context, string, ContainerdTaskLimits) (ContainerdTaskResult, error) {
	return c.runResult, c.runErr
}
func (c *d2b3FakeMinimalClient) KillTask(_ context.Context, containerID string) error {
	c.killedID = containerID
	return nil
}
func (c *d2b3FakeMinimalClient) DeleteContainer(_ context.Context, containerID string) error {
	c.deletedID = containerID
	return c.deleteErr
}

type d2b3FakeAbsentClient struct {
	d2b3FakeMinimalClient
	absentID  string
	absentErr error
}

func (c *d2b3FakeAbsentClient) EnsureContainerAbsent(_ context.Context, containerID string) error {
	c.absentID = containerID
	return c.absentErr
}

func TestContainerdSandboxRuntimeCleanup(t *testing.T) {
	attempt := AttemptIdentity{
		ExecutionID:    "exec-1",
		BuildJobID:     "job-1",
		BuildAttemptID: "att-1",
		Generation:     3,
	}
	wantID := "build-att-1-g3"

	t.Run("rejects_missing_client_or_invalid_attempt", func(t *testing.T) {
		var nilRT *ContainerdSandboxRuntime
		if err := nilRT.Cleanup(context.Background(), attempt); err == nil {
			t.Fatal("expected error for nil runtime")
		}
		noClient, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd.sock", Namespace: "ns"})
		if err != nil {
			t.Fatal(err)
		}
		if err := noClient.Cleanup(context.Background(), attempt); err == nil {
			t.Fatal("expected error for nil client")
		}
		client := &d2b3FakeAbsentClient{}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd.sock", Namespace: "ns", Client: client})
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range []AttemptIdentity{
			{BuildAttemptID: "", Generation: 1},
			{BuildAttemptID: " att-1", Generation: 1},
			{BuildAttemptID: "att-1", Generation: 0},
		} {
			if err := rt.Cleanup(context.Background(), bad); err == nil {
				t.Fatalf("expected error for invalid attempt %+v", bad)
			}
		}
	})

	t.Run("uses_EnsureContainerAbsent_when_supported", func(t *testing.T) {
		client := &d2b3FakeAbsentClient{}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd.sock", Namespace: "ns", Client: client})
		if err != nil {
			t.Fatal(err)
		}
		if err := rt.Cleanup(context.Background(), attempt); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if client.absentID != wantID || client.killedID != "" || client.deletedID != "" {
			t.Fatalf("got absent=%q kill=%q del=%q, want absent=%q only", client.absentID, client.killedID, client.deletedID, wantID)
		}
	})

	t.Run("falls_back_to_kill_and_delete", func(t *testing.T) {
		client := &d2b3FakeMinimalClient{}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd.sock", Namespace: "ns", Client: client})
		if err != nil {
			t.Fatal(err)
		}
		if err := rt.Cleanup(context.Background(), attempt); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if client.killedID != wantID || client.deletedID != wantID {
			t.Fatalf("got kill=%q del=%q, want %q", client.killedID, client.deletedID, wantID)
		}
		client.deleteErr = errors.New("delete boom")
		if err := rt.Cleanup(context.Background(), attempt); err == nil {
			t.Fatal("expected error when DeleteContainer fails")
		}
	})
}

func TestRunBuildWithClientStartedFlagAndPreLaunchTimeout(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	input.ProcessUID = 1000
	input.ProcessGID = 1000
	ws := t.TempDir()
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd.sock", Namespace: "ns"})
	if err != nil {
		t.Fatal(err)
	}

	t.Run("pre_launch_deadline_uses_BUILD_WALL_TIMEOUT", func(t *testing.T) {
		ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()
		client := &d2b3FakeMinimalClient{}
		res := rt.RunBuildWithClient(ctx, client, prep, input, containerdTestImage, ws)
		if res.BuildTimeoutCode != "BUILD_WALL_TIMEOUT" {
			t.Fatalf("got BuildTimeoutCode=%q, want BUILD_WALL_TIMEOUT", res.BuildTimeoutCode)
		}
		if res.Evidence.ProcessStarted || res.ContainerEvidence.Started {
			t.Fatalf("pre-launch timeout must not mark started: ev=%+v cev=%+v", res.Evidence, res.ContainerEvidence)
		}
	})

	t.Run("task_error_before_start_does_not_mark_started", func(t *testing.T) {
		client := &d2b3FakeMinimalClient{runResult: ContainerdTaskResult{Started: false}, runErr: errors.New("create task failed")}
		res := rt.RunBuildWithClient(context.Background(), client, prep, input, containerdTestImage, ws)
		if res.InfrastructureErrorCode != "CONTAINERD_TASK_FAILED" {
			t.Fatalf("got infra=%q, want CONTAINERD_TASK_FAILED", res.InfrastructureErrorCode)
		}
		if res.Evidence.ProcessStarted || res.ContainerEvidence.Started {
			t.Fatalf("expected started=false before task.Start, got ev=%+v cev=%+v", res.Evidence, res.ContainerEvidence)
		}
	})

	t.Run("task_error_after_start_marks_started", func(t *testing.T) {
		client := &d2b3FakeMinimalClient{runResult: ContainerdTaskResult{Started: true}, runErr: errors.New("sigkill wait timeout")}
		res := rt.RunBuildWithClient(context.Background(), client, prep, input, containerdTestImage, ws)
		if !res.Evidence.ProcessStarted || !res.ContainerEvidence.Started {
			t.Fatalf("expected started=true after task.Start, got ev=%+v cev=%+v", res.Evidence, res.ContainerEvidence)
		}
	})
}

func TestBuildOCISpecRejectsRootUser(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp"}, nil)
	ws := t.TempDir()

	for _, tc := range []struct {
		uid, gid uint32
		wantErr  bool
	}{
		{0, 0, true},
		{1001, 0, true},
		{0, 1002, true},
		{1001, 1002, false},
	} {
		input.ProcessUID = tc.uid
		input.ProcessGID = tc.gid
		spec, err := BuildOCISpec(prep, input, containerdTestImage, ws)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("uid=%d gid=%d: expected error, got user=%+v", tc.uid, tc.gid, spec.User)
			}
			continue
		}
		if err != nil || spec.User == nil || spec.User.UID != tc.uid || spec.User.GID != tc.gid {
			t.Fatalf("uid=%d gid=%d: got user=%+v err=%v", tc.uid, tc.gid, spec.User, err)
		}
	}
}
