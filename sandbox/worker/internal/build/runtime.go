package build

import (
	"context"
	"errors"
	"fmt"
	"strings"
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
	SocketPath     string
	Namespace      string
	Snapshotter    string
	RuntimeClass   string
	Client         ContainerdClient
	ImageRef       string
	WorkspaceRoot  string
	MemoryLimitMiB uint64
	PidsLimit      int64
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
	if spec.MemoryLimitMiB == 0 {
		return errors.New("containerd build runtime requires positive memory limit")
	}
	return nil
}

func (r *ContainerdSandboxRuntime) RunBuild(ctx context.Context, input Input) SandboxResult {
	if r.cfg.Client == nil {
		return SandboxResult{
			InfrastructureErrorCode: "CONTAINERD_RUNTIME_NOT_IMPLEMENTED",
			Evidence: TerminationEvidence{
				Attempt: AttemptIdentity{
					ExecutionID:    input.ExecutionID,
					BuildJobID:     input.BuildJobID,
					BuildAttemptID: input.BuildAttemptID,
					Generation:     input.Generation,
				},
			},
		}
	}

	memMiB := r.cfg.MemoryLimitMiB
	if memMiB == 0 {
		memMiB = 512
	}
	prep := RuntimePrepareSpec{
		Attempt: AttemptIdentity{
			ExecutionID:    input.ExecutionID,
			BuildJobID:     input.BuildJobID,
			BuildAttemptID: input.BuildAttemptID,
			Generation:     input.Generation,
		},
		TargetProfile:  input.Profile,
		ReadOnlyRootFS: true,
		DisableNetwork: true,
		MemoryLimitMiB: memMiB,
		PidsLimit:      r.cfg.PidsLimit,
	}

	workspaceDir := strings.TrimSpace(input.WorkspacePath)
	if workspaceDir == "" && r.cfg.WorkspaceRoot != "" {
		wsID := input.WorkspaceID
		if wsID == "" {
			wsID = input.BuildAttemptID
		}
		workspaceDir = r.cfg.WorkspaceRoot + "/" + wsID
	}
	imageRef := strings.TrimSpace(input.Plan.ImageReference)
	if imageRef == "" {
		imageRef = strings.TrimSpace(r.cfg.ImageRef)
	}
	if imageRef == "" {
		return SandboxResult{
			InfrastructureErrorCode: "CONTAINERD_IMAGE_REFERENCE_MISSING",
			Evidence:                TerminationEvidence{Attempt: prep.Attempt},
		}
	}
	return r.RunBuildWithClient(ctx, r.cfg.Client, prep, input, imageRef, workspaceDir)
}

func (r *ContainerdSandboxRuntime) Cleanup(_ context.Context, attempt AttemptIdentity) error {
	if attempt.BuildAttemptID == "" {
		return errors.New("build attempt id is required for cleanup")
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
