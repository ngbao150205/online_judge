package build

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
)

// RuntimeKind identifies the sandbox execution backend.
type RuntimeKind string

const (
	RuntimeKindDocker     RuntimeKind = "docker"
	RuntimeKindContainerd RuntimeKind = "containerd"
)

// RuntimePrepareSpec carries the invariant resource and isolation constraints
// required before launching a build sandbox.
type RuntimePrepareSpec struct {
	Attempt         AttemptIdentity
	TargetProfile   string
	ReadOnlyRootFS  bool
	DisableNetwork  bool
	MemoryLimitMiB  uint64
	PidsLimit       int64
	CPUQuotaMicros  int64
	CPUPeriodMicros int64
}

// SandboxRuntime abstracts the container/isolation backend behind a uniform
// lifecycle so local Docker dev and Linux containerd/EKS production share
// the exact same BuildExecutor contract.
type SandboxRuntime interface {
	BuildSandbox
	Kind() RuntimeKind
	Prepare(ctx context.Context, spec RuntimePrepareSpec) error
	Cleanup(ctx context.Context, attempt AttemptIdentity) error
}

// DockerSandboxRuntime adapts the existing DockerSandbox to SandboxRuntime.
type DockerSandboxRuntime struct {
	sandbox *DockerSandbox
}

// NewDockerSandboxRuntime wraps a non-nil DockerSandbox.
func NewDockerSandboxRuntime(sandbox *DockerSandbox) (*DockerSandboxRuntime, error) {
	if sandbox == nil {
		return nil, errors.New("docker sandbox is required")
	}
	return &DockerSandboxRuntime{sandbox: sandbox}, nil
}

func (r *DockerSandboxRuntime) Kind() RuntimeKind { return RuntimeKindDocker }

func (r *DockerSandboxRuntime) Prepare(_ context.Context, spec RuntimePrepareSpec) error {
	if spec.Attempt.BuildAttemptID == "" || spec.Attempt.ExecutionID == "" || spec.Attempt.Generation == 0 {
		return errors.New("invalid attempt identity for docker runtime prepare")
	}
	return nil
}

func (r *DockerSandboxRuntime) RunBuild(ctx context.Context, input Input) SandboxResult {
	return r.sandbox.RunBuild(ctx, input)
}

func (r *DockerSandboxRuntime) Cleanup(_ context.Context, attempt AttemptIdentity) error {
	if attempt.BuildAttemptID == "" {
		return errors.New("build attempt id is required for cleanup")
	}
	return nil
}

// ContainerdConfig holds production containerd runtime settings for Linux/EKS.
type ContainerdConfig struct {
	SocketPath          string
	Namespace           string
	Snapshotter         string
	RuntimeClass        string
	Client              ContainerdClient
	WorkspaceRoot       string
	RequireScratchQuota bool
}

// ContainerdSandboxRuntime is the P3 Linux/containerd implementation skeleton.
type ContainerdSandboxRuntime struct {
	cfg ContainerdConfig
}

// NewContainerdSandboxRuntime validates configuration and creates the runtime adapter.
func NewContainerdSandboxRuntime(cfg ContainerdConfig) (*ContainerdSandboxRuntime, error) {
	cfg.SocketPath = strings.TrimSpace(cfg.SocketPath)
	cfg.Namespace = strings.TrimSpace(cfg.Namespace)
	cfg.Snapshotter = strings.TrimSpace(cfg.Snapshotter)
	cfg.RuntimeClass = strings.TrimSpace(cfg.RuntimeClass)
	if cfg.SocketPath == "" {
		return nil, errors.New("containerd socket path is required")
	}
	if cfg.Namespace == "" {
		return nil, errors.New("containerd namespace is required")
	}
	if cfg.Snapshotter == "" {
		cfg.Snapshotter = "overlayfs"
	}
	return &ContainerdSandboxRuntime{cfg: cfg}, nil
}

func (r *ContainerdSandboxRuntime) Kind() RuntimeKind { return RuntimeKindContainerd }

func (r *ContainerdSandboxRuntime) Prepare(_ context.Context, spec RuntimePrepareSpec) error {
	if spec.Attempt.BuildAttemptID == "" || spec.Attempt.ExecutionID == "" || spec.Attempt.Generation == 0 {
		return errors.New("invalid attempt identity for containerd runtime prepare")
	}
	if !spec.ReadOnlyRootFS {
		return errors.New("containerd build runtime requires read-only rootfs")
	}
	if !spec.DisableNetwork {
		return errors.New("containerd build runtime requires network disabled")
	}
	if spec.MemoryLimitMiB == 0 || spec.PidsLimit <= 0 || spec.CPUQuotaMicros <= 0 || spec.CPUPeriodMicros <= 0 {
		return errors.New("containerd build runtime requires positive memory, PID and CPU limits")
	}
	return nil
}

func (r *ContainerdSandboxRuntime) RunBuild(ctx context.Context, input Input) SandboxResult {
	identity := AttemptIdentity{ExecutionID: input.ExecutionID, BuildJobID: input.BuildJobID,
		BuildAttemptID: input.BuildAttemptID, Generation: input.Generation}
	if r == nil || r.cfg.Client == nil {
		return SandboxResult{InfrastructureErrorCode: "CONTAINERD_CLIENT_UNAVAILABLE",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}
	plan := input.Plan
	if plan.ImageReference == "" || plan.Executable == "" ||
		plan.WorkingDirectory != "/workspace" || !validResourcePolicy(plan.Resources) {
		return SandboxResult{ConfigurationErrorCode: "BUILD_PLAN_REQUIRED",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}
	if code := r.scratchQuotaError(input); code != "" {
		return SandboxResult{ConfigurationErrorCode: code,
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}
	if plan.Resources.PIDsLimit > math.MaxInt64 || plan.Resources.CPUQuotaMilli > uint64(math.MaxInt64/100) {
		return SandboxResult{ConfigurationErrorCode: "BUILD_RESOURCE_POLICY_INVALID",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}

	workspaceDir := strings.TrimSpace(input.WorkspacePath)
	if workspaceDir == "" && r.cfg.WorkspaceRoot != "" {
		wsID := input.WorkspaceID
		if wsID == "" {
			wsID = input.BuildAttemptID
		}
		workspaceDir = r.cfg.WorkspaceRoot + "/" + wsID
	}
	if workspaceDir == "" {
		return SandboxResult{ConfigurationErrorCode: "BUILD_WORKSPACE_PATH_MISSING",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}

	const cpuPeriodMicros int64 = 100000
	cpuQuotaMicros := int64(plan.Resources.CPUQuotaMilli * 100)
	if cpuQuotaMicros <= 0 {
		return SandboxResult{ConfigurationErrorCode: "BUILD_CPU_QUOTA_INVALID",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}
	prep := RuntimePrepareSpec{
		Attempt: identity, TargetProfile: input.Profile, ReadOnlyRootFS: true, DisableNetwork: true,
		MemoryLimitMiB: plan.Resources.MemoryLimitMiB, PidsLimit: int64(plan.Resources.PIDsLimit),
		CPUQuotaMicros: cpuQuotaMicros, CPUPeriodMicros: cpuPeriodMicros,
	}
	wallTimeout := time.Duration(plan.Resources.WallTimeLimitMs) * time.Millisecond
	buildCtx, cancel := context.WithTimeout(ctx, wallTimeout)
	defer cancel()
	result := r.RunBuildWithClient(buildCtx, r.cfg.Client, prep, input, plan.ImageReference, workspaceDir)
	if ctx.Err() == context.Canceled {
		result.Evidence.Reason = TerminationCancelled
		result.BuildTimeoutCode = ""
	} else if ctx.Err() == context.DeadlineExceeded {
		result.Evidence.Reason = TerminationParentDeadline
		result.BuildTimeoutCode = ""
	} else if buildCtx.Err() == context.DeadlineExceeded {
		result.Evidence.Reason = TerminationBuildTimeout
		if result.BuildTimeoutCode == "" {
			result.BuildTimeoutCode = "BUILD_WALL_TIMEOUT"
		}
	}
	return result
}

func (r *ContainerdSandboxRuntime) scratchQuotaError(input Input) string {
	if r == nil || !r.cfg.RequireScratchQuota {
		return ""
	}
	if !input.WorkspaceQuotaEnforced || input.WorkspaceQuotaLimitBytes == 0 || input.WorkspaceQgroupID == "" {
		return "BUILD_SCRATCH_QUOTA_UNENFORCED"
	}
	if input.WorkspaceQuotaUsageBytes > input.WorkspaceQuotaLimitBytes {
		return "BUILD_WORKSPACE_QUOTA_USAGE_INVALID"
	}
	if input.Plan.Resources.DiskLimitMiB == 0 ||
		input.Plan.Resources.DiskLimitMiB > ^uint64(0)/(1024*1024) {
		return "BUILD_RESOURCE_POLICY_INVALID"
	}
	maxDiskBytes := input.Plan.Resources.DiskLimitMiB * 1024 * 1024
	if input.WorkspaceQuotaLimitBytes > maxDiskBytes {
		return "BUILD_SCRATCH_QUOTA_EXCEEDS_PROFILE"
	}
	return ""
}

func (r *ContainerdSandboxRuntime) Cleanup(ctx context.Context, attempt AttemptIdentity) error {
	if r == nil || r.cfg.Client == nil {
		return errors.New("containerd client unavailable")
	}
	containerID, err := containerIDForAttempt(attempt)
	if err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	cleanCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if ensurer, ok := r.cfg.Client.(ContainerAbsentEnsurer); ok {
		return ensurer.EnsureContainerAbsent(cleanCtx, containerID)
	}
	killErr := r.cfg.Client.KillTask(cleanCtx, containerID)
	delErr := r.cfg.Client.DeleteContainer(cleanCtx, containerID)
	if delErr != nil {
		if killErr != nil {
			return errors.Join(killErr, delErr)
		}
		return delErr
	}
	return nil
}

// Config returns a copy of the resolved containerd configuration.
func (r *ContainerdSandboxRuntime) Config() ContainerdConfig {
	return r.cfg
}

// String returns a concise diagnostic description.
func (r *ContainerdSandboxRuntime) String() string {
	return fmt.Sprintf("containerd(ns=%s,snapshotter=%s,socket=%s)", r.cfg.Namespace, r.cfg.Snapshotter, r.cfg.SocketPath)
}
