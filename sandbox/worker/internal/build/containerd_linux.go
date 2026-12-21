//go:build linux

package build

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"syscall"
	"time"

	"github.com/containerd/containerd"
	"github.com/containerd/containerd/cio"
	"github.com/containerd/containerd/containers"
	"github.com/containerd/containerd/namespaces"
	"github.com/containerd/containerd/oci"
	specs "github.com/opencontainers/runtime-spec/specs-go"
)

type nativeContainerdClient struct {
	client    *containerd.Client
	namespace string
}

// NewNativeContainerdClient connects to a local containerd daemon socket on Linux.
func NewNativeContainerdClient(_ context.Context, socketPath, namespace string) (ContainerdClient, error) {
	socketPath = strings.TrimSpace(socketPath)
	if socketPath == "" {
		socketPath = "/run/containerd/containerd.sock"
	}
	namespace = strings.TrimSpace(namespace)
	if namespace == "" {
		namespace = "kltn-build"
	}
	client, err := containerd.New(socketPath)
	if err != nil {
		return nil, fmt.Errorf("connect containerd socket %s: %w", socketPath, err)
	}
	return &nativeContainerdClient{
		client:    client,
		namespace: namespace,
	}, nil
}

func (c *nativeContainerdClient) nsCtx(ctx context.Context) context.Context {
	return namespaces.WithNamespace(ctx, c.namespace)
}

func (c *nativeContainerdClient) EnsureImage(ctx context.Context, imageRef string) error {
	ctx = c.nsCtx(ctx)
	if _, err := c.client.GetImage(ctx, imageRef); err == nil {
		return nil
	}
	if _, err := c.client.Pull(ctx, imageRef, containerd.WithPullUnpack); err != nil {
		return fmt.Errorf("pull image %s: %w", imageRef, err)
	}
	return nil
}

func (c *nativeContainerdClient) CreateContainer(ctx context.Context, spec OCISpec, snapshotter, runtimeClass string) error {
	ctx = c.nsCtx(ctx)
	img, err := c.client.GetImage(ctx, spec.ImageRef)
	if err != nil {
		return fmt.Errorf("get image %s: %w", spec.ImageRef, err)
	}

	mounts := make([]specs.Mount, 0, len(spec.Mounts))
	for _, m := range spec.Mounts {
		mounts = append(mounts, specs.Mount{
			Destination: m.Destination,
			Source:      m.Source,
			Type:        m.Type,
			Options:     m.Options,
		})
	}

	specOpts := []oci.SpecOpts{
		oci.WithImageConfig(img),
		oci.WithProcessArgs(spec.Args...),
		oci.WithEnv(spec.Env),
		oci.WithProcessCwd(spec.WorkingDir),
		oci.WithMounts(mounts),
	}
	if spec.ReadOnlyRootFS {
		specOpts = append(specOpts, oci.WithRootFSReadonly())
	}
	if spec.NoNewPrivileges {
		specOpts = append(specOpts, oci.WithNoNewPrivileges)
	}
	if spec.DisableNetwork {
		specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.NetworkNamespace}))
	}

	specOpts = append(specOpts, func(_ context.Context, _ oci.Client, _ *containers.Container, s *specs.Spec) error {
		if s.Linux == nil {
			s.Linux = &specs.Linux{}
		}
		if s.Linux.Resources == nil {
			s.Linux.Resources = &specs.LinuxResources{}
		}
		mem := spec.Resources.MemoryLimitBytes
		swap := spec.Resources.MemorySwapBytes
		s.Linux.Resources.Memory = &specs.LinuxMemory{
			Limit: &mem,
			Swap:  &swap,
		}
		pids := spec.Resources.PidsLimit
		s.Linux.Resources.Pids = &specs.LinuxPids{
			Limit: pids,
		}
		period := uint64(spec.Resources.CPUPeriodMicros)
		quota := spec.Resources.CPUQuotaMicros
		s.Linux.Resources.CPU = &specs.LinuxCPU{
			Quota:  &quota,
			Period: &period,
		}
		return nil
	})

	containerOpts := []containerd.NewContainerOpts{
		containerd.WithNewSpec(specOpts...),
		containerd.WithNewSnapshot(spec.ContainerID+"-snap", img),
	}
	if snapshotter != "" {
		containerOpts = append(containerOpts, containerd.WithSnapshotter(snapshotter))
	}
	if runtimeClass != "" {
		containerOpts = append(containerOpts, containerd.WithRuntime(runtimeClass, nil))
	}

	if _, err := c.client.NewContainer(ctx, spec.ContainerID, containerOpts...); err != nil {
		return fmt.Errorf("create container %s: %w", spec.ContainerID, err)
	}
	return nil
}

func (c *nativeContainerdClient) RunTask(ctx context.Context, containerID string) (ContainerdTaskResult, error) {
	ctx = c.nsCtx(ctx)
	container, err := c.client.LoadContainer(ctx, containerID)
	if err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("load container %s: %w", containerID, err)
	}

	stdout := &limitedBuffer{max: maxContainerdOutputBytes}
	stderr := &limitedBuffer{max: maxContainerdOutputBytes}
	task, err := container.NewTask(ctx, cio.NewCreator(cio.WithStreams(nil, stdout, stderr)))
	if err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("create task %s: %w", containerID, err)
	}
	defer func() {
		_, _ = task.Delete(context.Background(), containerd.WithProcessKill)
	}()

	exitCh, err := task.Wait(ctx)
	if err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("wait task %s: %w", containerID, err)
	}

	start := time.Now()
	if err := task.Start(ctx); err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("start task %s: %w", containerID, err)
	}

	select {
	case status := <-exitCh:
		code, _, waitErr := status.Result()
		if waitErr != nil {
			return ContainerdTaskResult{}, fmt.Errorf("read exit status %s: %w", containerID, waitErr)
		}
		return ContainerdTaskResult{
			ExitCode: code,
			Duration: time.Since(start),
			Stdout:   stdout.String(),
			Stderr:   stderr.String(),
		}, nil
	case <-ctx.Done():
		_ = task.Kill(context.Background(), syscall.SIGKILL)
		return ContainerdTaskResult{
			Duration:  time.Since(start),
			Stdout:    stdout.String(),
			Stderr:    stderr.String(),
			TimedOut:  ctx.Err() == context.DeadlineExceeded,
			Cancelled: ctx.Err() == context.Canceled,
		}, nil
	}
}

func (c *nativeContainerdClient) KillTask(ctx context.Context, containerID string) error {
	ctx = c.nsCtx(ctx)
	container, err := c.client.LoadContainer(ctx, containerID)
	if err != nil {
		return err
	}
	task, err := container.Task(ctx, nil)
	if err != nil {
		return err
	}
	return task.Kill(ctx, syscall.SIGKILL)
}

func (c *nativeContainerdClient) DeleteContainer(ctx context.Context, containerID string) error {
	ctx = c.nsCtx(ctx)
	container, err := c.client.LoadContainer(ctx, containerID)
	if err != nil {
		return err
	}
	return container.Delete(ctx, containerd.WithSnapshotCleanup)
}

const maxContainerdOutputBytes = 1 << 20 // 1 MiB per stream

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	origLen := len(p)
	rem := l.max - l.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			p = p[:rem]
		}
		_, _ = l.buf.Write(p)
	}
	// Always report full bytes consumed so the container pipe never stalls.
	return origLen, nil
}

func (l *limitedBuffer) String() string {
	return l.buf.String()
}
