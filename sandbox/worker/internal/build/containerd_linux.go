//go:build linux

package build

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"errors"
	"github.com/containerd/containerd"
	"github.com/containerd/containerd/cio"
	"github.com/containerd/containerd/containers"
	containerdcontent "github.com/containerd/containerd/content"
	"github.com/containerd/containerd/contrib/apparmor"
	"github.com/containerd/containerd/contrib/seccomp"
	"github.com/containerd/containerd/errdefs"
	"github.com/containerd/containerd/namespaces"
	"github.com/containerd/containerd/oci"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	specs "github.com/opencontainers/runtime-spec/specs-go"
)

type nativeContainerdClient struct {
	client         *containerd.Client
	namespace      string
	targetPlatform string
	quotaObserver  ScratchQuotaObserver
}

// NewNativeContainerdClient connects to a local containerd daemon socket on Linux
// bound to the default linux/amd64 target platform.
func NewNativeContainerdClient(ctx context.Context, socketPath, namespace string) (ContainerdClient, error) {
	return NewNativeContainerdClientForPlatform(ctx, socketPath, namespace, "linux/amd64")
}

// NewNativeContainerdClientForPlatform connects to containerd bound strictly to targetPlatform.
func NewNativeContainerdClientForPlatform(_ context.Context, socketPath, namespace, targetPlatform string) (ContainerdClient, error) {
	targetPlatform = strings.TrimSpace(targetPlatform)
	if targetPlatform == "" {
		targetPlatform = "linux/amd64"
	}
	if _, ok := expectedArchitectureForPlatform(targetPlatform); !ok {
		return nil, fmt.Errorf("unsupported build target platform %q", targetPlatform)
	}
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
	obs, obsErr := newKernelScratchQuotaObserver()
	if obsErr != nil {
		log.Printf("scratch quota eBPF observer disabled (fail-closed): %v", obsErr)
	} else {
		log.Printf("scratch quota eBPF observer enabled")
	}
	return &nativeContainerdClient{
		client:         client,
		namespace:      namespace,
		targetPlatform: targetPlatform,
		quotaObserver:  obs,
	}, nil
}

func (c *nativeContainerdClient) effectiveTargetPlatform() string {
	if c != nil && strings.TrimSpace(c.targetPlatform) != "" {
		return c.targetPlatform
	}
	return "linux/amd64"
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

func validateContainerdImagePlatform(ctx context.Context, img containerd.Image, targetPlatform string) error {
	if img == nil {
		return fmt.Errorf("containerd image is unavailable")
	}
	mediaType := img.Target().MediaType
	if mediaType != ocispec.MediaTypeImageManifest && mediaType != "application/vnd.docker.distribution.manifest.v2+json" {
		return fmt.Errorf("build image digest must identify a single-platform manifest, got media type %q", mediaType)
	}
	configDesc, err := img.Config(ctx)
	if err != nil {
		return fmt.Errorf("read image config descriptor: %w", err)
	}
	configBytes, err := containerdcontent.ReadBlob(ctx, img.ContentStore(), configDesc)
	if err != nil {
		return fmt.Errorf("read image config: %w", err)
	}
	var imageConfig ocispec.Image
	if err := json.Unmarshal(configBytes, &imageConfig); err != nil {
		return fmt.Errorf("decode image config: %w", err)
	}
	wantArch, ok := expectedArchitectureForPlatform(targetPlatform)
	if !ok {
		return fmt.Errorf("unsupported build target platform %q", targetPlatform)
	}
	if imageConfig.OS != "linux" || imageConfig.Architecture != wantArch {
		return fmt.Errorf("build image platform mismatch: got %s/%s want %s", imageConfig.OS, imageConfig.Architecture, targetPlatform)
	}
	return nil
}

func (c *nativeContainerdClient) EnsureImage(ctx context.Context, imageRef string) error {
	ctx = c.nsCtx(ctx)
	_, wantDigest, err := splitImageDigest(imageRef)
	if err != nil {
		return err
	}
	platform := c.effectiveTargetPlatform()
	if img, found, err := c.resolveImage(ctx, imageRef); found {
		if err != nil {
			return err
		}
		return validateContainerdImagePlatform(ctx, img, platform)
	}
	img, err := c.client.Pull(ctx, imageRef, containerd.WithPlatform(platform), containerd.WithPullUnpack)
	if err != nil {
		return fmt.Errorf("pull image %s: %w", imageRef, err)
	}
	if wantDigest != "" && !strings.EqualFold(img.Target().Digest.String(), wantDigest) {
		return fmt.Errorf("pulled image %s digest mismatch: got %s want %s", imageRef, img.Target().Digest.String(), wantDigest)
	}
	return validateContainerdImagePlatform(ctx, img, platform)
}

func (c *nativeContainerdClient) CreateContainer(ctx context.Context, spec OCISpec, snapshotter, runtimeClass string) error {
	ctx = c.nsCtx(ctx)
	platform := c.effectiveTargetPlatform()
	if spec.Platform != platform {
		return fmt.Errorf("unsupported build OCI platform %q (want %s)", spec.Platform, platform)
	}
	if spec.OOMScoreAdj < 0 || spec.OOMScoreAdj > 1000 {
		return fmt.Errorf("invalid build OCI OOMScoreAdj %d (must be 0..1000)", spec.OOMScoreAdj)
	}
	img, _, err := c.resolveImage(ctx, spec.ImageRef)
	if err != nil {
		return fmt.Errorf("resolve image %s: %w", spec.ImageRef, err)
	}
	if err := validateContainerdImagePlatform(ctx, img, platform); err != nil {
		return fmt.Errorf("validate image platform for %s: %w", spec.ImageRef, err)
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
	for _, nsName := range spec.Namespaces {
		switch strings.ToLower(strings.TrimSpace(nsName)) {
		case "pid":
			specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.PIDNamespace}))
		case "ipc":
			specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.IPCNamespace}))
		case "uts":
			specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.UTSNamespace}))
		case "mount":
			specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.MountNamespace}))
		case "network":
			specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.NetworkNamespace}))
		case "cgroup":
			specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.CgroupNamespace}))
		}
	}
	if spec.DisableNetwork {
		specOpts = append(specOpts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.NetworkNamespace}))
	}

	specOpts = append(specOpts, func(_ context.Context, _ oci.Client, _ *containers.Container, s *specs.Spec) error {
		if s.Process == nil {
			s.Process = &specs.Process{}
		}
		s.Process.Capabilities = &specs.LinuxCapabilities{}
		oomScoreAdj := spec.OOMScoreAdj
		s.Process.OOMScoreAdj = &oomScoreAdj
		if spec.User != nil {
			s.Process.User = specs.User{
				UID:            spec.User.UID,
				GID:            spec.User.GID,
				AdditionalGids: nil,
			}
		} else {
			s.Process.User.AdditionalGids = nil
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

	// Apply mandatory security policies and finite rlimits after capabilities are cleared.
	const buildAppArmorProfile = "judge-build-v1"

	specOpts = append(
		specOpts,
		seccomp.WithDefaultProfile(),
		apparmor.WithDefaultProfile(buildAppArmorProfile),
		func(_ context.Context, _ oci.Client, _ *containers.Container, s *specs.Spec) error {
			if s.Linux == nil ||
				s.Linux.Seccomp == nil ||
				s.Linux.Seccomp.DefaultAction != specs.ActErrno ||
				len(s.Linux.Seccomp.Syscalls) == 0 {
				return fmt.Errorf("BUILD_SECCOMP_POLICY_REQUIRED")
			}

			if s.Process == nil ||
				s.Process.ApparmorProfile != buildAppArmorProfile {
				return fmt.Errorf("BUILD_APPARMOR_POLICY_REQUIRED")
			}

			profiles, err := os.ReadFile(
				"/sys/kernel/security/apparmor/profiles",
			)

			if err != nil {
				return fmt.Errorf(
					"BUILD_APPARMOR_PROFILE_STATUS_UNAVAILABLE: %w",
					err,
				)
			}

			enforced := false

			for _, line := range strings.Split(string(profiles), "\n") {
				if strings.TrimSpace(line) ==
					buildAppArmorProfile+" (enforce)" {
					enforced = true
					break
				}
			}

			if !enforced {
				return fmt.Errorf("BUILD_APPARMOR_ENFORCEMENT_REQUIRED")
			}

			setPOSIXRlimit(s, "RLIMIT_CORE", buildRlimitCoreBytes, buildRlimitCoreBytes)
			setPOSIXRlimit(s, "RLIMIT_FSIZE", buildRlimitFsizeBytes, buildRlimitFsizeBytes)
			setPOSIXRlimit(s, "RLIMIT_NOFILE", buildRlimitNofileCount, buildRlimitNofileCount)
			setPOSIXRlimit(s, "RLIMIT_NPROC", buildRlimitNprocCount, buildRlimitNprocCount)
			if err := validateBuildRlimits(s.Process.Rlimits); err != nil {
				return err
			}

			return nil
		},
	)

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

func (c *nativeContainerdClient) RunTask(ctx context.Context, containerID string, limits ContainerdTaskLimits) (ContainerdTaskResult, error) {
	if limits.CPUTimeLimitMs == 0 || limits.OutputLimitBytes == 0 || limits.OutputLimitBytes > uint64(^uint64(0)>>1) {
		return ContainerdTaskResult{}, fmt.Errorf("invalid containerd task resource limits")
	}
	ctx = c.nsCtx(ctx)
	container, err := c.client.LoadContainer(ctx, containerID)
	if err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("load container %s: %w", containerID, err)
	}

	capture := newBoundedOutput(limits.OutputLimitBytes)
	task, err := container.NewTask(ctx, cio.NewCreator(cio.WithStreams(nil, capture.writer(false), capture.writer(true))))
	if err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("create task %s: %w", containerID, err)
	}
	cgroupDir := readProcessCgroupV2Path(task.Pid())
	taskDeleted := false
	deleteTask := func() {
		if taskDeleted {
			return
		}
		taskDeleted = true
		_, _ = task.Delete(c.nsCtx(context.Background()), containerd.WithProcessKill)
	}
	defer deleteTask()

	waitIO := func() {
		taskIO := task.IO()
		if taskIO == nil {
			return
		}
		done := make(chan struct{})
		go func() {
			taskIO.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			taskIO.Cancel()
			<-done
		}
	}

	waitCtx, cancelWait := context.WithCancel(c.nsCtx(context.Background()))
	defer cancelWait()
	exitCh, err := task.Wait(waitCtx)
	if err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("wait task %s: %w", containerID, err)
	}
	if cgroupDir == "" {
		return ContainerdTaskResult{}, fmt.Errorf("containerd task %s has no readable cgroup v2 path", containerID)
	}
	if _, err := readCgroupV2CPUTimeMs(cgroupDir); err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("read initial cgroup CPU usage for %s: %w", containerID, err)
	}

	var quotaHandle ScratchQuotaHandle
	var preQuotaEv ScratchQuotaEvidence
	if limits.ScratchQuota.Enabled {
		if c.quotaObserver == nil {
			preQuotaEv = ScratchQuotaEvidence{
				Active:        true,
				ObservationOK: false,
				ObserverError: "observer unavailable",
			}
		} else if cgID, cgErr := cgroupIDForDir(cgroupDir); cgErr != nil {
			preQuotaEv = ScratchQuotaEvidence{
				Active:        true,
				ObservationOK: false,
				ObserverError: cgErr.Error(),
			}
			log.Printf("scratch quota cgroup id lookup failed (fail-closed) container=%s: %v", containerID, cgErr)
		} else if h, beginErr := c.quotaObserver.Begin(cgID, limits.ScratchQuota); beginErr != nil {
			preQuotaEv = ScratchQuotaEvidence{
				Active:        true,
				ObservationOK: false,
				ObserverError: beginErr.Error(),
			}
			log.Printf("scratch quota observer begin failed (fail-closed) container=%s cgroup=%d: %v", containerID, cgID, beginErr)
		} else {
			quotaHandle = h
			// LIFO: runs before deleteTask() even if task.Start fails, preventing map leaks.
			defer func() { _ = quotaHandle.Finish() }()
		}
	}

	start := time.Now()
	if err := task.Start(ctx); err != nil {
		return ContainerdTaskResult{}, fmt.Errorf("start task %s: %w", containerID, err)
	}

	collectResult := func(code uint32, timedOut, cancelled, cpuExceeded, outputExceeded bool) ContainerdTaskResult {
		// Read cgroup v2 counters and BPF evidence before task.Delete removes the leaf cgroup directory.
		oomKilled, cpuTimeMs := readCgroupV2Stats(cgroupDir)
		memoryPeakBytes := readCgroupV2MemoryPeakBytes(cgroupDir)
		quotaEv := preQuotaEv
		if quotaHandle != nil {
			quotaEv = quotaHandle.Finish()
		}
		if quotaEv.Active && (!quotaEv.ObservationOK || quotaEv.SysEDQUOT > 0 || quotaEv.SysENOSPC > 0 ||
			quotaEv.BtrfsDataEDQUOT > 0 || quotaEv.BtrfsMetaEDQUOT > 0) {
			log.Printf("scratch quota evidence container=%s ok=%t sysEDQUOT=%d sysENOSPC=%d btrfsData=%d btrfsMeta=%d err=%q",
				containerID, quotaEv.ObservationOK, quotaEv.SysEDQUOT, quotaEv.SysENOSPC,
				quotaEv.BtrfsDataEDQUOT, quotaEv.BtrfsMetaEDQUOT, quotaEv.ObserverError)
		}
		dur := time.Since(start)
		deleteTask()
		waitIO()
		output := capture.snapshot()
		return ContainerdTaskResult{
			Started: true, ExitCode: code, OOMKilled: oomKilled, Duration: dur, CPUTimeMs: cpuTimeMs, MemoryPeakBytes: memoryPeakBytes,
			Stdout: string(output.Stdout), Stderr: string(output.Stderr),
			StdoutTruncated: output.StdoutTruncated, StderrTruncated: output.StderrTruncated,
			OutputBytesDropped: output.BytesDropped, OutputLimitExceeded: outputExceeded || capture.overflowed(),
			CPUTimeExceeded: cpuExceeded || cpuTimeMs >= limits.CPUTimeLimitMs,
			TimedOut:        timedOut, Cancelled: cancelled,
			ScratchQuota: quotaEv,
		}
	}

	terminate := func(timedOut, cancelled, cpuExceeded, outputExceeded bool) (ContainerdTaskResult, error) {
		killErr := task.Kill(c.nsCtx(context.Background()), syscall.SIGKILL)
		timer := time.NewTimer(5 * time.Second)
		defer timer.Stop()
		select {
		case status := <-exitCh:
			code, _, waitErr := status.Result()
			result := collectResult(code, timedOut, cancelled, cpuExceeded, outputExceeded)
			if waitErr != nil {
				return result, fmt.Errorf("wait task %s after SIGKILL: %w", containerID, waitErr)
			}
			if killErr != nil && !errdefs.IsNotFound(killErr) {
				return result, fmt.Errorf("kill task %s: %w", containerID, killErr)
			}
			return result, nil
		case <-timer.C:
			result := collectResult(0, timedOut, cancelled, cpuExceeded, outputExceeded)
			if killErr != nil {
				return result, fmt.Errorf("task %s did not exit after failed SIGKILL: %w", containerID, killErr)
			}
			return result, fmt.Errorf("task %s did not exit within 5s after SIGKILL", containerID)
		}
	}

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case status := <-exitCh:
			code, _, waitErr := status.Result()
			if waitErr != nil {
				return ContainerdTaskResult{Started: true}, fmt.Errorf("read exit status %s: %w", containerID, waitErr)
			}
			result := collectResult(code, false, false, false, false)
			return result, nil
		case <-ctx.Done():
			ctxErr := ctx.Err()
			return terminate(errors.Is(ctxErr, context.DeadlineExceeded), errors.Is(ctxErr, context.Canceled), false, false)
		case <-capture.over:
			return terminate(false, false, false, true)
		case <-ticker.C:
			cpuTimeMs, cpuErr := readCgroupV2CPUTimeMs(cgroupDir)
			if cpuErr != nil {
				result, terminateErr := terminate(false, false, false, false)
				if terminateErr != nil {
					return result, fmt.Errorf("CPU accounting failed (%v) and task termination failed: %w", cpuErr, terminateErr)
				}
				return result, fmt.Errorf("read cgroup CPU usage for %s: %w", containerID, cpuErr)
			}
			if cpuTimeMs >= limits.CPUTimeLimitMs {
				return terminate(false, false, true, false)
			}
		}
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

func readProcessCgroupV2Path(pid uint32) string {
	if pid == 0 {
		return ""
	}
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", pid))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		if !strings.HasPrefix(line, "0::") {
			continue
		}
		rel := strings.TrimSpace(strings.TrimPrefix(line, "0::"))
		if !strings.HasPrefix(rel, "/") {
			return ""
		}
		cleanRel := filepath.Clean(rel)
		if cleanRel == "/" || strings.HasPrefix(cleanRel, "..") || strings.Contains(cleanRel, "/../") {
			return ""
		}
		return filepath.Join("/sys/fs/cgroup", strings.TrimPrefix(cleanRel, "/"))
	}
	return ""
}

func readCgroupV2Stats(cgroupDir string) (oomKilled bool, cpuTimeMs uint64) {
	if cgroupDir == "" {
		return false, 0
	}
	if raw, err := os.ReadFile(filepath.Join(cgroupDir, "memory.events")); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			fields := strings.Fields(line)
			if len(fields) == 2 && (fields[0] == "oom_kill" || fields[0] == "oom_group_kill") {
				if v, parseErr := strconv.ParseUint(fields[1], 10, 64); parseErr == nil && v > 0 {
					oomKilled = true
				}
			}
		}
	}
	if usage, err := readCgroupV2CPUTimeMs(cgroupDir); err == nil {
		cpuTimeMs = usage
	}
	return oomKilled, cpuTimeMs
}

func readCgroupV2MemoryPeakBytes(cgroupDir string) uint64 {
	if cgroupDir == "" {
		return 0
	}
	raw, err := os.ReadFile(filepath.Join(cgroupDir, "memory.peak"))
	if err != nil {
		return 0
	}
	val, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 64)
	if err != nil {
		return 0
	}
	return val
}

func readCgroupV2CPUTimeMs(cgroupDir string) (uint64, error) {
	if cgroupDir == "" {
		return 0, fmt.Errorf("cgroup v2 directory is unavailable")
	}
	raw, err := os.ReadFile(filepath.Join(cgroupDir, "cpu.stat"))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "usage_usec" {
			value, parseErr := strconv.ParseUint(fields[1], 10, 64)
			if parseErr != nil {
				return 0, parseErr
			}
			return value / 1000, nil
		}
	}
	return 0, fmt.Errorf("cpu.stat usage_usec field is missing")
}

const (
	buildRlimitCoreBytes   uint64 = 0
	buildRlimitFsizeBytes  uint64 = 128 * 1024 * 1024 // above 32-64 MiB qgroup limits so EDQUOT fires first
	buildRlimitNofileCount uint64 = 1024
	buildRlimitNprocCount  uint64 = 512 // defense-in-depth finite cap; cgroup pids.max enforces per-container limit
)

func setPOSIXRlimit(s *specs.Spec, rlimitType string, soft, hard uint64) {
	if s.Process == nil {
		s.Process = &specs.Process{}
	}
	entry := specs.POSIXRlimit{Type: rlimitType, Soft: soft, Hard: hard}
	for i := range s.Process.Rlimits {
		if s.Process.Rlimits[i].Type == rlimitType {
			s.Process.Rlimits[i] = entry
			return
		}
	}
	s.Process.Rlimits = append(s.Process.Rlimits, entry)
}

func validateBuildRlimits(rlimits []specs.POSIXRlimit) error {
	required := map[string]uint64{
		"RLIMIT_CORE":   buildRlimitCoreBytes,
		"RLIMIT_FSIZE":  buildRlimitFsizeBytes,
		"RLIMIT_NOFILE": buildRlimitNofileCount,
		"RLIMIT_NPROC":  buildRlimitNprocCount,
	}
	found := make(map[string]specs.POSIXRlimit, len(rlimits))
	for _, r := range rlimits {
		found[r.Type] = r
	}
	for typ, want := range required {
		got, ok := found[typ]
		if !ok || got.Soft != want || got.Hard != want {
			return fmt.Errorf("BUILD_RLIMIT_POLICY_REQUIRED: %s", typ)
		}
	}
	return nil
}
