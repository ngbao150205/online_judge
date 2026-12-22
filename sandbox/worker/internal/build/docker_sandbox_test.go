package build

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeDockerRunner struct {
	mu             sync.Mutex
	input          Input
	profile        ToolchainProfile
	workspace      ScratchWorkspace
	container      dockerInspect
	exists         bool
	commands       [][]string
	fail           map[string]error
	logOutput      []byte
	digestMismatch bool
	createStatus   string
	startErr       error
	startOutput    []byte
	startCommands  [][]string
}

func (f *fakeDockerRunner) Run(_ context.Context, _ string, args, _ []string, limit uint64) (DockerCommandOutput, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.commands = append(f.commands, append([]string(nil), args...))
	if len(args) == 0 {
		return DockerCommandOutput{}, errors.New("empty docker command")
	}
	if err := f.fail[args[0]]; err != nil {
		return DockerCommandOutput{}, err
	}
	switch args[0] {
	case "info":
		return DockerCommandOutput{Stdout: []byte(`[
			"name=seccomp,profile=builtin"
		]`)}, nil
	case "image":
		digests := []string{f.input.Plan.ImageReference}
		if f.digestMismatch {
			digests = []string{"registry.example.test/judge/other@sha256:" + strings.Repeat("1", 64)}
		}
		encoded, _ := json.Marshal(digests)
		return DockerCommandOutput{Stdout: encoded}, nil
	case "container":
		if !f.exists {
			return DockerCommandOutput{}, errors.New("Error: No such object: " + args[len(args)-1])
		}
		encoded, _ := json.Marshal(f.container)
		return DockerCommandOutput{Stdout: encoded}, nil
	case "create":
		f.exists = true
		status := f.createStatus
		if status == "" {
			status = "exited"
		}
		f.container = expectedDockerInspect(f.input, f.profile, f.workspace, status, 0)
		f.container.State.Running = status == "running"
		if f.container.State.Running {
			f.container.State.Pid = 123
		}
		return DockerCommandOutput{Stdout: []byte("container-id")}, nil
	case "stop", "kill":
		f.container.State.Status, f.container.State.Running, f.container.State.Pid = "exited", false, 0
		f.container.State.ExitCode = 137
		return DockerCommandOutput{}, nil
	case "logs":
		if uint64(len(f.logOutput)) > limit {
			return DockerCommandOutput{}, errDockerOutputLimit
		}
		return DockerCommandOutput{Stdout: append([]byte(nil), f.logOutput...)}, nil
	case "rm":
		f.exists = false
		return DockerCommandOutput{}, nil
	default:
		return DockerCommandOutput{}, errors.New("unexpected docker command: " + args[0])
	}
}

func (f *fakeDockerRunner) Start(_ string, args []string, _ []string, stdout, stderr io.Writer) (DockerProcess, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.startCommands = append(f.startCommands, append([]string(nil), args...))
	if f.startErr != nil {
		return nil, f.startErr
	}
	f.container.State.Status, f.container.State.Running, f.container.State.Pid = "running", true, 123
	return &fakeDockerProcess{runner: f, output: append([]byte(nil), f.startOutput...), stdout: stdout, stderr: stderr}, nil
}

type fakeDockerProcess struct {
	runner         *fakeDockerRunner
	output         []byte
	stdout, stderr io.Writer
}

func (p *fakeDockerProcess) Wait() (DockerCommandExit, error) {
	_, _ = p.stdout.Write(p.output)
	p.runner.mu.Lock()
	p.runner.container.State.Status, p.runner.container.State.Running, p.runner.container.State.Pid = "exited", false, 0
	p.runner.mu.Unlock()
	code := 0
	return DockerCommandExit{Code: code, Evidence: TerminationEvidence{ProcessStarted: true, ProcessExited: true,
		ProcessGroupGone: true, TerminationObserved: true, ExitCode: &code}}, nil
}
func (p *fakeDockerProcess) Kill() error {
	p.runner.mu.Lock()
	defer p.runner.mu.Unlock()
	p.runner.container.State.Status, p.runner.container.State.Running, p.runner.container.State.Pid = "exited", false, 0
	return nil
}

type fakeScratchProvider struct {
	workspace  ScratchWorkspace
	released   int
	releaseErr error
}

func (f *fakeScratchProvider) Acquire(_ context.Context, identity string, uid, gid uint32, bytes uint64) (ScratchWorkspace, error) {
	if f.workspace.OwnerIdentity == "" {
		f.workspace.OwnerIdentity = identity
	}
	f.workspace.AccessUID, f.workspace.AccessGID = uid, gid
	if f.workspace.EffectiveLimitBytes == 0 {
		f.workspace.EffectiveLimitBytes = bytes
	}
	return f.workspace, nil
}
func (f *fakeScratchProvider) Release(context.Context, ScratchWorkspace) error {
	f.released++
	return f.releaseErr
}
func (f *fakeScratchProvider) ObservedUsage(_ context.Context, workspace ScratchWorkspace) (uint64, error) {
	return workspace.ObservedUsageBytes, nil
}

type fakeCPUUsage struct {
	available error
	usage     uint64
}

func (f fakeCPUUsage) Available() error                                   { return f.available }
func (f fakeCPUUsage) Usage(context.Context, string, int) (uint64, error) { return f.usage, nil }

type fakeArtifact struct {
	data     []byte
	metadata StagedArtifactMetadata
	reader   *bytes.Reader
}

func (f *fakeArtifact) Read(p []byte) (int, error) {
	if f.reader == nil {
		f.reader = bytes.NewReader(f.data)
	}
	return f.reader.Read(p)
}
func (f *fakeArtifact) Close() error                     { return nil }
func (f *fakeArtifact) Metadata() StagedArtifactMetadata { return f.metadata }

type fakeArtifactStager struct {
	artifact StagedArtifact
	err      error
	calls    int
}

func (f *fakeArtifactStager) Stage(context.Context, ScratchWorkspace, BuildPlan) (StagedArtifact, error) {
	f.calls++
	return f.artifact, f.err
}

func dockerSandboxFixture(t *testing.T, exitCode int) (*DockerSandbox, *fakeDockerRunner, *fakeScratchProvider, *fakeArtifactStager, Input) {
	t.Helper()
	raw := validBackendInput(t, "cpp")
	input, err := ValidateBuildInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	executor := testBuildExecutor(t, &fakeSandbox{})
	strategy, err := executor.Strategies.Resolve(input.Language, input.Profile)
	if err != nil {
		t.Fatal(err)
	}
	profile, err := executor.Toolchains.Resolve(ToolchainKey{Language: input.Language, Profile: input.Profile,
		Platform: input.Artifact.Platform, ToolchainVersion: strategy.ToolchainVersion()}, input)
	if err != nil {
		t.Fatal(err)
	}
	input.Plan, err = strategy.CreatePlan(profile, input)
	if err != nil {
		t.Fatal(err)
	}
	workspacePath := t.TempDir()
	identity := "build:" + input.ExecutionID + ":" + input.BuildAttemptID + ":7"
	workspace := ScratchWorkspace{Path: "/srv/judge-build-scratch/attempt-7", WorkerPath: workspacePath, OwnerIdentity: identity, QuotaEnforced: true,
		EffectiveLimitBytes: input.Plan.Resources.DiskLimitMiB * 1024 * 1024, QgroupIdentity: "0/42", ObservedUsageBytes: 128}
	digest := "sha256:" + strings.Repeat("0", 64)
	artifact := &fakeArtifact{data: []byte("binary"), metadata: StagedArtifactMetadata{Kind: input.Plan.Artifact.Kind,
		SizeBytes: 6, SHA256: digest, Platform: input.Plan.Key.Platform, ABIProfile: input.Plan.ABIProfile,
		ToolchainDigest: input.Plan.ImageDigest, RuntimeDigest: input.Plan.RuntimeDigest}}
	stager := &fakeArtifactStager{artifact: artifact}
	runner := &fakeDockerRunner{input: input, profile: profile, workspace: workspace, fail: map[string]error{}, logOutput: []byte("build output")}
	runner.container = expectedDockerInspect(input, profile, workspace, "exited", exitCode)
	scratch := &fakeScratchProvider{workspace: workspace}
	sandbox, err := NewDockerSandbox(DockerSandboxConfig{DockerExecutable: "/usr/bin/docker", ContainerUID: 1000, ContainerGID: 1000,
		PolicyRevision: input.PolicyVersion, CommandTimeout: time.Second, StopGracePeriod: time.Second, PollInterval: time.Millisecond,
		TmpfsLimitMiB: 16, MaxControlOutputBytes: 1 << 20}, runner, executor.Toolchains, scratch, stager, fakeCPUUsage{})
	if err != nil {
		t.Fatal(err)
	}
	return sandbox, runner, scratch, stager, input
}

func expectedDockerInspect(input Input, profile ToolchainProfile, workspace ScratchWorkspace, status string, exitCode int) dockerInspect {
	identity := "build:" + input.ExecutionID + ":" + input.BuildAttemptID + ":7"
	container := dockerInspect{ID: "container-id", Image: input.Plan.ImageDigest, Name: "/" + containerName(identity)}
	container.Config.Image = input.Plan.ImageReference
	container.Config.User = "1000:1000"
	container.Config.Labels = containerLabels(input, profile, identity, buildPlanDigest(input.Plan))
	container.State.Status = status
	container.State.ExitCode = exitCode
	container.HostConfig.Memory = int64(input.Plan.Resources.MemoryLimitMiB * 1024 * 1024)
	container.HostConfig.MemorySwap = int64(input.Plan.Resources.MemorySwapLimitMiB * 1024 * 1024)
	container.HostConfig.NanoCPUs = int64(input.Plan.Resources.CPUQuotaMilli * 1_000_000)
	container.HostConfig.PidsLimit = int64(input.Plan.Resources.PIDsLimit)
	container.HostConfig.ReadonlyRoot = true
	container.HostConfig.NetworkMode = "none"
	container.HostConfig.CapDrop = []string{"ALL"}
	container.HostConfig.SecurityOpt = []string{"no-new-privileges:true"}
	container.HostConfig.Tmpfs = map[string]string{"/tmp": "rw,noexec,nosuid,nodev,size=16m"}
	container.HostConfig.LogConfig = dockerLogConfig{Type: "local", Config: map[string]string{"max-file": "1",
		"max-size": strconv.FormatUint((input.Plan.Resources.OutputLimitBytes+1023)/1024, 10) + "k"}}
	container.Mounts = []struct {
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	}{{
		Source: workspace.Path, Destination: "/workspace", RW: true}}
	return container
}

func TestDockerSandboxReconcilesMatchingExitedContainerAndStages(t *testing.T) {
	sandbox, runner, scratch, stager, input := dockerSandboxFixture(t, 0)
	runner.exists = true // replay finds the existing attempt-scoped container.
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 0)
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode != "" || result.ConfigurationErrorCode != "" || !result.CompilerRejected && result.Evidence.ExitCode != nil && *result.Evidence.ExitCode != 0 {
		t.Fatalf("unexpected result: %+v", result)
	}
	if stager.calls != 1 || scratch.released != 1 || !result.ContainerEvidence.Removed || !result.ContainerEvidence.ScratchReleased {
		t.Fatalf("artifact/cleanup handoff incomplete: result=%+v stage=%d release=%d", result, stager.calls, scratch.released)
	}
	for _, command := range runner.commands {
		if len(command) > 0 && command[0] == "create" {
			t.Fatal("replay created a duplicate container")
		}
	}
}

func TestDockerSandboxCreatesDeterministicSecureContainer(t *testing.T) {
	sandbox, runner, scratch, _, _ := dockerSandboxFixture(t, 0)
	result := sandbox.RunBuild(context.Background(), runner.input)
	if result.InfrastructureErrorCode != "" || result.ContainerEvidence.RuntimeIdentity == "" {
		t.Fatalf("build failed: %+v", result)
	}
	if want := "build:" + runner.input.ExecutionID + ":" + runner.input.BuildAttemptID + ":7"; result.ContainerEvidence.RuntimeIdentity != want {
		t.Fatalf("runtime identity omitted execution/attempt/generation: got %q, want %q", result.ContainerEvidence.RuntimeIdentity, want)
	}
	if result.ContainerEvidence.ScratchWorkspaceID != result.ContainerEvidence.RuntimeIdentity ||
		result.ContainerEvidence.ScratchQgroupID != scratch.workspace.QgroupIdentity ||
		result.ContainerEvidence.ScratchUsageBytes != scratch.workspace.ObservedUsageBytes {
		t.Fatalf("scratch accounting evidence incomplete: %+v", result.ContainerEvidence)
	}
	var create []string
	for _, command := range runner.commands {
		if len(command) > 0 && command[0] == "create" {
			create = command
			break
		}
	}
	if len(create) == 0 {
		t.Fatal("container create command not observed")
	}
	joined := strings.Join(create, " ")
	for _, required := range []string{"--user 1000:1000", "--read-only", "--network none", "--cap-drop ALL", "--pids-limit 64", "--memory-swap 256m", "--log-driver local"} {
		if !strings.Contains(joined, required) {
			t.Errorf("create args missing %q: %v", required, create)
		}
	}
	if strings.Contains(joined, "sh -c") || strings.Contains(joined, "docker.sock") {
		t.Fatalf("unsafe command construction: %v", create)
	}
	if got, want := containerName("build:"+runner.input.ExecutionID+":"+runner.input.BuildAttemptID+":7"), result.ContainerEvidence.ContainerName; got != want {
		t.Fatalf("name not deterministic: %q != %q", want, got)
	}
}

func TestDockerSandboxStartsCreatedContainerAndCapturesBoundedOutput(t *testing.T) {
	sandbox, runner, _, _, input := dockerSandboxFixture(t, 0)
	runner.createStatus = "created"
	runner.startOutput = []byte("compiler output")
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode != "" || string(result.Output.Stdout) != "compiler output" {
		t.Fatalf("created container execution failed: %+v", result)
	}
	if len(runner.startCommands) != 1 || strings.Join(runner.startCommands[0], " ") != "start --attach "+containerName("build:"+input.ExecutionID+":"+input.BuildAttemptID+":7") {
		t.Fatalf("unexpected container start command: %v", runner.startCommands)
	}
	if !result.ContainerEvidence.TerminationVerified || !result.ContainerEvidence.Removed {
		t.Fatalf("container cleanup evidence missing: %+v", result.ContainerEvidence)
	}
}

func TestDockerSandboxOutputOverflowTerminatesAndFails(t *testing.T) {
	sandbox, runner, scratch, _, input := dockerSandboxFixture(t, 0)
	runner.createStatus = "created"
	runner.startOutput = bytes.Repeat([]byte("x"), int(input.Plan.Resources.OutputLimitBytes)+1)
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode != "DOCKER_OUTPUT_LIMIT_EXCEEDED" || !result.ContainerEvidence.TerminationVerified || scratch.released != 1 {
		t.Fatalf("output overflow was not terminated/cleaned: %+v", result)
	}
}

func TestDockerSandboxCompilerExitIsSourceRejectionOnlyWhenProfileAllows(t *testing.T) {
	sandbox, runner, scratch, _, input := dockerSandboxFixture(t, 1)
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 1)
	runner.exists = true
	result := sandbox.RunBuild(context.Background(), input)
	if !result.CompilerRejected || result.InfrastructureErrorCode != "" {
		t.Fatalf("source rejection classification wrong: %+v", result)
	}

	sandbox, runner, scratch, _, input = dockerSandboxFixture(t, 42)
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 42)
	runner.exists = true
	result = sandbox.RunBuild(context.Background(), input)
	if result.CompilerRejected || result.InfrastructureErrorCode == "" {
		t.Fatalf("arbitrary nonzero exit classified as source error: %+v", result)
	}
}

func TestDockerSandboxReplayedContainerEnforcesCumulativeCPUTime(t *testing.T) {
	sandbox, runner, scratch, stager, input := dockerSandboxFixture(t, 0)
	runner.exists = true
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 0)
	sandbox.CPUUsage = fakeCPUUsage{usage: input.Plan.Resources.CPUTimeLimitMs}
	result := sandbox.RunBuild(context.Background(), input)
	if result.BuildTimeoutCode != "BUILD_CPU_TIME_LIMIT_EXCEEDED" || result.Evidence.Reason != TerminationBuildTimeout || stager.calls != 0 {
		t.Fatalf("replayed process bypassed CPU-time limit: %+v stage calls=%d", result, stager.calls)
	}
}

func TestDockerSandboxFailsClosedForMissingQuotaAndCgroupCPU(t *testing.T) {
	sandbox, runner, scratch, _, input := dockerSandboxFixture(t, 0)
	scratch.workspace.QuotaEnforced = false
	result := sandbox.RunBuild(context.Background(), input)
	if result.ConfigurationErrorCode != "DOCKER_SCRATCH_QUOTA_UNENFORCED" || scratch.released != 1 {
		t.Fatalf("quota was not rejected/released: %+v", result)
	}
	for _, command := range runner.commands {
		if command[0] == "create" {
			t.Fatal("container created without real scratch quota")
		}
	}

	sandbox, runner, _, _, input = dockerSandboxFixture(t, 0)
	sandbox.CPUUsage = fakeCPUUsage{available: errors.New("no cgroup v2")}
	result = sandbox.RunBuild(context.Background(), input)
	if result.ConfigurationErrorCode != "DOCKER_CGROUP_V2_CPU_UNAVAILABLE" {
		t.Fatalf("CPU monitor did not fail closed: %+v", result)
	}
	if len(runner.commands) != 0 {
		t.Fatal("Docker commands ran without trusted CPU accounting")
	}
}

func TestDockerEnvironmentRejectsRemoteDaemon(t *testing.T) {
	if _, err := explicitDockerEnvironment([]string{"DOCKER_HOST=tcp://docker.example:2376"}); err == nil {
		t.Fatal("remote daemon endpoint accepted; local cgroup accounting would be invalid")
	}
	if _, err := explicitDockerEnvironment([]string{"DOCKER_HOST=unix:///var/run/docker.sock"}); err != nil {
		t.Fatalf("local Unix socket rejected: %v", err)
	}
}

func TestDockerSandboxClassifiesDaemonAndDigestFailuresSeparately(t *testing.T) {
	sandbox, runner, _, _, input := dockerSandboxFixture(t, 0)
	runner.fail["info"] = errors.New("cannot connect to Docker daemon")
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode != "DOCKER_DAEMON_UNAVAILABLE" || result.ConfigurationErrorCode != "" {
		t.Fatalf("daemon failure classified incorrectly: %+v", result)
	}

	sandbox, runner, _, _, input = dockerSandboxFixture(t, 0)
	runner.digestMismatch = true
	result = sandbox.RunBuild(context.Background(), input)
	if result.ConfigurationErrorCode != "DOCKER_IMAGE_DIGEST_MISMATCH" || result.InfrastructureErrorCode != "" {
		t.Fatalf("image digest mismatch classified incorrectly: %+v", result)
	}
}

func TestDockerSandboxDoesNotReleaseScratchWhenRemoveFails(t *testing.T) {
	sandbox, runner, scratch, _, input := dockerSandboxFixture(t, 0)
	runner.exists = true
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 0)
	runner.fail["rm"] = errors.New("daemon failure")
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode != "DOCKER_CONTAINER_CLEANUP_FAILED" || scratch.released != 0 || result.ContainerEvidence.ScratchReleased {
		t.Fatalf("scratch released before confirmed cleanup: result=%+v release=%d", result, scratch.released)
	}
}

func TestDockerSandboxRejectsIdentityMismatchWithoutRemovingContainer(t *testing.T) {
	sandbox, runner, scratch, _, input := dockerSandboxFixture(t, 0)
	runner.exists = true
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 0)
	runner.container.Config.Labels["com.judge.generation"] = "999"
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode == "" || scratch.released != 0 {
		t.Fatalf("identity mismatch not failed closed: %+v", result)
	}
	for _, command := range runner.commands {
		if command[0] == "rm" {
			t.Fatal("unrelated/mismatched container was removed")
		}
	}
}

func TestDockerSandboxCombinedOutputLimitAndSecureSourceFilename(t *testing.T) {
	buffer := newBoundedOutput(5)
	_, _ = buffer.writer(false).Write([]byte("1234"))
	_, _ = buffer.writer(true).Write([]byte("56"))
	if !buffer.overflowed() {
		t.Fatal("combined stdout/stderr limit was not enforced")
	}
	output := buffer.snapshot()
	if output.BytesDropped != 1 || !output.StderrTruncated || output.StdoutTruncated {
		t.Fatalf("incorrect output truncation evidence: %+v", output)
	}
	if err := writeBuildSource(t.TempDir(), "../escape.cpp", []byte("x")); err == nil {
		t.Fatal("unsafe source filename accepted")
	}
	workspace := t.TempDir()
	if err := writeBuildSource(workspace, "main.cpp", []byte("immutable source")); err != nil {
		t.Fatal(err)
	}
	if err := writeBuildSource(workspace, "main.cpp", []byte("immutable source")); err != nil {
		t.Fatalf("matching replay source rejected: %v", err)
	}
	if err := writeBuildSource(workspace, "main.cpp", []byte("different source")); err == nil {
		t.Fatal("modified source snapshot accepted on replay")
	}
}

func TestDockerSandboxRecoverableLogsRemainBounded(t *testing.T) {
	sandbox, runner, scratch, _, input := dockerSandboxFixture(t, 0)
	runner.exists = true
	runner.container = expectedDockerInspect(input, sandbox.Toolchains.profiles[input.Plan.Key], scratch.workspace, "exited", 0)
	runner.logOutput = bytes.Repeat([]byte("x"), int(input.Plan.Resources.OutputLimitBytes)+1)
	result := sandbox.RunBuild(context.Background(), input)
	if result.InfrastructureErrorCode != "DOCKER_CONTAINER_LOGS_FAILED" || scratch.released != 1 {
		t.Fatalf("oversized recovered logs were not bounded and cleaned: %+v", result)
	}
}

func TestCgroupV2CPUUsageReadsCumulativeMicroseconds(t *testing.T) {
	root, proc := t.TempDir(), t.TempDir()
	containerID := strings.Repeat("a", 64)
	cgroup := filepath.Join(root, "docker", containerID)
	if err := os.MkdirAll(cgroup, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cgroup, "cpu.stat"), []byte("usage_usec 123456\nuser_usec 100\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(proc, "123"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proc, "123", "cgroup"), []byte("0::/docker/"+containerID+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	source := &CgroupV2CPUUsageSource{Root: root, ProcRoot: proc, paths: map[string]string{}}
	usage, err := source.Usage(context.Background(), containerID, 123)
	if err != nil || usage != 124 {
		t.Fatalf("unexpected cumulative CPU usage: %d, %v", usage, err)
	}
	if _, err := source.Usage(context.Background(), "../../etc", 123); err == nil {
		t.Fatal("invalid container ID accepted")
	}
}

func TestCgroupV2CPUUsageRejectsUnrelatedProcessCgroup(t *testing.T) {
	root, proc := t.TempDir(), t.TempDir()
	containerID := strings.Repeat("b", 64)
	if err := os.MkdirAll(filepath.Join(proc, "321"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(proc, "321", "cgroup"), []byte("0::/user.slice/some-other-container\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	source := &CgroupV2CPUUsageSource{Root: root, ProcRoot: proc, paths: map[string]string{}}
	if _, err := source.Usage(context.Background(), containerID, 321); err == nil {
		t.Fatal("process cgroup unrelated to requested Docker container was accepted")
	}
}

func TestBtrfsQgroupParserRequiresFiniteMatchingLimit(t *testing.T) {
	output := "qgroupid rfer excl max_rfer max_excl\n0/42 1024 1024 524288 none\n0/43 0 0 none none\n"
	limit, err := parseBtrfsQgroupLimit(output, "0/42")
	if err != nil || limit != 524288 {
		t.Fatalf("expected verified qgroup limit 524288, got %d, %v", limit, err)
	}
	if _, err := parseBtrfsQgroupLimit(output, "0/43"); err == nil {
		t.Fatal("unlimited qgroup accepted")
	}
	if _, err := parseBtrfsQgroupLimit(output, "0/44"); !errors.Is(err, errBtrfsQgroupNotFound) {
		t.Fatalf("missing qgroup not distinguished: %v", err)
	}
	usage, limit, err := parseBtrfsQgroupAccounting(output, "0/42")
	if err != nil || usage != 1024 || limit != 524288 {
		t.Fatalf("qgroup usage was not captured: usage=%d limit=%d err=%v", usage, limit, err)
	}
}

func TestBtrfsQuotaStatusRequiresEnabledConsistentQgroups(t *testing.T) {
	valid := "Quotas on /scratch:\n  Enabled: yes\n  Mode: qgroup (full accounting)\n  Inconsistent: no\n"
	if err := parseBtrfsQuotaStatus(valid); err != nil {
		t.Fatalf("valid qgroup status rejected: %v", err)
	}
	for _, invalid := range []string{
		"Quotas on /scratch:\n Enabled: no\n Mode: qgroup (full accounting)\n Inconsistent: no\n",
		"Quotas on /scratch:\n Enabled: yes\n Mode: simple quotas\n Inconsistent: no\n",
		"Quotas on /scratch:\n Enabled: yes\n Mode: qgroup (full accounting)\n Inconsistent: yes\n",
	} {
		if err := parseBtrfsQuotaStatus(invalid); err == nil {
			t.Fatalf("invalid Btrfs quota status accepted: %q", invalid)
		}
	}
}

func TestDockerSandboxScratchMustBePhysicalDirectory(t *testing.T) {
	root := t.TempDir()
	link := filepath.Join(root, "link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	if err := validateScratchPath(link); err == nil {
		t.Fatal("symlink scratch path accepted")
	}
	if err := validateDockerHostScratchPath("/srv/judge-build-scratch/attempt-7"); err != nil {
		t.Fatalf("daemon-visible path in another mount namespace rejected: %v", err)
	}
}

func TestDockerSandboxCancelledBeforeStartDoesNotCreateContainer(t *testing.T) {
	sandbox, runner, _, _, input := dockerSandboxFixture(t, 0)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	result := sandbox.RunBuild(ctx, input)
	if result.Evidence.Reason != TerminationCancelled || len(runner.commands) != 0 {
		t.Fatalf("cancel gate failed: %+v commands=%v", result, runner.commands)
	}
}

func TestDockerIntegrationOptInLinuxOnly(t *testing.T) {
	if os.Getenv("JUDGE_DOCKER_INTEGRATION") != "true" {
		t.Skip("set JUDGE_DOCKER_INTEGRATION=true on a Linux host with Docker and quota-enabled scratch to run sandbox integration/security tests")
	}
	if runtime.GOOS != "linux" {
		t.Skip("Docker sandbox production security verification requires Linux")
	}
	t.Skip("integration harness requires deployment-provided pinned images and a verified quota-backed ScratchWorkspaceProvider")
}
