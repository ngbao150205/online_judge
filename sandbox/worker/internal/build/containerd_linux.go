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
	"github.com/containerd/containerd/errdefs"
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

func splitImageDigest(imageRef string) (string, string, error) {
	ref := strings.TrimSpace(imageRef)
	if ref == "" {
		return "", "", fmt.Errorf("image reference is required")
	}
	idx := strings.LastIndex(ref, "@")
	if idx == -1 {
		return ref, "", nil
	}
	name := ref[:idx]
	wantDigest := strings.ToLower(strings.TrimSpace(ref[idx+1:]))
	if name == "" || !strings.HasPrefix(wantDigest, "sha256:") || len(wantDigest) != len("sha256:")+64 {
		return "", "", fmt.Errorf("invalid pinned image reference %q", imageRef)
	}
	for i := len("sha256:"); i < len(wantDigest); i++ {
		ch := wantDigest[i]
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return "", "", fmt.Errorf("invalid digest hex in %q", imageRef)
		}
	}
	return name, wantDigest, nil
}

// resolveImage returns (image, found, err). When found is true and err is non-nil,
// a local reference existed with a mismatched digest and callers must fail closed.
func (c *nativeContainerdClient) resolveImage(ctx context.Context, imageRef string) (containerd.Image, bool, error) {
	_, wantDigest, err := splitImageDigest(imageRef)
	if err != nil {
		return nil, false, err
	}
	if img, err := c.client.GetImage(ctx, imageRef); err == nil {
		if wantDigest != "" && !strings.EqualFold(img.Target().Digest.String(), wantDigest) {
			return nil, true, fmt.Errorf("image %s digest mismatch: got %s want %s", imageRef, img.Target().Digest.String(), wantDigest)
		}
		return img, true, nil
	}
	if wantDigest != "" {
		imgs, err := c.client.ListImages(ctx)
		if err != nil {
			return nil, false, fmt.Errorf("list images for %s: %w", imageRef, err)
		}
		for _, img := range imgs {
			if strings.EqualFold(img.Target().Digest.String(), wantDigest) {
				return img, true, nil
			}
		}
	}
	return nil, false, fmt.Errorf("image %s not found locally", imageRef)
}

func (c *nativeContainerdClient) EnsureImage(ctx context.Context, imageRef string) error {
	ctx = c.nsCtx(ctx)
	_, wantDigest, err := splitImageDigest(imageRef)
	if err != nil {
		return err
	}
	if _, found, err := c.resolveImage(ctx, imageRef); found {
		return err
	}
	img, err := c.client.Pull(ctx, imageRef, containerd.WithPullUnpack)
	if err != nil {
		return fmt.Errorf("pull image %s: %w", imageRef, err)
	}
	if wantDigest != "" && !strings.EqualFold(img.Target().Digest.String(), wantDigest) {
		return fmt.Errorf("pulled image %s digest mismatch: got %s want %s", imageRef, img.Target().Digest.String(), wantDigest)
	}
	return nil
}

func (c *nativeContainerdClient) CreateContainer(ctx context.Context, spec OCISpec, snapshotter, runtimeClass string) error {
	ctx = c.nsCtx(ctx)
	img, _, err := c.resolveImage(ctx, spec.ImageRef)
	if err != nil {
		return fmt.Errorf("resolve image %s: %w", spec.ImageRef, err)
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
		if spec.User != nil {
			if s.Process == nil {
				s.Process = &specs.Process{}
			}
			s.Process.User = specs.User{
				UID: spec.User.UID,
				GID: spec.User.GID,
			}
			s.Process.Capabilities = &specs.LinuxCapabilities{}
		}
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

	containerOpts := make([]containerd.NewContainerOpts, 0, 5)
	if snapshotter != "" {
		containerOpts = append(containerOpts, containerd.WithSnapshotter(snapshotter))
	}
	if runtimeClass != "" {
		containerOpts = append(containerOpts, containerd.WithRuntime(runtimeClass, nil))
	}
	containerOpts = append(containerOpts,
		containerd.WithNewSnapshot(spec.ContainerID+"-snap", img),
		containerd.WithNewSpec(specOpts...),
	)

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
		_, _ = task.Delete(c.nsCtx(context.Background()), containerd.WithProcessKill)
	}()

	waitCtx, cancelWait := context.WithCancel(c.nsCtx(context.Background()))
	defer cancelWait()
	exitCh, err := task.Wait(waitCtx)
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
		timedOut := ctx.Err() == context.DeadlineExceeded
		cancelled := ctx.Err() == context.Canceled
		_ = task.Kill(c.nsCtx(context.Background()), syscall.SIGKILL)
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		select {
		case status := <-exitCh:
			if _, _, waitErr := status.Result(); waitErr != nil {
				return ContainerdTaskResult{
					Duration:  time.Since(start),
					Stdout:    stdout.String(),
					Stderr:    stderr.String(),
					TimedOut:  timedOut,
					Cancelled: cancelled,
				}, fmt.Errorf("wait task %s after SIGKILL: %w", containerID, waitErr)
			}
		case <-timer.C:
			return ContainerdTaskResult{
				Duration:  time.Since(start),
				Stdout:    stdout.String(),
				Stderr:    stderr.String(),
				TimedOut:  timedOut,
				Cancelled: cancelled,
			}, fmt.Errorf("task %s did not exit within 5s after SIGKILL", containerID)
		}
		return ContainerdTaskResult{
			Duration:  time.Since(start),
			Stdout:    stdout.String(),
			Stderr:    stderr.String(),
			TimedOut:  timedOut,
			Cancelled: cancelled,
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

func (c *nativeContainerdClient) EnsureContainerAbsent(ctx context.Context, containerID string) error {
	containerID = strings.TrimSpace(containerID)
	if containerID == "" {
		return fmt.Errorf("container id is required")
	}
	ctx = c.nsCtx(ctx)
	container, err := c.client.LoadContainer(ctx, containerID)
	if err != nil {
		if errdefs.IsNotFound(err) {
			return nil
		}
		return fmt.Errorf("load container %s: %w", containerID, err)
	}
	task, err := container.Task(ctx, nil)
	if err == nil {
		st, stErr := task.Status(ctx)
		if stErr != nil && !errdefs.IsNotFound(stErr) {
			return fmt.Errorf("status task %s: %w", containerID, stErr)
		}
		if stErr == nil && (st.Status == containerd.Running || st.Status == containerd.Pausing || st.Status == containerd.Paused) {
			exitCh, waitErr := task.Wait(ctx)
			if waitErr != nil && !errdefs.IsNotFound(waitErr) {
				return fmt.Errorf("wait task %s: %w", containerID, waitErr)
			}
			if killErr := task.Kill(ctx, syscall.SIGKILL); killErr != nil && !errdefs.IsNotFound(killErr) {
				cur, curErr := task.Status(ctx)
				if curErr != nil || cur.Status != containerd.Stopped {
					return fmt.Errorf("kill task %s: %w", containerID, killErr)
				}
			}
			if exitCh != nil {
				select {
				case <-exitCh:
				case <-ctx.Done():
					return fmt.Errorf("wait task exit %s: %w", containerID, ctx.Err())
				}
			}
		}
		if stErr == nil {
			if _, delTaskErr := task.Delete(ctx, containerd.WithProcessKill); delTaskErr != nil && !errdefs.IsNotFound(delTaskErr) {
				return fmt.Errorf("delete task %s: %w", containerID, delTaskErr)
			}
		}
	} else if !errdefs.IsNotFound(err) {
		return fmt.Errorf("load task %s: %w", containerID, err)
	}
	if err := container.Delete(ctx, containerd.WithSnapshotCleanup); err != nil && !errdefs.IsNotFound(err) {
		return fmt.Errorf("delete container %s: %w", containerID, err)
	}
	if _, err := c.client.LoadContainer(ctx, containerID); err == nil {
		return fmt.Errorf("container %s still present after delete", containerID)
	} else if !errdefs.IsNotFound(err) {
		return fmt.Errorf("verify container %s removed: %w", containerID, err)
	}
	return nil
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
