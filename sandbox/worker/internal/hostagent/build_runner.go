package hostagent

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"kltn-worker/internal/build"
)

// BuildRunnerConfig configures the Host Agent containerd build runner and the
// trusted strategy/toolchain catalog used to create immutable BuildPlans.
type BuildRunnerConfig struct {
	SocketPath          string
	Namespace           string
	TargetPlatform      string
	Snapshotter         string
	RuntimeClass        string
	WorkspaceRoot       string
	RequireScratchQuota bool
	ToolchainProfiles   []build.ToolchainProfile
	HostMaxResources    build.ResourcePolicy
	// Client allows injecting a fake ContainerdClient in tests.
	// When nil, NewNativeContainerdClient is used (Linux only).
	Client build.ContainerdClient
}

// BuildRunner is the Host Agent adapter: all execution must pass through the
// BuildExecutor before the containerd sandbox can receive a BuildPlan.
type BuildRunner struct {
	runtime  *build.ContainerdSandboxRuntime
	executor build.BuildExecutor
}

// NewBuildRunner initializes a BuildRunner backed by containerd. If no trusted
// toolchain profiles are supplied, execution remains fail-closed: BuildExecutor
// rejects every RunBuild before any image or container operation.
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
		client, err = build.NewNativeContainerdClientForPlatform(ctx, socketPath, namespace, cfg.TargetPlatform)
		if err != nil {
			return nil, fmt.Errorf("init containerd client: %w", err)
		}
	}

	rt, err := build.NewContainerdSandboxRuntime(build.ContainerdConfig{
		SocketPath:          socketPath,
		Namespace:           namespace,
		Snapshotter:         strings.TrimSpace(cfg.Snapshotter),
		RuntimeClass:        strings.TrimSpace(cfg.RuntimeClass),
		WorkspaceRoot:       strings.TrimSpace(cfg.WorkspaceRoot),
		RequireScratchQuota: cfg.RequireScratchQuota,
		Client:              client,
	})
	if err != nil {
		return nil, fmt.Errorf("init containerd sandbox runtime: %w", err)
	}

	strategies, err := build.NewDefaultStrategyRegistry()
	if err != nil {
		return nil, fmt.Errorf("init build strategy registry: %w", err)
	}
	var toolchains *build.ToolchainRegistry
	if len(cfg.ToolchainProfiles) > 0 {
		toolchains, err = build.NewToolchainRegistryForPlatform(cfg.ToolchainProfiles, cfg.HostMaxResources, cfg.TargetPlatform)
		if err != nil {
			return nil, fmt.Errorf("init trusted toolchain registry: %w", err)
		}
	}

	return &BuildRunner{
		runtime: rt,
		executor: build.BuildExecutor{
			Sandbox: rt, Toolchains: toolchains, Strategies: strategies,
		},
	}, nil
}

// RunBuild always resolves and validates the immutable BuildPlan through
// BuildExecutor. The runtime is never called directly with backend fields.
func (r *BuildRunner) RunBuild(ctx context.Context, input build.Input) build.SandboxResult {
	if r == nil || r.runtime == nil {
		return build.SandboxResult{ConfigurationErrorCode: "BUILD_RUNNER_UNAVAILABLE",
			Evidence: build.TerminationEvidence{Reason: build.TerminationNotStarted}}
	}
	result := r.executor.ExecuteInput(ctx, input)
	response := build.SandboxResult{
		Evidence: result.Evidence, Output: result.Diagnostics,
		ContainerEvidence: result.ContainerEvidence, StagedArtifact: result.StagedArtifact,
	}
	switch result.FailureKind {
	case build.FailureConfigurationError:
		response.ConfigurationErrorCode = result.FailureCode
	case build.FailureSystemError:
		response.InfrastructureErrorCode = result.FailureCode
	case build.FailureBuildTimeout:
		response.BuildTimeoutCode = result.FailureCode
	case build.FailureCompileError:
		response.CompilerRejected = true
	}
	if result.Disposition == build.DispositionFailed && response.ConfigurationErrorCode == "" &&
		response.InfrastructureErrorCode == "" && response.BuildTimeoutCode == "" && !response.CompilerRejected {
		response.InfrastructureErrorCode = "BUILD_EXECUTION_FAILED"
	}
	return response
}

// EnsureContainerAbsent delegates recovery container cleanup and absence verification.
func (r *BuildRunner) EnsureContainerAbsent(ctx context.Context, containerID string) error {
	if r == nil || r.runtime == nil {
		return errors.New("build runner unavailable")
	}
	return r.runtime.EnsureContainerAbsent(ctx, containerID)
}
