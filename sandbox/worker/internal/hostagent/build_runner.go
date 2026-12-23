package hostagent

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"kltn-worker/internal/build"
)

// BuildRunnerConfig configures the Host Agent containerd build runner.
type BuildRunnerConfig struct {
	SocketPath     string
	Namespace      string
	Snapshotter    string
	RuntimeClass   string
	ImageRef       string
	WorkspaceRoot  string
	MemoryLimitMiB uint64
	PidsLimit      int64
	// Client allows injecting a fake ContainerdClient in tests.
	// When nil, NewNativeContainerdClient is used (Linux only).
	Client build.ContainerdClient
}

// BuildRunner executes privileged containerd builds on behalf of Host Agent.
type BuildRunner struct {
	runtime *build.ContainerdSandboxRuntime
}

// NewBuildRunner initializes a BuildRunner backed by containerd.
func NewBuildRunner(ctx context.Context, cfg BuildRunnerConfig) (*BuildRunner, error) {
	socketPath := strings.TrimSpace(cfg.SocketPath)
	if socketPath == "" {
		socketPath = "/run/containerd/containerd.sock"
	}
	namespace := strings.TrimSpace(cfg.Namespace)
	if namespace == "" {
		namespace = "kltn-build"
	}

	client := cfg.Client
	if client == nil {
		var err error
		client, err = build.NewNativeContainerdClient(ctx, socketPath, namespace)
		if err != nil {
			return nil, fmt.Errorf("init containerd client: %w", err)
		}
	}

	rt, err := build.NewContainerdSandboxRuntime(build.ContainerdConfig{
		SocketPath:     socketPath,
		Namespace:      namespace,
		Snapshotter:    strings.TrimSpace(cfg.Snapshotter),
		RuntimeClass:   strings.TrimSpace(cfg.RuntimeClass),
		ImageRef:       strings.TrimSpace(cfg.ImageRef),
		WorkspaceRoot:  strings.TrimSpace(cfg.WorkspaceRoot),
		MemoryLimitMiB: cfg.MemoryLimitMiB,
		PidsLimit:      cfg.PidsLimit,
		Client:         client,
	})
	if err != nil {
		return nil, fmt.Errorf("init containerd sandbox runtime: %w", err)
	}

	return &BuildRunner{runtime: rt}, nil
}

// RunBuild delegates execution to the underlying ContainerdSandboxRuntime.
func (r *BuildRunner) RunBuild(ctx context.Context, input build.Input) build.SandboxResult {
	return r.runtime.RunBuild(ctx, input)
}

// EnsureContainerAbsent delegates recovery container cleanup and absence verification.
func (r *BuildRunner) EnsureContainerAbsent(ctx context.Context, containerID string) error {
	if r == nil || r.runtime == nil {
		return errors.New("build runner unavailable")
	}
	return r.runtime.EnsureContainerAbsent(ctx, containerID)
}
