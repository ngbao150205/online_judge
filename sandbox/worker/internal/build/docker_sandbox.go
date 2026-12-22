package build

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

var errDockerOutputLimit = errors.New("docker command output limit exceeded")

type DockerCommandOutput struct {
	Stdout []byte
	Stderr []byte
}

type DockerCommandExit struct {
	Code     int
	Evidence TerminationEvidence
}

type DockerProcess interface {
	Wait() (DockerCommandExit, error)
	Kill() error
}

// DockerCommandRunner is injectable so unit tests can exercise lifecycle and
// security decisions without requiring a Docker Engine.
type DockerCommandRunner interface {
	Run(context.Context, string, []string, []string, uint64) (DockerCommandOutput, error)
	Start(string, []string, []string, io.Writer, io.Writer) (DockerProcess, error)
}

type execDockerCommandRunner struct{}

func (execDockerCommandRunner) Run(ctx context.Context, executable string, args, env []string, outputLimit uint64) (DockerCommandOutput, error) {
	capture := newCommandCapture(outputLimit)
	cmd := exec.CommandContext(ctx, executable, args...)
	cmd.Env = append([]string(nil), env...)
	cmd.Stdout, cmd.Stderr = capture.writer(false), capture.writer(true)
	err := cmd.Run()
	output := capture.snapshot()
	if capture.overflowed() {
		return output, errDockerOutputLimit
	}
	return output, err
}

func (execDockerCommandRunner) Start(executable string, args, env []string, stdout, stderr io.Writer) (DockerProcess, error) {
	cmd := exec.Command(executable, args...)
	cmd.Env = append([]string(nil), env...)
	cmd.Stdout, cmd.Stderr = stdout, stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &execDockerProcess{cmd: cmd}, nil
}

type execDockerProcess struct {
	cmd  *exec.Cmd
	once sync.Once
	exit DockerCommandExit
	err  error
}

func (p *execDockerProcess) Wait() (DockerCommandExit, error) {
	p.once.Do(func() {
		waitErr := p.cmd.Wait()
		p.exit.Evidence.ProcessStarted = true
		p.exit.Evidence.ProcessExited = p.cmd.ProcessState != nil
		if state := p.cmd.ProcessState; state != nil {
			p.exit.Code = state.ExitCode()
			p.exit.Evidence.ExitCode = &p.exit.Code
			if status, ok := state.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				p.exit.Evidence.Signal = status.Signal().String()
			}
		}
		if waitErr != nil {
			var exitErr *exec.ExitError
			if !errors.As(waitErr, &exitErr) {
				p.exit.Evidence.WaitFailureCode = "DOCKER_CLI_WAIT_FAILED"
				p.err = waitErr
			}
		}
		pid := p.cmd.Process.Pid
		if err := signalProcessGroup(pid, syscall.SIGKILL); err != nil && !errors.Is(err, syscall.ESRCH) {
			p.exit.Evidence.CleanupFailureCode = "DOCKER_CLI_PROCESS_GROUP_KILL_FAILED"
		}
		p.exit.Evidence.ProcessGroupGone = waitForProcessGroupGone(pid, 2*time.Second, 10*time.Millisecond)
		p.exit.Evidence.TerminationObserved = p.exit.Evidence.ProcessExited && p.exit.Evidence.ProcessGroupGone && p.exit.Evidence.CleanupFailureCode == ""
		if !p.exit.Evidence.ProcessGroupGone && p.exit.Evidence.CleanupFailureCode == "" {
			p.exit.Evidence.CleanupFailureCode = "DOCKER_CLI_PROCESS_GROUP_REMAINS"
		}
	})
	return p.exit, p.err
}

func (p *execDockerProcess) Kill() error {
	if p.cmd.Process == nil {
		return nil
	}
	err := signalProcessGroup(p.cmd.Process.Pid, syscall.SIGKILL)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

type commandCapture struct {
	mu            sync.Mutex
	limit         uint64
	used          uint64
	stdout        []byte
	stderr        []byte
	stdoutDropped uint64
	stderrDropped uint64
	overflow      bool
}

type commandCaptureWriter struct {
	capture *commandCapture
	stderr  bool
}

func newCommandCapture(limit uint64) *commandCapture { return &commandCapture{limit: limit} }

func (c *commandCapture) writer(stderr bool) io.Writer {
	return commandCaptureWriter{capture: c, stderr: stderr}
}

func (w commandCaptureWriter) Write(p []byte) (int, error) {
	c := w.capture
	c.mu.Lock()
	defer c.mu.Unlock()
	remaining := uint64(0)
	if c.used < c.limit {
		remaining = c.limit - c.used
	}
	keep := uint64(len(p))
	if keep > remaining {
		keep = remaining
	}
	if keep > 0 {
		if w.stderr {
			c.stderr = append(c.stderr, p[:int(keep)]...)
		} else {
			c.stdout = append(c.stdout, p[:int(keep)]...)
		}
		c.used += keep
	}
	if keep != uint64(len(p)) {
		c.overflow = true
		if w.stderr {
			c.stderrDropped += uint64(len(p)) - keep
		} else {
			c.stdoutDropped += uint64(len(p)) - keep
		}
	}
	return len(p), nil
}

func (c *commandCapture) overflowed() bool { c.mu.Lock(); defer c.mu.Unlock(); return c.overflow }

func (c *commandCapture) snapshot() DockerCommandOutput {
	c.mu.Lock()
	defer c.mu.Unlock()
	return DockerCommandOutput{Stdout: append([]byte(nil), c.stdout...), Stderr: append([]byte(nil), c.stderr...)}
}

type ScratchWorkspace struct {
	// Path must be visible to the Docker daemon, not only to the Worker container.
	Path string
	// WorkerPath is the same workspace in the Worker mount namespace. It may
	// differ from Path when the host scratch directory is mounted elsewhere.
	WorkerPath          string
	OwnerIdentity       string
	AccessUID           uint32
	AccessGID           uint32
	QuotaEnforced       bool
	EffectiveLimitBytes uint64
	QgroupIdentity      string
	ObservedUsageBytes  uint64
}

type ScratchWorkspaceProvider interface {
	Acquire(context.Context, string, uint32, uint32, uint64) (ScratchWorkspace, error)
	Release(context.Context, ScratchWorkspace) error
}

type ScratchWorkspaceUsageProvider interface {
	ObservedUsage(context.Context, ScratchWorkspace) (uint64, error)
}

type ArtifactStager interface {
	Stage(context.Context, ScratchWorkspace, BuildPlan) (StagedArtifact, error)
}

type CumulativeCPUUsageSource interface {
	Available() error
	Usage(context.Context, string, int) (uint64, error)
}

type DockerSandboxConfig struct {
	DockerExecutable      string
	DockerEnvironment     []string
	ContainerUID          uint32
	ContainerGID          uint32
	PolicyRevision        string
	AppArmorProfile       string
	RequireAppArmor       bool
	CommandTimeout        time.Duration
	StopGracePeriod       time.Duration
	PollInterval          time.Duration
	TmpfsLimitMiB         uint64
	MaxControlOutputBytes uint64
}

type DockerSandbox struct {
	Config     DockerSandboxConfig
	Runner     DockerCommandRunner
	Toolchains *ToolchainRegistry
	Scratch    ScratchWorkspaceProvider
	Stager     ArtifactStager
	CPUUsage   CumulativeCPUUsageSource
}

func NewDockerSandbox(config DockerSandboxConfig, runner DockerCommandRunner, toolchains *ToolchainRegistry,
	scratch ScratchWorkspaceProvider, stager ArtifactStager, cpu CumulativeCPUUsageSource) (*DockerSandbox, error) {
	if config.DockerExecutable == "" || !filepath.IsAbs(config.DockerExecutable) || config.ContainerUID == 0 || config.ContainerGID == 0 ||
		config.PolicyRevision == "" || config.CommandTimeout <= 0 || config.StopGracePeriod < 0 || config.PollInterval <= 0 ||
		config.TmpfsLimitMiB == 0 || config.MaxControlOutputBytes == 0 {
		return nil, invalidConfiguration("DOCKER_SANDBOX_CONFIG_INVALID", nil)
	}
	if _, err := explicitDockerEnvironment(config.DockerEnvironment); err != nil {
		return nil, err
	}
	if runner == nil || toolchains == nil || scratch == nil || stager == nil || cpu == nil {
		return nil, invalidConfiguration("DOCKER_SANDBOX_DEPENDENCY_MISSING", nil)
	}
	if _, ok := scratch.(ScratchWorkspaceUsageProvider); !ok {
		return nil, invalidConfiguration("DOCKER_SCRATCH_USAGE_PROVIDER_MISSING", nil)
	}
	return &DockerSandbox{Config: config, Runner: runner, Toolchains: toolchains, Scratch: scratch, Stager: stager, CPUUsage: cpu}, nil
}

func (s *DockerSandbox) RunBuild(ctx context.Context, input Input) (result SandboxResult) {
	startedAt := time.Now()
	defer func() { result.Evidence.DurationNanos = time.Since(startedAt).Nanoseconds() }()
	result = SandboxResult{Evidence: TerminationEvidence{Reason: TerminationNotStarted}}
	if s == nil || s.Runner == nil || s.Toolchains == nil || s.Scratch == nil || s.Stager == nil || s.CPUUsage == nil {
		result.ConfigurationErrorCode = "DOCKER_SANDBOX_DEPENDENCY_MISSING"
		return result
	}
	if err := ctx.Err(); err != nil {
		result.Evidence.Reason = cancellationReason(ctx)
		return result
	}
	profile, err := s.Toolchains.Resolve(input.Plan.Key, input)
	if err != nil {
		result.ConfigurationErrorCode = inputErrorCode(err, "DOCKER_BUILD_PLAN_INVALID")
		return result
	}
	if err := s.Toolchains.ValidatePlan(input.Plan, profile, input); err != nil {
		result.ConfigurationErrorCode = inputErrorCode(err, "DOCKER_BUILD_PLAN_INVALID")
		return result
	}
	if input.Plan.SandboxPolicyRevision != s.Config.PolicyRevision {
		result.ConfigurationErrorCode = "DOCKER_SANDBOX_POLICY_REVISION_MISMATCH"
		return result
	}
	if err := s.CPUUsage.Available(); err != nil {
		result.ConfigurationErrorCode = "DOCKER_CGROUP_V2_CPU_UNAVAILABLE"
		return result
	}
	if !validResourcePolicy(input.Plan.Resources) {
		result.ConfigurationErrorCode = "DOCKER_RESOURCE_POLICY_INVALID"
		return result
	}
	identity := fmt.Sprintf("build:%s:%s:%d", input.ExecutionID, input.BuildAttemptID, input.Generation)
	name := containerName(identity)
	planDigest := buildPlanDigest(input.Plan)
	labels := containerLabels(input, profile, identity, planDigest)
	evidence := ContainerEvidence{RuntimeIdentity: identity, ContainerName: name}
	result.ContainerEvidence = evidence
	result.Evidence.Attempt = AttemptIdentity{ExecutionID: input.ExecutionID, BuildJobID: input.BuildJobID,
		BuildAttemptID: input.BuildAttemptID, Generation: input.Generation}

	appArmor, err := s.resolveAppArmor(ctx)
	if err != nil {
		var inputErr *InputError
		if errors.As(err, &inputErr) {
			result.ConfigurationErrorCode = inputErr.Code
		} else {
			result.InfrastructureErrorCode = "DOCKER_DAEMON_UNAVAILABLE"
		}
		return result
	}
	if output, err := s.run(ctx, []string{"image", "inspect", "--format={{json .RepoDigests}}", input.Plan.ImageReference}, s.Config.MaxControlOutputBytes); err != nil {
		result.InfrastructureErrorCode = "DOCKER_IMAGE_INSPECT_FAILED"
		return result
	} else if !containsString(parseStringArray(output.Stdout), input.Plan.ImageReference) {
		result.ConfigurationErrorCode = "DOCKER_IMAGE_DIGEST_MISMATCH"
		return result
	}

	requestedDisk := input.Plan.Resources.DiskLimitMiB * 1024 * 1024
	workspace, err := s.Scratch.Acquire(ctx, identity, s.Config.ContainerUID, s.Config.ContainerGID, requestedDisk)
	if err != nil {
		result.InfrastructureErrorCode = "DOCKER_SCRATCH_ACQUIRE_FAILED"
		return result
	}
	evidence.ScratchQuotaEnforced = workspace.QuotaEnforced
	evidence.ScratchLimitBytes = workspace.EffectiveLimitBytes
	evidence.ScratchWorkspaceID = workspace.OwnerIdentity
	evidence.ScratchQgroupID = workspace.QgroupIdentity
	evidence.ScratchUsageBytes = workspace.ObservedUsageBytes
	result.ContainerEvidence = evidence
	usageProvider, usageProviderOK := s.Scratch.(ScratchWorkspaceUsageProvider)
	if !usageProviderOK {
		result.ConfigurationErrorCode = "DOCKER_SCRATCH_USAGE_PROVIDER_MISSING"
		return result
	}
	observedUsage, usageErr := usageProvider.ObservedUsage(ctx, workspace)
	if usageErr != nil {
		result.InfrastructureErrorCode = "DOCKER_SCRATCH_QUOTA_UNVERIFIABLE"
		result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
		return result
	}
	workspace.ObservedUsageBytes = observedUsage
	evidence.ScratchUsageBytes = workspace.ObservedUsageBytes
	result.ContainerEvidence = evidence
	if workspace.OwnerIdentity != identity || workspace.AccessUID != s.Config.ContainerUID || workspace.AccessGID != s.Config.ContainerGID ||
		!workspace.QuotaEnforced || workspace.EffectiveLimitBytes == 0 || workspace.EffectiveLimitBytes > requestedDisk ||
		workspace.QgroupIdentity == "" || workspace.ObservedUsageBytes > workspace.EffectiveLimitBytes {
		result.ConfigurationErrorCode = "DOCKER_SCRATCH_QUOTA_UNENFORCED"
		if err := s.Scratch.Release(context.Background(), workspace); err == nil {
			result.ContainerEvidence.ScratchReleased = true
		} else {
			result.InfrastructureErrorCode = "DOCKER_SCRATCH_CLEANUP_FAILED"
			result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
		}
		return result
	}
	workerPath := workspace.WorkerPath
	if workerPath == "" {
		workerPath = workspace.Path
	}
	if err := validateDockerHostScratchPath(workspace.Path); err != nil {
		result.ConfigurationErrorCode = "DOCKER_SCRATCH_PATH_INVALID"
		if releaseErr := s.Scratch.Release(context.Background(), workspace); releaseErr == nil {
			result.ContainerEvidence.ScratchReleased = true
		} else {
			result.InfrastructureErrorCode = "DOCKER_SCRATCH_CLEANUP_FAILED"
		}
		return result
	}
	if err := validateScratchPath(workerPath); err != nil {
		result.ConfigurationErrorCode = "DOCKER_SCRATCH_WORKER_PATH_INVALID"
		if releaseErr := s.Scratch.Release(context.Background(), workspace); releaseErr == nil {
			result.ContainerEvidence.ScratchReleased = true
		} else {
			result.InfrastructureErrorCode = "DOCKER_SCRATCH_CLEANUP_FAILED"
		}
		return result
	}
	if err := writeBuildSource(workerPath, input.Plan.SourceFilename, input.Source); err != nil {
		result.InfrastructureErrorCode = "DOCKER_SOURCE_WRITE_FAILED"
		if releaseErr := s.Scratch.Release(context.Background(), workspace); releaseErr == nil {
			result.ContainerEvidence.ScratchReleased = true
		} else {
			result.ContainerEvidence.CleanupFailureCode = "DOCKER_SCRATCH_CLEANUP_FAILED"
		}
		return result
	}

	container, created, err := s.ensureContainer(ctx, name, labels, input, workspace, appArmor)
	evidence = result.ContainerEvidence
	evidence.ContainerID = container.ID
	evidence.Created = created
	evidence.IdentityVerified = err == nil && container.ID != ""
	evidence.Running = container.State.Running
	result.ContainerEvidence = evidence
	if err != nil {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_CREATE_OR_INSPECT_FAILED"
		if container.ID != "" && !container.State.Running && verifyContainerIdentity(container, name, labels, input.Plan) == nil {
			result.ContainerEvidence.TerminationVerified = true
			if cleanupErr := s.removeAndRelease(context.Background(), name, container, labels, input.Plan, workspace, &result.ContainerEvidence); cleanupErr != nil {
				result.InfrastructureErrorCode = "DOCKER_CONTAINER_CLEANUP_FAILED"
			}
		}
		return result
	}
	if err := verifyContainerSecurity(container, input.Plan, workspace, s.Config); err != nil {
		result.ConfigurationErrorCode = inputErrorCode(err, "DOCKER_CONTAINER_SECURITY_MISMATCH")
		if container.State.Running {
			if stopErr := s.stopAndVerify(context.Background(), name, &container); stopErr != nil {
				result.InfrastructureErrorCode = "DOCKER_CONTAINER_TERMINATION_UNVERIFIED"
				result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
				return result
			}
		}
		result.ContainerEvidence.TerminationVerified = !container.State.Dead && (container.State.Status == "exited" || container.State.Status == "created")
		if result.ContainerEvidence.TerminationVerified {
			if cleanupErr := s.removeAndRelease(context.Background(), name, container, labels, input.Plan, workspace, &result.ContainerEvidence); cleanupErr != nil {
				result.InfrastructureErrorCode = "DOCKER_CONTAINER_CLEANUP_FAILED"
			}
		}
		return result
	}

	if container.State.Status == "exited" {
		return s.reconcileExited(ctx, input, profile, workspace, container, result)
	}
	if container.State.Dead || container.State.Status == "dead" {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_STATE_UNRESOLVED"
		result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
		return result
	}
	if container.State.Paused {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_STATE_UNSUPPORTED"
		return result
	}
	if container.State.Status != "created" && container.State.Status != "running" {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_STATE_UNSUPPORTED"
		return result
	}
	result.ContainerEvidence.Started = container.State.Running
	startArgs := []string{"start", "--attach", name}
	if container.State.Running {
		startArgs = []string{"attach", "--no-stdin", name}
	}
	capture := newBoundedOutput(input.Plan.Resources.OutputLimitBytes)
	process, err := s.Runner.Start(s.Config.DockerExecutable, startArgs, mustDockerEnvironment(s.Config.DockerEnvironment),
		capture.writer(false), capture.writer(true))
	if err != nil {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_START_FAILED"
		latest, inspectErr := s.inspectContainer(context.Background(), name)
		if inspectErr != nil {
			result.InfrastructureErrorCode = "DOCKER_CONTAINER_START_STATE_UNRESOLVED"
			result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
			return result
		}
		if verifyErr := verifyContainerIdentity(latest, name, labels, input.Plan); verifyErr != nil {
			result.InfrastructureErrorCode = "DOCKER_CONTAINER_START_IDENTITY_MISMATCH"
			return result
		}
		if latest.State.Running {
			if stopErr := s.stopAndVerify(context.Background(), name, &latest); stopErr != nil {
				result.InfrastructureErrorCode = "DOCKER_CONTAINER_TERMINATION_UNVERIFIED"
				result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
				return result
			}
		}
		if !latest.State.Dead && (latest.State.Status == "created" || latest.State.Status == "exited") {
			result.ContainerEvidence.TerminationVerified = true
			if cleanupErr := s.removeAndRelease(context.Background(), name, latest, labels, input.Plan, workspace, &result.ContainerEvidence); cleanupErr != nil {
				result.InfrastructureErrorCode = "DOCKER_CONTAINER_CLEANUP_FAILED"
			}
		}
		return result
	}
	result.ContainerEvidence.Started = true
	result.ContainerEvidence.Running = true
	processResult := make(chan dockerWaitResult, 1)
	go func() {
		exit, waitErr := process.Wait()
		processResult <- dockerWaitResult{exit: exit, err: waitErr}
	}()
	terminationReason, failureCode, cpuUsage, inspect, waitResult := s.monitorBuild(ctx, input, name, process, capture, processResult)
	result.Evidence = waitResult.exit.Evidence
	result.Evidence.Attempt = AttemptIdentity{ExecutionID: input.ExecutionID, BuildJobID: input.BuildJobID,
		BuildAttemptID: input.BuildAttemptID, Generation: input.Generation}
	result.Evidence.Reason = terminationReason
	result.ContainerEvidence.CPUTimeMs = cpuUsage
	result.ContainerEvidence.Running = inspect.State.Running
	result.ContainerEvidence.TerminationVerified = !inspect.State.Running && inspect.State.Status != "created"
	result.ContainerEvidence.ContainerID = inspect.ID
	result.ContainerEvidence.IdentityVerified = true
	result.Output = capture.snapshot()
	if waitResult.err != nil {
		failureCode = "DOCKER_ATTACH_WAIT_FAILED"
	}
	if inspect.State.OOMKilled {
		failureCode = "DOCKER_CONTAINER_OOM"
	}
	if capture.overflowed() {
		failureCode = "DOCKER_OUTPUT_LIMIT_EXCEEDED"
	}
	if terminationReason == TerminationBuildTimeout && (failureCode == "BUILD_WALL_TIMEOUT" || failureCode == "BUILD_CPU_TIME_LIMIT_EXCEEDED") {
		result.BuildTimeoutCode = failureCode
	} else if failureCode != "" {
		result.InfrastructureErrorCode = failureCode
	}
	if terminationReason == TerminationCancelled || terminationReason == TerminationParentDeadline {
		// Keep cancellation as a disposition; cleanup is still mandatory.
	}
	if result.ContainerEvidence.TerminationVerified {
		if result.InfrastructureErrorCode == "" && result.ConfigurationErrorCode == "" && terminationReason == TerminationNormalExit &&
			inspect.State.ExitCode == 0 && !capture.overflowed() {
			artifact, stageErr := s.Stager.Stage(ctx, workspace, input.Plan)
			if stageErr != nil {
				result.InfrastructureErrorCode = "BUILD_ARTIFACT_STAGING_FAILED"
				if artifact != nil {
					_ = artifact.Close()
				}
			} else if err := validateStagedArtifact(artifact, input.Plan); err != nil {
				result.InfrastructureErrorCode = "BUILD_STAGED_ARTIFACT_INVALID"
				if artifact != nil {
					_ = artifact.Close()
				}
			} else {
				result.StagedArtifact = artifact
			}
		} else if terminationReason == TerminationNormalExit && inspect.State.ExitCode != 0 && containsInt(input.Plan.SourceRejectionExitCodes, inspect.State.ExitCode) {
			result.CompilerRejected = true
		}
		if cleanupErr := s.removeAndRelease(context.Background(), name, inspect, labels, input.Plan, workspace, &result.ContainerEvidence); cleanupErr != nil {
			result.InfrastructureErrorCode = "DOCKER_CONTAINER_CLEANUP_FAILED"
			if result.StagedArtifact != nil {
				_ = result.StagedArtifact.Close()
				result.StagedArtifact = nil
			}
		}
	} else {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_TERMINATION_UNVERIFIED"
		result.ContainerEvidence.CleanupFailureCode = result.InfrastructureErrorCode
	}
	return result
}

type dockerWaitResult struct {
	exit DockerCommandExit
	err  error
}

type boundedOutput struct {
	mu            sync.Mutex
	limit         uint64
	used          uint64
	stdout        []byte
	stderr        []byte
	dropped       uint64
	stdoutDropped uint64
	stderrDropped uint64
	over          chan struct{}
	once          sync.Once
}

type boundedOutputWriter struct {
	capture *boundedOutput
	stderr  bool
}

func newBoundedOutput(limit uint64) *boundedOutput {
	return &boundedOutput{limit: limit, over: make(chan struct{})}
}
func (b *boundedOutput) writer(stderr bool) io.Writer {
	return boundedOutputWriter{capture: b, stderr: stderr}
}

func (w boundedOutputWriter) Write(p []byte) (int, error) {
	b := w.capture
	b.mu.Lock()
	defer b.mu.Unlock()
	remaining := uint64(0)
	if b.used < b.limit {
		remaining = b.limit - b.used
	}
	keep := uint64(len(p))
	if keep > remaining {
		keep = remaining
	}
	if keep > 0 {
		if w.stderr {
			b.stderr = append(b.stderr, p[:int(keep)]...)
		} else {
			b.stdout = append(b.stdout, p[:int(keep)]...)
		}
		b.used += keep
	}
	if keep != uint64(len(p)) {
		dropped := uint64(len(p)) - keep
		b.dropped += dropped
		if w.stderr {
			b.stderrDropped += dropped
		} else {
			b.stdoutDropped += dropped
		}
		b.once.Do(func() { close(b.over) })
	}
	// Drain pipes so the Docker CLI cannot block while the monitor kills the
	// container. The overflow channel causes immediate container cancellation.
	return len(p), nil
}

func (b *boundedOutput) overflowed() bool {
	select {
	case <-b.over:
		return true
	default:
		return false
	}
}

func (b *boundedOutput) snapshot() ProcessOutput {
	b.mu.Lock()
	defer b.mu.Unlock()
	return ProcessOutput{Stdout: append([]byte(nil), b.stdout...), Stderr: append([]byte(nil), b.stderr...),
		StdoutTruncated: b.stdoutDropped > 0, StderrTruncated: b.stderrDropped > 0,
		BytesDropped: b.dropped}
}

type CgroupV2CPUUsageSource struct {
	Root     string
	ProcRoot string
	mu       sync.Mutex
	paths    map[string]string
}

func NewCgroupV2CPUUsageSource() *CgroupV2CPUUsageSource {
	return &CgroupV2CPUUsageSource{Root: "/sys/fs/cgroup", ProcRoot: "/proc", paths: make(map[string]string)}
}

func (c *CgroupV2CPUUsageSource) Available() error {
	if runtime.GOOS != "linux" {
		return errors.New("trusted cgroup v2 CPU accounting requires Linux")
	}
	root := c.Root
	if root == "" {
		root = "/sys/fs/cgroup"
	}
	data, err := os.ReadFile(filepath.Join(root, "cgroup.controllers"))
	if err != nil || !bytes.Contains(data, []byte("cpu")) {
		return errors.New("cgroup v2 CPU controller is unavailable")
	}
	return nil
}

func (c *CgroupV2CPUUsageSource) Usage(_ context.Context, containerID string, pid int) (uint64, error) {
	if len(containerID) != 64 {
		return 0, errors.New("container identity is empty")
	}
	if _, err := hex.DecodeString(containerID); err != nil {
		return 0, errors.New("container identity is not a Docker ID")
	}
	c.mu.Lock()
	cached := c.paths[containerID]
	c.mu.Unlock()
	if cached == "" && pid > 0 {
		procRoot := c.ProcRoot
		if procRoot == "" {
			procRoot = "/proc"
		}
		data, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup"))
		if err != nil {
			return 0, err
		}
		for _, line := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(line, "0::") {
				root := c.Root
				if root == "" {
					root = "/sys/fs/cgroup"
				}
				membership := strings.TrimPrefix(strings.TrimPrefix(line, "0::"), "/")
				if membership == "" {
					break // Namespace-root membership is not per-container CPU evidence.
				}
				if !cgroupPathMatchesContainer(membership, containerID) {
					return 0, errors.New("process cgroup does not identify the requested Docker container")
				}
				candidate := filepath.Join(root, filepath.Clean(membership))
				cleanRoot, _ := filepath.Abs(root)
				cleanCandidate, _ := filepath.Abs(candidate)
				if cleanCandidate != cleanRoot && !strings.HasPrefix(cleanCandidate, cleanRoot+string(os.PathSeparator)) {
					return 0, errors.New("cgroup path escaped configured root")
				}
				cached = candidate
				c.mu.Lock()
				c.paths[containerID] = cached
				c.mu.Unlock()
				break
			}
		}
	}
	if cached == "" {
		cached = c.findContainerCgroup(containerID)
	}
	if cached == "" {
		return 0, errors.New("container cgroup path unavailable")
	}
	data, err := os.ReadFile(filepath.Join(cached, "cpu.stat"))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "usage_usec" {
			value, err := strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				return 0, err
			}
			if value > math.MaxUint64-999 {
				return 0, errors.New("cpu usage cannot be represented in milliseconds")
			}
			return (value + 999) / 1000, nil
		}
	}
	return 0, errors.New("cgroup cpu.stat omitted usage_usec")
}

func (c *CgroupV2CPUUsageSource) findContainerCgroup(containerID string) string {
	root := c.Root
	if root == "" {
		root = "/sys/fs/cgroup"
	}
	candidates := []string{filepath.Join(root, "docker", containerID), filepath.Join(root, "system.slice", "docker-"+containerID+".scope")}
	for _, candidate := range candidates {
		if info, err := os.Stat(filepath.Join(candidate, "cpu.stat")); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

func cgroupPathMatchesContainer(membership, containerID string) bool {
	for _, component := range strings.Split(filepath.Clean(membership), string(os.PathSeparator)) {
		if component == containerID || component == "docker-"+containerID || component == "docker-"+containerID+".scope" {
			return true
		}
	}
	return false
}

type dockerInspect struct {
	ID     string `json:"Id"`
	Image  string `json:"Image"`
	Name   string `json:"Name"`
	Config struct {
		Image  string            `json:"Image"`
		User   string            `json:"User"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	State struct {
		Status    string `json:"Status"`
		Running   bool   `json:"Running"`
		Paused    bool   `json:"Paused"`
		Dead      bool   `json:"Dead"`
		OOMKilled bool   `json:"OOMKilled"`
		ExitCode  int    `json:"ExitCode"`
		Pid       int    `json:"Pid"`
	} `json:"State"`
	HostConfig struct {
		Privileged   bool              `json:"Privileged"`
		Memory       int64             `json:"Memory"`
		MemorySwap   int64             `json:"MemorySwap"`
		NanoCPUs     int64             `json:"NanoCpus"`
		PidsLimit    int64             `json:"PidsLimit"`
		ReadonlyRoot bool              `json:"ReadonlyRootfs"`
		NetworkMode  string            `json:"NetworkMode"`
		CapDrop      []string          `json:"CapDrop"`
		CapAdd       []string          `json:"CapAdd"`
		Devices      []json.RawMessage `json:"Devices"`
		PidMode      string            `json:"PidMode"`
		IpcMode      string            `json:"IpcMode"`
		SecurityOpt  []string          `json:"SecurityOpt"`
		Tmpfs        map[string]string `json:"Tmpfs"`
		LogConfig    dockerLogConfig   `json:"LogConfig"`
	} `json:"HostConfig"`
	Mounts []struct {
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	} `json:"Mounts"`
}

type dockerLogConfig struct {
	Type   string            `json:"Type"`
	Config map[string]string `json:"Config"`
}

func (s *DockerSandbox) ensureContainer(ctx context.Context, name string, labels map[string]string, input Input,
	workspace ScratchWorkspace, appArmor string) (dockerInspect, bool, error) {
	container, err := s.inspectContainer(ctx, name)
	if err == nil {
		if err := verifyContainerIdentity(container, name, labels, input.Plan); err != nil {
			return container, false, err
		}
		return container, false, nil
	}
	if !isContainerNotFound(err) {
		return dockerInspect{}, false, err
	}
	args := s.createArgs(name, labels, input.Plan, workspace, appArmor)
	_, createErr := s.run(ctx, args, s.Config.MaxControlOutputBytes)
	if createErr != nil {
		if !isNameConflict(createErr) {
			return dockerInspect{}, false, createErr
		}
		container, err = s.inspectContainer(ctx, name)
		if err != nil {
			return dockerInspect{}, false, err
		}
		if err := verifyContainerIdentity(container, name, labels, input.Plan); err != nil {
			return container, false, err
		}
		return container, false, nil
	}
	container, err = s.inspectContainer(ctx, name)
	if err != nil {
		return dockerInspect{}, true, err
	}
	if err := verifyContainerIdentity(container, name, labels, input.Plan); err != nil {
		return container, true, err
	}
	return container, true, nil
}

func (s *DockerSandbox) createArgs(name string, labels map[string]string, plan BuildPlan, workspace ScratchWorkspace, appArmor string) []string {
	resources := plan.Resources
	args := []string{"create", "--name", name}
	labelKeys := make([]string, 0, len(labels))
	for key := range labels {
		labelKeys = append(labelKeys, key)
	}
	sortStrings(labelKeys)
	for _, key := range labelKeys {
		args = append(args, "--label", key+"="+labels[key])
	}
	args = append(args, "--user", strconv.FormatUint(uint64(s.Config.ContainerUID), 10)+":"+strconv.FormatUint(uint64(s.Config.ContainerGID), 10),
		"--read-only", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--memory", fmt.Sprintf("%dm", resources.MemoryLimitMiB), "--memory-swap", fmt.Sprintf("%dm", resources.MemorySwapLimitMiB),
		"--cpus", strconv.FormatFloat(float64(resources.CPUQuotaMilli)/1000, 'f', 3, 64),
		"--pids-limit", strconv.FormatUint(resources.PIDsLimit, 10),
		"--mount", "type=bind,src="+workspace.Path+",dst=/workspace,rw",
		"--workdir", plan.WorkingDirectory,
		"--tmpfs", fmt.Sprintf("/tmp:rw,noexec,nosuid,nodev,size=%dm", s.Config.TmpfsLimitMiB),
		"--shm-size", "16m", "--log-driver", "local", "--log-opt", "max-file=1",
		"--log-opt", "max-size="+strconv.FormatUint((resources.OutputLimitBytes+1023)/1024, 10)+"k")
	for _, env := range plan.Environment {
		args = append(args, "--env", env)
	}
	if appArmor != "" {
		args = append(args, "--security-opt", "apparmor="+appArmor)
	}
	args = append(args, plan.ImageReference, plan.Executable)
	args = append(args, plan.Arguments...)
	return args
}

func (s *DockerSandbox) createLabels(input Input, profile ToolchainProfile, identity, planDigest string) map[string]string {
	return map[string]string{
		"com.judge.runtime-identity":        identity,
		"com.judge.execution-id":            input.ExecutionID,
		"com.judge.build-attempt-id":        input.BuildAttemptID,
		"com.judge.generation":              strconv.FormatUint(input.Generation, 10),
		"com.judge.image-digest":            input.Plan.ImageDigest,
		"com.judge.profile-revision":        profile.ProfileRevision,
		"com.judge.plan-digest":             planDigest,
		"com.judge.sandbox-policy-revision": s.Config.PolicyRevision,
	}
}

func (s *DockerSandbox) inspectContainer(ctx context.Context, name string) (dockerInspect, error) {
	output, err := s.run(ctx, []string{"container", "inspect", "--type=container", "--format={{json .}}", name}, s.Config.MaxControlOutputBytes)
	if err != nil {
		return dockerInspect{}, err
	}
	var inspected dockerInspect
	if err := json.Unmarshal(output.Stdout, &inspected); err != nil || inspected.ID == "" {
		return dockerInspect{}, errors.New("invalid docker inspect response")
	}
	return inspected, nil
}

func (s *DockerSandbox) run(ctx context.Context, args []string, maxOutput uint64) (DockerCommandOutput, error) {
	if _, err := explicitDockerEnvironment(s.Config.DockerEnvironment); err != nil {
		return DockerCommandOutput{}, err
	}
	commandCtx, cancel := context.WithTimeout(ctx, s.Config.CommandTimeout)
	defer cancel()
	return s.Runner.Run(commandCtx, s.Config.DockerExecutable, append([]string(nil), args...), mustDockerEnvironment(s.Config.DockerEnvironment), maxOutput)
}

func (s *DockerSandbox) resolveAppArmor(ctx context.Context) (string, error) {
	output, err := s.run(ctx, []string{"info", "--format={{json .SecurityOptions}}"}, s.Config.MaxControlOutputBytes)
	if err != nil {
		return "", err
	}
	options := parseStringArray(output.Stdout)
	hasAppArmor := false
	hasSeccomp := false
	for _, option := range options {
		lower := strings.ToLower(option)
		if strings.Contains(lower, "apparmor") {
			hasAppArmor = true
		}
		if strings.Contains(lower, "seccomp") && !strings.Contains(lower, "unconfined") {
			hasSeccomp = true
		}
	}
	if !hasSeccomp {
		return "", invalidConfiguration("DOCKER_DEFAULT_SECCOMP_UNAVAILABLE", nil)
	}
	if s.Config.RequireAppArmor && !hasAppArmor {
		return "", invalidConfiguration("DOCKER_APPARMOR_REQUIRED_UNAVAILABLE", nil)
	}
	if s.Config.AppArmorProfile != "" && !hasAppArmor {
		return "", invalidConfiguration("DOCKER_APPARMOR_PROFILE_UNAVAILABLE", nil)
	}
	return s.Config.AppArmorProfile, nil
}

func (s *DockerSandbox) monitorBuild(ctx context.Context, input Input, name string, process DockerProcess, capture *boundedOutput,
	processResult <-chan dockerWaitResult) (TerminationReason, string, uint64, dockerInspect, dockerWaitResult) {
	wallTimeout := time.Duration(input.Plan.Resources.WallTimeLimitMs) * time.Millisecond
	wallDeadline := time.Now().Add(wallTimeout)
	if input.DeadlineAt.Before(wallDeadline) {
		wallDeadline = input.DeadlineAt
	}
	wallTimer := time.NewTimer(time.Until(wallDeadline))
	defer wallTimer.Stop()
	ticker := time.NewTicker(s.Config.PollInterval)
	defer ticker.Stop()
	var lastUsage uint64
	var current dockerInspect
	var wait dockerWaitResult
	var reason TerminationReason
	var failure string
	finished := false
	for !finished {
		select {
		case wait = <-processResult:
			finished = true
		case <-ctx.Done():
			reason = cancellationReason(ctx)
			finished = true
		case <-wallTimer.C:
			if !time.Now().Before(input.DeadlineAt) {
				reason = TerminationParentDeadline
			} else {
				reason = TerminationBuildTimeout
				failure = "BUILD_WALL_TIMEOUT"
			}
			finished = true
		case <-capture.over:
			reason = TerminationNormalExit
			failure = "DOCKER_OUTPUT_LIMIT_EXCEEDED"
			finished = true
		case <-ticker.C:
			inspect, err := s.inspectContainer(ctx, name)
			if err != nil {
				failure = "DOCKER_CONTAINER_INSPECT_FAILED"
				finished = true
				break
			}
			current = inspect
			if inspect.State.OOMKilled {
				failure = "DOCKER_CONTAINER_OOM"
				finished = true
				break
			}
			if inspect.State.Pid > 0 {
				usage, err := s.CPUUsage.Usage(ctx, inspect.ID, inspect.State.Pid)
				if err != nil {
					failure = "DOCKER_CPU_USAGE_UNAVAILABLE"
					finished = true
					break
				}
				if usage < lastUsage {
					failure = "DOCKER_CPU_USAGE_NON_MONOTONIC"
					finished = true
					break
				}
				lastUsage = usage
				if usage >= input.Plan.Resources.CPUTimeLimitMs {
					reason = TerminationBuildTimeout
					failure = "BUILD_CPU_TIME_LIMIT_EXCEEDED"
					finished = true
				}
			} else if inspect.State.Running {
				failure = "DOCKER_CPU_ACCOUNTING_IDENTITY_UNAVAILABLE"
				finished = true
			}
		}
	}
	if reason == TerminationBuildTimeout || reason == TerminationCancelled || reason == TerminationParentDeadline || failure != "" {
		stopErr := s.stopAndVerify(context.Background(), name, &current)
		if stopErr != nil {
			failure = "DOCKER_CONTAINER_TERMINATION_UNVERIFIED"
		}
		if wait.exit.Evidence.ProcessStarted == false {
			select {
			case wait = <-processResult:
			case <-time.After(s.Config.CommandTimeout):
				if err := process.Kill(); err != nil && failure == "" {
					failure = "DOCKER_ATTACH_KILL_FAILED"
				}
				select {
				case wait = <-processResult:
				case <-time.After(s.Config.CommandTimeout):
					if failure == "" {
						failure = "DOCKER_ATTACH_TERMINATION_UNVERIFIED"
					}
				}
			}
		}
	} else if reason == "" {
		reason = TerminationNormalExit
	}
	final, inspectErr := s.inspectContainer(context.Background(), name)
	if inspectErr != nil {
		if failure == "" {
			failure = "DOCKER_FINAL_INSPECT_FAILED"
		}
		current.State.Running = true // Unknown is unresolved; never infer termination from an empty inspect.
		return reason, failure, lastUsage, current, wait
	}
	current = final
	if final.State.Running {
		if err := s.stopAndVerify(context.Background(), name, &current); err != nil {
			failure = "DOCKER_CONTAINER_TERMINATION_UNVERIFIED"
		} else {
			final, inspectErr = s.inspectContainer(context.Background(), name)
			if inspectErr != nil {
				failure = "DOCKER_FINAL_INSPECT_FAILED"
				current.State.Running = true
				return reason, failure, lastUsage, current, wait
			}
			current = final
		}
	}
	if final.State.Pid > 0 || final.ID != "" {
		usage, err := s.CPUUsage.Usage(context.Background(), final.ID, final.State.Pid)
		if err != nil {
			if failure == "" {
				failure = "DOCKER_CPU_USAGE_UNAVAILABLE"
			}
		} else if usage < lastUsage {
			if failure == "" {
				failure = "DOCKER_CPU_USAGE_NON_MONOTONIC"
			}
		} else {
			lastUsage = usage
			if usage >= input.Plan.Resources.CPUTimeLimitMs && failure == "" {
				reason, failure = TerminationBuildTimeout, "BUILD_CPU_TIME_LIMIT_EXCEEDED"
			}
		}
	}
	if final.State.OOMKilled && failure == "" {
		failure = "DOCKER_CONTAINER_OOM"
	}
	if !final.State.Running && reason == "" {
		reason = TerminationNormalExit
	}
	return reason, failure, lastUsage, final, wait
}

func (s *DockerSandbox) stopAndVerify(ctx context.Context, name string, current *dockerInspect) error {
	_, stopErr := s.run(ctx, []string{"stop", "--time", strconv.FormatInt(int64(s.Config.StopGracePeriod.Seconds()), 10), name}, s.Config.MaxControlOutputBytes)
	inspect, inspectErr := s.inspectContainer(ctx, name)
	if inspectErr != nil {
		return inspectErr
	}
	*current = inspect
	if !inspect.State.Running && !inspect.State.Dead && (inspect.State.Status == "exited" || inspect.State.Status == "created") {
		return nil
	}
	_, killErr := s.run(ctx, []string{"kill", name}, s.Config.MaxControlOutputBytes)
	inspect, inspectErr = s.inspectContainer(ctx, name)
	if inspectErr != nil {
		return inspectErr
	}
	*current = inspect
	if inspect.State.Running || inspect.State.Dead || inspect.State.Status != "exited" {
		return errors.New("container remains running")
	}
	if killErr != nil && stopErr != nil {
		return errors.Join(stopErr, killErr)
	}
	return nil
}

func (s *DockerSandbox) reconcileExited(ctx context.Context, input Input, profile ToolchainProfile, workspace ScratchWorkspace,
	container dockerInspect, result SandboxResult) SandboxResult {
	if !container.State.Running {
		result.ContainerEvidence.TerminationVerified = true
	}
	usage, cpuErr := s.CPUUsage.Usage(ctx, container.ID, container.State.Pid)
	if cpuErr != nil {
		result.InfrastructureErrorCode = "DOCKER_CPU_USAGE_UNAVAILABLE"
	} else {
		result.ContainerEvidence.CPUTimeMs = usage
		if usage >= input.Plan.Resources.CPUTimeLimitMs {
			result.BuildTimeoutCode = "BUILD_CPU_TIME_LIMIT_EXCEEDED"
			result.Evidence.Reason = TerminationBuildTimeout
		}
	}
	if container.State.OOMKilled {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_OOM"
	} else if cpuErr == nil && result.BuildTimeoutCode == "" {
		output, err := s.run(ctx, []string{"logs", "--tail", "all", container.ID}, input.Plan.Resources.OutputLimitBytes)
		if err != nil {
			result.InfrastructureErrorCode = "DOCKER_CONTAINER_LOGS_FAILED"
		} else {
			result.Output = ProcessOutput{Stdout: output.Stdout, Stderr: output.Stderr}
			if container.State.ExitCode == 0 {
				artifact, stageErr := s.Stager.Stage(ctx, workspace, input.Plan)
				if stageErr != nil {
					result.InfrastructureErrorCode = "BUILD_ARTIFACT_STAGING_FAILED"
					if artifact != nil {
						_ = artifact.Close()
					}
				} else if err := validateStagedArtifact(artifact, input.Plan); err != nil {
					result.InfrastructureErrorCode = "BUILD_STAGED_ARTIFACT_INVALID"
					if artifact != nil {
						_ = artifact.Close()
					}
				} else {
					result.StagedArtifact = artifact
				}
			} else if containsInt(input.Plan.SourceRejectionExitCodes, container.State.ExitCode) {
				result.CompilerRejected = true
			} else {
				result.InfrastructureErrorCode = "DOCKER_CONTAINER_EXIT_NONZERO"
			}
		}
	}
	result.Evidence.ProcessStarted = true
	result.Evidence.ProcessExited = true
	result.Evidence.ProcessGroupGone = true
	result.Evidence.TerminationObserved = true
	if result.BuildTimeoutCode == "" {
		result.Evidence.Reason = TerminationNormalExit
	}
	code := container.State.ExitCode
	result.Evidence.ExitCode = &code
	if cleanupErr := s.removeAndRelease(context.Background(), containerName(result.ContainerEvidence.RuntimeIdentity), container,
		containerLabels(input, profile, result.ContainerEvidence.RuntimeIdentity, buildPlanDigest(input.Plan)), input.Plan, workspace, &result.ContainerEvidence); cleanupErr != nil {
		result.InfrastructureErrorCode = "DOCKER_CONTAINER_CLEANUP_FAILED"
		if result.StagedArtifact != nil {
			_ = result.StagedArtifact.Close()
			result.StagedArtifact = nil
		}
	}
	return result
}

func (s *DockerSandbox) removeAndRelease(ctx context.Context, name string, container dockerInspect, expectedLabels map[string]string, plan BuildPlan, workspace ScratchWorkspace, evidence *ContainerEvidence) error {
	latest, err := s.inspectContainer(ctx, name)
	if err != nil {
		evidence.CleanupFailureCode = "DOCKER_REMOVE_INSPECT_FAILED"
		return err
	}
	if err := verifyContainerIdentity(latest, name, expectedLabels, plan); err != nil {
		evidence.CleanupFailureCode = "DOCKER_REMOVE_IDENTITY_MISMATCH"
		return err
	}
	if latest.State.Running || latest.State.Dead || (latest.State.Status != "exited" && latest.State.Status != "created") {
		evidence.CleanupFailureCode = "DOCKER_REMOVE_WHILE_RUNNING_REJECTED"
		return errors.New("refusing to remove a container without verified stopped state")
	}
	evidence.TerminationVerified = true
	if usageProvider, ok := s.Scratch.(ScratchWorkspaceUsageProvider); ok {
		usage, usageErr := usageProvider.ObservedUsage(ctx, workspace)
		if usageErr != nil {
			evidence.CleanupFailureCode = "DOCKER_SCRATCH_USAGE_UNAVAILABLE"
			return usageErr
		}
		evidence.ScratchUsageBytes = usage
	}
	if _, err := s.run(ctx, []string{"rm", name}, s.Config.MaxControlOutputBytes); err != nil {
		evidence.CleanupFailureCode = "DOCKER_CONTAINER_REMOVE_FAILED"
		return err
	}
	evidence.Removed = true
	if err := s.Scratch.Release(ctx, workspace); err != nil {
		evidence.CleanupFailureCode = "DOCKER_SCRATCH_CLEANUP_FAILED"
		return err
	}
	evidence.ScratchReleased = true
	return nil
}

func (s *DockerSandbox) verifyImage(ctx context.Context, imageReference string) error {
	output, err := s.run(ctx, []string{"image", "inspect", "--format={{json .RepoDigests}}", imageReference}, s.Config.MaxControlOutputBytes)
	if err != nil {
		return err
	}
	if !containsString(parseStringArray(output.Stdout), imageReference) {
		return errors.New("pinned digest not present in local RepoDigests")
	}
	return nil
}

func (s *DockerSandbox) resolveAppArmorConfig(ctx context.Context) (string, error) {
	return s.resolveAppArmor(ctx)
}

func verifyContainerIdentity(container dockerInspect, expectedName string, labels map[string]string, plan BuildPlan) error {
	if container.ID == "" || container.Config.Image != plan.ImageReference {
		return errors.New("container image or ID mismatch")
	}
	if strings.TrimPrefix(container.Name, "/") != expectedName {
		return errors.New("container name mismatch")
	}
	for key, value := range labels {
		if container.Config.Labels[key] != value {
			return errors.New("container labels mismatch")
		}
	}
	if expectedName == "" {
		return errors.New("container name missing")
	}
	return nil
}

func verifyContainerSecurity(container dockerInspect, plan BuildPlan, workspace ScratchWorkspace, config DockerSandboxConfig) error {
	resources := plan.Resources
	if !container.HostConfig.ReadonlyRoot || container.HostConfig.NetworkMode != "none" ||
		container.HostConfig.Memory != int64(resources.MemoryLimitMiB*1024*1024) ||
		container.HostConfig.MemorySwap != int64(resources.MemorySwapLimitMiB*1024*1024) ||
		container.HostConfig.NanoCPUs != int64(resources.CPUQuotaMilli*1_000_000) ||
		container.HostConfig.PidsLimit != int64(resources.PIDsLimit) || container.HostConfig.Privileged || !containsString(container.HostConfig.CapDrop, "ALL") ||
		container.Config.User != strconv.FormatUint(uint64(config.ContainerUID), 10)+":"+strconv.FormatUint(uint64(config.ContainerGID), 10) ||
		!containsString(container.HostConfig.SecurityOpt, "no-new-privileges:true") ||
		container.HostConfig.PidMode == "host" || container.HostConfig.IpcMode == "host" || len(container.HostConfig.CapAdd) != 0 || len(container.HostConfig.Devices) != 0 ||
		container.HostConfig.LogConfig.Type != "local" || container.HostConfig.LogConfig.Config["max-file"] != "1" ||
		container.HostConfig.LogConfig.Config["max-size"] != strconv.FormatUint((resources.OutputLimitBytes+1023)/1024, 10)+"k" {
		return invalidConfiguration("DOCKER_CONTAINER_SECURITY_MISMATCH", nil)
	}
	foundWorkspace := false
	for _, mount := range container.Mounts {
		if mount.Destination == "/workspace" && mount.Source == workspace.Path && mount.RW {
			foundWorkspace = true
		}
		if strings.Contains(mount.Source, "docker.sock") {
			return invalidConfiguration("DOCKER_SOCKET_MOUNT_REJECTED", nil)
		}
	}
	if !foundWorkspace || len(container.Mounts) != 1 {
		return invalidConfiguration("DOCKER_WORKSPACE_MOUNT_MISMATCH", nil)
	}
	for _, option := range container.HostConfig.SecurityOpt {
		if option != "no-new-privileges:true" && !(config.AppArmorProfile != "" && option == "apparmor="+config.AppArmorProfile) {
			return invalidConfiguration("DOCKER_SECURITY_OPTION_UNAPPROVED", nil)
		}
	}
	tmpfs := strings.ToLower(container.HostConfig.Tmpfs["/tmp"])
	if !strings.Contains(tmpfs, "noexec") || !strings.Contains(tmpfs, "nosuid") || !strings.Contains(tmpfs, "nodev") ||
		!strings.Contains(tmpfs, "size="+strconv.FormatUint(config.TmpfsLimitMiB, 10)+"m") {
		return invalidConfiguration("DOCKER_TMPFS_POLICY_MISSING", nil)
	}
	if config.AppArmorProfile != "" && !containsString(container.HostConfig.SecurityOpt, "apparmor="+config.AppArmorProfile) {
		return invalidConfiguration("DOCKER_APPARMOR_PROFILE_MISMATCH", nil)
	}
	return nil
}

func validateScratchPath(value string) error {
	if !filepath.IsAbs(value) || strings.ContainsAny(value, ",\x00\r\n") {
		return errors.New("scratch path is not a safe absolute path")
	}
	info, err := os.Lstat(value)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("scratch root is not a physical directory")
	}
	return nil
}

func validateDockerHostScratchPath(value string) error {
	if !filepath.IsAbs(value) || filepath.Clean(value) != value || strings.ContainsAny(value, ",\x00\r\n") {
		return errors.New("Docker host scratch path is not a safe absolute path")
	}
	return nil
}

func writeBuildSource(workspace, filename string, source []byte) error {
	if !safeFilename(filename) || len(source) == 0 {
		return errors.New("invalid canonical source")
	}
	root, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return err
	}
	path := filepath.Join(root, filename)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0444)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			return verifyExistingSource(path, source)
		}
		return err
	}
	if n, err := file.Write(source); err != nil {
		_ = file.Close()
		return err
	} else if n != len(source) {
		_ = file.Close()
		return io.ErrShortWrite
	}
	return file.Close()
}

func verifyExistingSource(path string, expected []byte) error {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || uint64(info.Size()) != uint64(len(expected)) {
		return errors.New("existing source file does not match immutable snapshot")
	}
	actual, err := io.ReadAll(io.LimitReader(file, int64(len(expected))+1))
	if err != nil {
		return err
	}
	if !bytes.Equal(actual, expected) {
		return errors.New("existing source file does not match immutable snapshot")
	}
	return nil
}

func explicitDockerEnvironment(configured []string) ([]string, error) {
	if len(configured) == 0 {
		return []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/nonexistent", "DOCKER_CONFIG=/nonexistent"}, nil
	}
	allowed := map[string]bool{"PATH": true, "HOME": true, "DOCKER_CONFIG": true, "DOCKER_HOST": true}
	seen := map[string]bool{}
	for _, pair := range configured {
		key, value, ok := strings.Cut(pair, "=")
		if !ok || !allowed[key] || value == "" || seen[key] || strings.ContainsAny(value, "\x00\r\n") {
			return nil, invalidConfiguration("DOCKER_ENVIRONMENT_INVALID", nil)
		}
		if key == "DOCKER_HOST" && !strings.HasPrefix(value, "unix:///") {
			return nil, invalidConfiguration("DOCKER_REMOTE_HOST_REJECTED", nil)
		}
		if key == "DOCKER_CONFIG" && value != "/nonexistent" {
			return nil, invalidConfiguration("DOCKER_CONTEXT_CONFIG_REJECTED", nil)
		}
		seen[key] = true
	}
	return append([]string(nil), configured...), nil
}

func mustDockerEnvironment(configured []string) []string {
	env, _ := explicitDockerEnvironment(configured)
	return env
}

func containerName(identity string) string {
	digest := sha256.Sum256([]byte(identity))
	return "judge-build-" + hex.EncodeToString(digest[:12])
}

func buildPlanDigest(plan BuildPlan) string {
	encoded, _ := json.Marshal(plan)
	digest := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(digest[:])
}

func containerLabels(input Input, profile ToolchainProfile, identity, planDigest string) map[string]string {
	return map[string]string{
		"com.judge.runtime-identity": identity, "com.judge.execution-id": input.ExecutionID,
		"com.judge.build-attempt-id": input.BuildAttemptID, "com.judge.generation": strconv.FormatUint(input.Generation, 10),
		"com.judge.image-digest": input.Plan.ImageDigest, "com.judge.profile-revision": profile.ProfileRevision,
		"com.judge.plan-digest": planDigest, "com.judge.sandbox-policy-revision": input.Plan.SandboxPolicyRevision,
	}
}

func parseStringArray(value []byte) []string {
	var result []string
	_ = json.Unmarshal(value, &result)
	return result
}

func isContainerNotFound(err error) bool {
	if err == nil {
		return false
	}
	message := strings.ToLower(err.Error())
	return strings.Contains(message, "no such object") || strings.Contains(message, "no such container") || strings.Contains(message, "not found")
}
func isNameConflict(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "already in use")
}

func inputErrorCode(err error, fallback string) string {
	var inputErr *InputError
	if errors.As(err, &inputErr) && inputErr.Code != "" {
		return inputErr.Code
	}
	return fallback
}

func validateStagedArtifact(artifact StagedArtifact, plan BuildPlan) error {
	if artifact == nil {
		return errors.New("artifact stager returned nil")
	}
	meta := artifact.Metadata()
	if meta.Kind != plan.Artifact.Kind || meta.SizeBytes == 0 || meta.SizeBytes > plan.Resources.ArtifactLimitBytes ||
		meta.Platform != plan.Key.Platform || meta.ABIProfile != plan.ABIProfile ||
		meta.ToolchainDigest != plan.ImageDigest || meta.RuntimeDigest != plan.RuntimeDigest {
		return errors.New("staged artifact metadata mismatch")
	}
	if _, err := parseDigest(meta.SHA256); err != nil {
		return err
	}
	return nil
}

func containsString(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}
func containsInt(values []int, target int) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}
func sortStrings(values []string) { // deterministic label ordering without an extra abstraction.
	for i := 0; i < len(values); i++ {
		for j := i + 1; j < len(values); j++ {
			if values[j] < values[i] {
				values[i], values[j] = values[j], values[i]
			}
		}
	}
}

var _ BuildSandbox = (*DockerSandbox)(nil)
