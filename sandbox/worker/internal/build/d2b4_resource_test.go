package build

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestBuildOCISpecRejectsSwapMismatch(t *testing.T) {
	ws := t.TempDir()
	for _, tc := range []struct {
		name string
		swap uint64
	}{
		{name: "swap_above_memory", swap: 257},
		{name: "swap_zero", swap: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := containerdTestResources(256, 32, 1000)
			res.MemorySwapLimitMiB = tc.swap
			input, prep := containerdTestInput(res, "g++", []string{"main.cpp", "-o", "solution"}, []string{"solution"})
			if _, err := BuildOCISpec(prep, input, containerdTestImage, ws); err == nil {
				t.Fatalf("expected BuildOCISpec to reject MemorySwapLimitMiB=%d with MemoryLimitMiB=%d", tc.swap, res.MemoryLimitMiB)
			}
		})
	}
}

type d2b4EnsureErrorClient struct {
	fakeContainerdClient
	ensureErr error
	onEnsure  func()
	onRun     func()
}

func (f *d2b4EnsureErrorClient) EnsureImage(_ context.Context, imageRef string) error {
	f.events = append(f.events, "image:"+imageRef)
	if f.onEnsure != nil {
		f.onEnsure()
	}
	return f.ensureErr
}

func (f *d2b4EnsureErrorClient) RunTask(_ context.Context, id string, limits ContainerdTaskLimits) (ContainerdTaskResult, error) {
	f.events = append(f.events, "run:"+id)
	f.lastLimits = limits
	if f.onRun != nil {
		f.onRun()
	}
	return f.result, f.runErr
}

func TestRunBuildWithClientCancellationAndEnsureImageTimeout(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp", "-o", "solution"}, []string{"solution"})
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatal(err)
	}
	ws := t.TempDir()

	t.Run("ensure_image_canceled_maps_to_cancelled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		fake := &d2b4EnsureErrorClient{
			ensureErr: fmt.Errorf("pull image: %w", context.Canceled),
			onEnsure:  cancel,
		}
		res := rt.RunBuildWithClient(ctx, fake, prep, input, containerdTestImage, ws)
		if res.Evidence.Reason != TerminationCancelled || res.InfrastructureErrorCode != "" || res.BuildTimeoutCode != "" {
			t.Fatalf("got reason=%q infra=%q timeout=%q", res.Evidence.Reason, res.InfrastructureErrorCode, res.BuildTimeoutCode)
		}
		if len(fake.events) != 1 || fake.events[0] != "image:"+containerdTestImage {
			t.Fatalf("expected EnsureImage to run once, got events=%v", fake.events)
		}
	})

	t.Run("ensure_image_deadline_maps_to_wall_timeout", func(t *testing.T) {
		ctx, cancel := context.WithDeadline(context.Background(), time.Now().Add(80*time.Millisecond))
		defer cancel()
		fake := &d2b4EnsureErrorClient{
			ensureErr: fmt.Errorf("pull image: %w", context.DeadlineExceeded),
			onEnsure: func() {
				<-ctx.Done()
			},
		}
		res := rt.RunBuildWithClient(ctx, fake, prep, input, containerdTestImage, ws)
		if res.Evidence.Reason != TerminationBuildTimeout || res.BuildTimeoutCode != "BUILD_WALL_TIMEOUT" || res.InfrastructureErrorCode != "" {
			t.Fatalf("got reason=%q infra=%q timeout=%q", res.Evidence.Reason, res.InfrastructureErrorCode, res.BuildTimeoutCode)
		}
		if len(fake.events) != 1 || fake.events[0] != "image:"+containerdTestImage {
			t.Fatalf("expected EnsureImage to run once before timeout, got events=%v", fake.events)
		}
	})

	t.Run("ensure_image_non_context_error_stays_infra_even_if_canceled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		fake := &d2b4EnsureErrorClient{
			ensureErr: errors.New("digest mismatch"),
			onEnsure:  cancel,
		}
		res := rt.RunBuildWithClient(ctx, fake, prep, input, containerdTestImage, ws)
		if res.InfrastructureErrorCode != "CONTAINERD_IMAGE_ERROR" || res.Evidence.Reason == TerminationCancelled {
			t.Fatalf("real image error was masked: reason=%q infra=%q", res.Evidence.Reason, res.InfrastructureErrorCode)
		}
	})

	t.Run("run_task_pre_start_cancel_maps_to_cancelled_and_cleans", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		fake := &d2b4EnsureErrorClient{
			onRun: cancel,
			fakeContainerdClient: fakeContainerdClient{
				result: ContainerdTaskResult{Started: false},
				runErr: fmt.Errorf("start task: %w", context.Canceled),
			},
		}
		res := rt.RunBuildWithClient(ctx, fake, prep, input, containerdTestImage, ws)
		if res.Evidence.Reason != TerminationCancelled || res.InfrastructureErrorCode != "" || !res.ContainerEvidence.Removed || !res.Evidence.ProcessGroupGone {
			t.Fatalf("got reason=%q infra=%q removed=%v pgGone=%v", res.Evidence.Reason, res.InfrastructureErrorCode, res.ContainerEvidence.Removed, res.Evidence.ProcessGroupGone)
		}
	})

	t.Run("run_task_post_start_error_stays_infra_even_if_canceled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		fake := &d2b4EnsureErrorClient{
			onRun: cancel,
			fakeContainerdClient: fakeContainerdClient{
				result: ContainerdTaskResult{Started: true},
				runErr: fmt.Errorf("task wait after SIGKILL: %w", context.DeadlineExceeded),
			},
		}
		res := rt.RunBuildWithClient(ctx, fake, prep, input, containerdTestImage, ws)
		if res.InfrastructureErrorCode != "CONTAINERD_TASK_FAILED" {
			t.Fatalf("post-start task failure was masked: reason=%q infra=%q", res.Evidence.Reason, res.InfrastructureErrorCode)
		}
	})
}

type d2b4CleanupCaptureAbsentClient struct {
	fakeContainerdClient
	ctxErr error
	hasDL  bool
	dlLeft time.Duration
}

func (f *d2b4CleanupCaptureAbsentClient) EnsureContainerAbsent(ctx context.Context, _ string) error {
	f.ctxErr = ctx.Err()
	if dl, ok := ctx.Deadline(); ok {
		f.hasDL = true
		f.dlLeft = time.Until(dl)
	}
	return nil
}

type d2b4CleanupCaptureFallbackClient struct {
	fakeContainerdClient
	killCtxErr error
	delCtxErr  error
	hasDL      bool
}

func (f *d2b4CleanupCaptureFallbackClient) KillTask(ctx context.Context, _ string) error {
	f.killCtxErr = ctx.Err()
	_, f.hasDL = ctx.Deadline()
	return nil
}

func (f *d2b4CleanupCaptureFallbackClient) DeleteContainer(ctx context.Context, _ string) error {
	f.delCtxErr = ctx.Err()
	return nil
}

func TestContainerdSandboxRuntimeCleanupUsesUncanceledContext(t *testing.T) {
	attempt := AttemptIdentity{BuildAttemptID: "33333333-3333-4333-8333-333333333333", Generation: 2}
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	t.Run("ensure_container_absent", func(t *testing.T) {
		client := &d2b4CleanupCaptureAbsentClient{}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
			SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build", Client: client,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := rt.Cleanup(canceledCtx, attempt); err != nil {
			t.Fatalf("Cleanup: %v", err)
		}
		if client.ctxErr != nil || !client.hasDL || client.dlLeft <= 0 || client.dlLeft > 6*time.Second {
			t.Fatalf("expected uncanceled bounded ctx, got err=%v hasDL=%v left=%s", client.ctxErr, client.hasDL, client.dlLeft)
		}
	})

	t.Run("fallback_kill_and_delete", func(t *testing.T) {
		client := &d2b4CleanupCaptureFallbackClient{}
		rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
			SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build", Client: client,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := rt.Cleanup(canceledCtx, attempt); err != nil {
			t.Fatalf("Cleanup: %v", err)
		}
		if client.killCtxErr != nil || client.delCtxErr != nil || !client.hasDL {
			t.Fatalf("expected uncanceled bounded ctx, got killErr=%v delErr=%v hasDL=%v", client.killCtxErr, client.delCtxErr, client.hasDL)
		}
	})
}

func TestStageLocalArtifactSizeBoundaries(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	resources.ArtifactLimitBytes = 16
	input, _ := containerdTestInput(resources, "g++", []string{"main.cpp", "-o", "a.out"}, []string{"a.out"})

	for _, tc := range []struct {
		name    string
		size    int
		limit   uint64
		wantErr bool
	}{
		{name: "empty_file_rejected", size: 0, limit: 16, wantErr: true},
		{name: "exact_limit_accepted", size: 16, limit: 16, wantErr: false},
		{name: "one_byte_over_rejected", size: 17, limit: 16, wantErr: true},
		{name: "zero_limit_rejected", size: 4, limit: 0, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ws := t.TempDir()
			if err := os.WriteFile(filepath.Join(ws, "a.out"), bytes.Repeat([]byte("x"), tc.size), 0o600); err != nil {
				t.Fatal(err)
			}
			in := input
			in.Plan.Resources.ArtifactLimitBytes = tc.limit
			art, err := stageLocalArtifact(ws, in)
			if tc.wantErr {
				if err == nil || !errors.Is(err, errArtifactUnsafe) {
					if art != nil {
						_ = art.Close()
					}
					t.Fatalf("expected errArtifactUnsafe, got art=%v err=%v", art, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			defer art.Close()
			if art.Metadata().SizeBytes != uint64(tc.size) {
				t.Fatalf("SizeBytes=%d, want %d", art.Metadata().SizeBytes, tc.size)
			}
		})
	}
}

func TestBoundedOutputCombinedStreamsOverflow(t *testing.T) {
	b := newBoundedOutput(10)
	outW := b.writer(false)
	errW := b.writer(true)
	if _, err := outW.Write([]byte("123456")); err != nil {
		t.Fatal(err)
	}
	if _, err := errW.Write([]byte("abcdef")); err != nil {
		t.Fatal(err)
	}
	if _, err := outW.Write([]byte("ZZ")); err != nil {
		t.Fatal(err)
	}
	if !b.overflowed() {
		t.Fatal("expected overflowed=true")
	}
	snap := b.snapshot()
	if string(snap.Stdout) != "123456" || string(snap.Stderr) != "abcd" {
		t.Fatalf("unexpected snapshot stdout=%q stderr=%q", string(snap.Stdout), string(snap.Stderr))
	}
	if !snap.StdoutTruncated || !snap.StderrTruncated || snap.BytesDropped != 4 {
		t.Fatalf("unexpected truncation flags/dropped: %+v", snap)
	}
}
