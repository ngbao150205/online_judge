package build

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// OCIMount describes a single container mount entry.
type OCIMount struct {
	Destination string
	Source      string
	Type        string
	Options     []string
}

// OCILinuxResources captures cgroup v2 isolation limits.
type OCILinuxResources struct {
	MemoryLimitBytes int64
	MemorySwapBytes  int64
	PidsLimit        int64
	CPUQuotaMicros   int64
	CPUPeriodMicros  int64
}

// OCISpec is a minimal, SDK-independent OCI runtime specification for build sandboxes.
// OCIUser specifies the numeric UID/GID for the sandboxed build process.
type OCIUser struct {
	UID uint32
	GID uint32
}

const DefaultBuildOOMScoreAdj = 500

type OCISpec struct {
	ContainerID     string
	ImageRef        string
	Platform        string
	User            *OCIUser
	OOMScoreAdj     int
	Args            []string
	Env             []string
	WorkingDir      string
	ReadOnlyRootFS  bool
	DisableNetwork  bool
	NoNewPrivileges bool
	Namespaces      []string
	Mounts          []OCIMount
	Resources       OCILinuxResources
}

// ContainerdTaskResult reports the outcome of a finished containerd task.
type ContainerdTaskLimits struct {
	CPUTimeLimitMs   uint64
	OutputLimitBytes uint64
	ScratchQuota     ScratchQuotaTarget
}

type ContainerdTaskResult struct {
	Started             bool
	ExitCode            uint32
	OOMKilled           bool
	Duration            time.Duration
	CPUTimeMs           uint64
	MemoryPeakBytes     uint64
	Stdout              string
	Stderr              string
	StdoutTruncated     bool
	StderrTruncated     bool
	OutputBytesDropped  uint64
	OutputLimitExceeded bool
	CPUTimeExceeded     bool
	TimedOut            bool
	Cancelled           bool
	ScratchQuota        ScratchQuotaEvidence
}

// ContainerdClient abstracts the real containerd gRPC client so lifecycle
// orchestration can be tested on macOS without a running containerd daemon.
type ContainerdClient interface {
	EnsureImage(ctx context.Context, imageRef string) error
	CreateContainer(ctx context.Context, spec OCISpec, snapshotter, runtimeClass string) error
	RunTask(ctx context.Context, containerID string, limits ContainerdTaskLimits) (ContainerdTaskResult, error)
	KillTask(ctx context.Context, containerID string) error
	DeleteContainer(ctx context.Context, containerID string) error
}

// ContainerAbsentEnsurer is optionally implemented by containerd clients that
// can stop, delete, and verify absence of a container by ID during recovery.
type ContainerAbsentEnsurer interface {
	EnsureContainerAbsent(ctx context.Context, containerID string) error
}

func containerIDForAttempt(attempt AttemptIdentity) (string, error) {
	if attempt.BuildAttemptID == "" || strings.TrimSpace(attempt.BuildAttemptID) != attempt.BuildAttemptID || attempt.Generation == 0 {
		return "", errors.New("valid build attempt id and positive generation are required")
	}
	return fmt.Sprintf("build-%s-g%d", attempt.BuildAttemptID, attempt.Generation), nil
}

// EnsureContainerAbsent delegates recovery cleanup to the underlying client.
// It fails closed when the client does not implement ContainerAbsentEnsurer.
func (r *ContainerdSandboxRuntime) EnsureContainerAbsent(ctx context.Context, containerID string) error {
	if r == nil || r.cfg.Client == nil {
		return errors.New("containerd client unavailable")
	}
	ensurer, ok := r.cfg.Client.(ContainerAbsentEnsurer)
	if !ok {
		return errors.New("containerd client does not support EnsureContainerAbsent")
	}
	return ensurer.EnsureContainerAbsent(ctx, containerID)
}

// BuildOCISpec constructs a hardened, cgroup-v2 OCI spec for a build attempt.
func BuildOCISpec(prep RuntimePrepareSpec, input Input, imageRef, workspaceDir string) (OCISpec, error) {
	identity := AttemptIdentity{ExecutionID: input.ExecutionID, BuildJobID: input.BuildJobID,
		BuildAttemptID: input.BuildAttemptID, Generation: input.Generation}
	if prep.Attempt != identity || identity.BuildAttemptID == "" || identity.ExecutionID == "" || identity.Generation == 0 {
		return OCISpec{}, errors.New("invalid attempt identity for OCI spec")
	}
	imageRef = strings.TrimSpace(imageRef)
	if imageRef == "" || imageRef != input.Plan.ImageReference {
		return OCISpec{}, errors.New("OCI image reference does not match trusted BuildPlan")
	}
	digest, err := PinnedImageDigest(imageRef)
	if err != nil || digest != input.Plan.ImageDigest {
		return OCISpec{}, errors.New("OCI image reference is not pinned to the BuildPlan digest")
	}
	if _, err := parseDigest(input.Plan.RuntimeDigest); err != nil {
		return OCISpec{}, errors.New("OCI runtime digest is invalid")
	}
	wantArch, ok := expectedArchitectureForPlatform(input.Plan.Key.Platform)
	if !ok || input.Plan.Architecture != wantArch || input.Plan.Key.Profile != input.Profile {
		return OCISpec{}, errors.New("OCI BuildPlan platform and architecture do not match a supported target profile")
	}
	if input.Artifact.Platform != "" && input.Artifact.Platform != input.Plan.Key.Platform {
		return OCISpec{}, errors.New("OCI BuildPlan platform differs from immutable input")
	}
	if input.Artifact.ToolchainHash != "" && input.Artifact.ToolchainHash != input.Plan.ImageDigest {
		return OCISpec{}, errors.New("OCI BuildPlan toolchain digest differs from immutable input")
	}
	if input.Artifact.RuntimeHash != "" && input.Artifact.RuntimeHash != input.Plan.RuntimeDigest {
		return OCISpec{}, errors.New("OCI BuildPlan runtime digest differs from immutable input")
	}
	if prep.TargetProfile != input.Profile || !prep.ReadOnlyRootFS || !prep.DisableNetwork {
		return OCISpec{}, errors.New("OCI build spec requires read-only rootfs and disabled network")
	}
	if prep.MemoryLimitMiB == 0 || prep.PidsLimit <= 0 || prep.CPUQuotaMicros <= 0 || prep.CPUPeriodMicros <= 0 {
		return OCISpec{}, errors.New("OCI build spec requires positive memory, PID and CPU limits")
	}
	if !validResourcePolicy(input.Plan.Resources) || input.Plan.Resources.MemorySwapLimitMiB != input.Plan.Resources.MemoryLimitMiB ||
		input.Plan.WorkingDirectory != "/workspace" || !safeOCIExecutable(input.Plan.Executable) || len(input.Plan.Environment) == 0 {
		return OCISpec{}, errors.New("OCI build spec requires a complete trusted BuildPlan")
	}
	if input.Plan.Resources.PIDsLimit > uint64(^uint64(0)>>1) || input.Plan.Resources.CPUQuotaMilli > uint64(^uint64(0)>>1)/100 {
		return OCISpec{}, errors.New("OCI build resource limit overflows host integer")
	}
	const expectedCPUPeriod int64 = 100000
	expectedCPUQuota := int64(input.Plan.Resources.CPUQuotaMilli * 100)
	if prep.MemoryLimitMiB != input.Plan.Resources.MemoryLimitMiB ||
		prep.PidsLimit != int64(input.Plan.Resources.PIDsLimit) ||
		prep.CPUPeriodMicros != expectedCPUPeriod || prep.CPUQuotaMicros != expectedCPUQuota {
		return OCISpec{}, errors.New("OCI runtime limits differ from trusted BuildPlan")
	}
	for _, arg := range input.Plan.Arguments {
		if strings.ContainsAny(arg, "\x00\r\n") {
			return OCISpec{}, errors.New("OCI BuildPlan argument contains forbidden characters")
		}
	}
	seenEnvironment := make(map[string]struct{}, len(input.Plan.Environment))
	for _, env := range input.Plan.Environment {
		name, value, ok := strings.Cut(env, "=")
		if !ok || !allowedEnvironment[name] || value == "" || strings.ContainsAny(value, "\x00\r\n") {
			return OCISpec{}, errors.New("OCI BuildPlan environment is invalid")
		}
		if _, exists := seenEnvironment[name]; exists {
			return OCISpec{}, errors.New("OCI BuildPlan environment contains duplicate names")
		}
		seenEnvironment[name] = struct{}{}
	}
	if len(input.Plan.Artifact.Paths) > 1 {
		return OCISpec{}, errors.New("OCI BuildPlan has unsupported multiple artifact outputs")
	}
	for _, output := range input.Plan.Artifact.Paths {
		if !safeRelativePath(output) {
			return OCISpec{}, errors.New("OCI BuildPlan artifact path is invalid")
		}
	}
	if len(input.Plan.Artifact.Paths) > 0 && input.Plan.Artifact.Kind == "" {
		return OCISpec{}, errors.New("OCI BuildPlan artifact kind is missing")
	}

	workspaceDir = strings.TrimSpace(workspaceDir)
	if !filepath.IsAbs(workspaceDir) || filepath.Clean(workspaceDir) != workspaceDir {
		return OCISpec{}, errors.New("OCI workspace path must be absolute and clean")
	}
	workspaceInfo, err := os.Lstat(workspaceDir)
	if err != nil {
		return OCISpec{}, fmt.Errorf("OCI workspace path is unavailable: %w", err)
	}
	if workspaceInfo.Mode()&os.ModeSymlink != 0 || !workspaceInfo.IsDir() {
		return OCISpec{}, errors.New("OCI workspace root must be a real directory, not a symlink")
	}
	memBytes := int64(input.Plan.Resources.MemoryLimitMiB) * 1024 * 1024
	pids := int64(input.Plan.Resources.PIDsLimit)
	cpuPeriod := expectedCPUPeriod
	cpuQuota := expectedCPUQuota
	containerID, err := containerIDForAttempt(identity)
	if err != nil {
		return OCISpec{}, err
	}

	args := make([]string, 0, 1+len(input.Plan.Arguments))
	args = append(args, input.Plan.Executable)
	args = append(args, input.Plan.Arguments...)
	env := append([]string(nil), input.Plan.Environment...)
	if input.ProcessUID == 0 || input.ProcessGID == 0 {
		return OCISpec{}, errors.New("OCI build spec requires both non-zero ProcessUID and ProcessGID")
	}
	user := &OCIUser{UID: input.ProcessUID, GID: input.ProcessGID}

	return OCISpec{
		ContainerID: containerID, ImageRef: imageRef, Platform: input.Plan.Key.Platform, User: user, OOMScoreAdj: DefaultBuildOOMScoreAdj, Args: args, Env: env,
		WorkingDir: input.Plan.WorkingDirectory, ReadOnlyRootFS: true, DisableNetwork: true,
		NoNewPrivileges: true,
		Namespaces:      []string{"pid", "ipc", "uts", "mount", "network", "cgroup"},
		Mounts: []OCIMount{
			{Destination: "/workspace", Source: workspaceDir, Type: "bind", Options: []string{"rbind", "rw", "nosuid", "nodev"}},
			{Destination: "/tmp", Source: "tmpfs", Type: "tmpfs", Options: []string{"rw", "nosuid", "nodev", "noexec", "size=64m"}},
		},
		Resources: OCILinuxResources{MemoryLimitBytes: memBytes, MemorySwapBytes: memBytes,
			PidsLimit: pids, CPUQuotaMicros: cpuQuota, CPUPeriodMicros: cpuPeriod},
	}, nil
}

func safeOCIExecutable(value string) bool {
	if safeExecutable.MatchString(value) {
		return true
	}
	if strings.HasPrefix(value, "/workspace/") {
		return safeRelativePath(strings.TrimPrefix(value, "/workspace/"))
	}
	return false
}

// RunBuildWithClient executes a build attempt through the injected ContainerdClient.
// RunBuildWithClient executes a build attempt through the injected ContainerdClient.
func (r *ContainerdSandboxRuntime) RunBuildWithClient(
	ctx context.Context,
	client ContainerdClient,
	prep RuntimePrepareSpec,
	input Input,
	imageRef, workspaceDir string,
) (res SandboxResult) {
	identity := AttemptIdentity{
		ExecutionID:    input.ExecutionID,
		BuildJobID:     input.BuildJobID,
		BuildAttemptID: input.BuildAttemptID,
		Generation:     input.Generation,
	}
	res = SandboxResult{
		Evidence: TerminationEvidence{Attempt: identity},
		ContainerEvidence: ContainerEvidence{
			Attempt: identity, RuntimeIdentity: string(RuntimeKindContainerd),
			ScratchQuotaEnforced: input.WorkspaceQuotaEnforced,
			ScratchLimitBytes:    input.WorkspaceQuotaLimitBytes,
			ScratchUsageBytes:    input.WorkspaceQuotaUsageBytes,
			ScratchWorkspaceID:   input.WorkspaceID,
			ScratchQgroupID:      input.WorkspaceQgroupID,
		},
	}

	if r == nil {
		res.ConfigurationErrorCode = "CONTAINERD_RUNTIME_UNAVAILABLE"
		return res
	}
	if client == nil {
		res.InfrastructureErrorCode = "CONTAINERD_CLIENT_UNAVAILABLE"
		return res
	}
	if code := r.scratchQuotaError(input); code != "" {
		res.ConfigurationErrorCode = code
		return res
	}
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.Canceled) {
			res.Evidence.Reason = TerminationCancelled
		} else {
			res.Evidence.Reason = TerminationBuildTimeout
			res.BuildTimeoutCode = "BUILD_WALL_TIMEOUT"
		}
		res.Evidence.TerminationObserved = true
		res.ContainerEvidence.TerminationVerified = true
		return res
	}
	if err := r.Prepare(ctx, prep); err != nil {
		res.ConfigurationErrorCode = "CONTAINERD_PREPARE_FAILED"
		return res
	}

	spec, err := BuildOCISpec(prep, input, imageRef, workspaceDir)
	if err != nil {
		res.ConfigurationErrorCode = "CONTAINERD_OCI_SPEC_INVALID"
		return res
	}
	res.ContainerEvidence.ContainerID = spec.ContainerID
	res.ContainerEvidence.ContainerName = spec.ContainerID

	if workspaceDir != "" {
		if err := validateArtifactPathsBeforeRun(workspaceDir, input); err != nil {
			res.InfrastructureErrorCode = "BUILD_ARTIFACT_INVALID"
			return res
		}
	}

	if err := client.EnsureImage(ctx, spec.ImageRef); err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
			if errors.Is(ctxErr, context.Canceled) {
				res.Evidence.Reason = TerminationCancelled
			} else {
				res.Evidence.Reason = TerminationBuildTimeout
				res.BuildTimeoutCode = "BUILD_WALL_TIMEOUT"
			}
			res.Evidence.TerminationObserved = true
			res.ContainerEvidence.TerminationVerified = true
			return res
		}
		res.InfrastructureErrorCode = "CONTAINERD_IMAGE_ERROR"
		return res
	}
	if err := ctx.Err(); err != nil {
		if errors.Is(err, context.Canceled) {
			res.Evidence.Reason = TerminationCancelled
		} else {
			res.Evidence.Reason = TerminationBuildTimeout
			res.BuildTimeoutCode = "BUILD_WALL_TIMEOUT"
		}
		res.Evidence.TerminationObserved = true
		res.ContainerEvidence.TerminationVerified = true
		return res
	}
	if err := client.CreateContainer(ctx, spec, r.cfg.Snapshotter, r.cfg.RuntimeClass); err != nil {
		res.InfrastructureErrorCode = "CONTAINERD_CREATE_FAILED"
		return res
	}
	res.ContainerEvidence.Created = true
	defer func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := client.DeleteContainer(cleanCtx, spec.ContainerID); err == nil {
			res.ContainerEvidence.Removed = true
			// Successful container deletion proves no process can remain in
			// the container's PID namespace, even if task wait itself failed.
			res.Evidence.ProcessGroupGone = true
		} else {
			if res.ContainerEvidence.CleanupFailureCode == "" {
				res.ContainerEvidence.CleanupFailureCode = "CONTAINERD_DELETE_FAILED"
			}
			if res.Evidence.CleanupFailureCode == "" {
				res.Evidence.CleanupFailureCode = "CONTAINERD_DELETE_FAILED"
			}
			if res.StagedArtifact != nil {
				_ = res.StagedArtifact.Close()
				res.StagedArtifact = nil
			}
		}
	}()

	var scratchQuotaTarget ScratchQuotaTarget
	if input.WorkspaceQuotaEnforced && workspaceDir != "" {
		target, targetErr := resolveScratchQuotaTarget(workspaceDir, input.WorkspaceQuotaEnforced, input.WorkspaceQgroupID)
		if targetErr != nil {
			if !errors.Is(targetErr, errScratchQuotaUnsupported) {
				log.Printf("scratch quota target resolve failed (fail-closed) container=%s qgroup=%q: %v",
					spec.ContainerID, input.WorkspaceQgroupID, targetErr)
			}
		} else {
			scratchQuotaTarget = target
		}
	}

	taskRes, err := client.RunTask(ctx, spec.ContainerID, ContainerdTaskLimits{
		CPUTimeLimitMs:   input.Plan.Resources.CPUTimeLimitMs,
		OutputLimitBytes: input.Plan.Resources.OutputLimitBytes,
		ScratchQuota:     scratchQuotaTarget,
	})
	if err == nil || taskRes.Started {
		res.Evidence.ProcessStarted = true
		res.ContainerEvidence.Started = true
	}
	if err != nil {
		killCtx, killCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = client.KillTask(killCtx, spec.ContainerID)
		killCancel()
		if ctxErr := ctx.Err(); ctxErr != nil && !taskRes.Started && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)) {
			if errors.Is(ctxErr, context.Canceled) {
				res.Evidence.Reason = TerminationCancelled
			} else {
				res.Evidence.Reason = TerminationBuildTimeout
				res.BuildTimeoutCode = "BUILD_WALL_TIMEOUT"
			}
			return res
		}
		res.InfrastructureErrorCode = "CONTAINERD_TASK_FAILED"
		return res
	}

	res.Evidence.ProcessExited = true
	res.Evidence.TerminationObserved = true
	exitCode := int(taskRes.ExitCode)
	res.Evidence.ExitCode = &exitCode
	res.Evidence.DurationNanos = taskRes.Duration.Nanoseconds()
	res.ContainerEvidence.TerminationVerified = true
	res.ContainerEvidence.CPUTimeMs = taskRes.CPUTimeMs
	res.ContainerEvidence.MemoryPeakBytes = taskRes.MemoryPeakBytes
	res.Output = ProcessOutput{Stdout: []byte(taskRes.Stdout), Stderr: []byte(taskRes.Stderr),
		StdoutTruncated: taskRes.StdoutTruncated, StderrTruncated: taskRes.StderrTruncated,
		BytesDropped: taskRes.OutputBytesDropped}
	res.Evidence.StdoutTruncated = taskRes.StdoutTruncated
	res.Evidence.StderrTruncated = taskRes.StderrTruncated
	res.Evidence.CapturedBytes = uint64(len(taskRes.Stdout) + len(taskRes.Stderr))

	switch {
	case taskRes.OutputLimitExceeded:
		res.InfrastructureErrorCode = "BUILD_OUTPUT_LIMIT_EXCEEDED"
	case taskRes.OOMKilled:
		res.InfrastructureErrorCode = "BUILD_OOM_KILLED"
	case taskRes.CPUTimeExceeded:
		res.Evidence.Reason = TerminationBuildTimeout
		res.BuildTimeoutCode = "BUILD_CPU_TIME_LIMIT_EXCEEDED"
	case taskRes.TimedOut:
		res.Evidence.Reason = TerminationBuildTimeout
		res.BuildTimeoutCode = "BUILD_WALL_TIMEOUT"
	case taskRes.Cancelled:
		res.Evidence.Reason = TerminationCancelled
	case taskRes.ExitCode != 0 && shouldClassifyScratchQuotaExceeded(
		input.WorkspaceQuotaEnforced,
		input.WorkspaceQgroupID,
		int(taskRes.ExitCode),
		taskRes.ScratchQuota,
	):
		res.InfrastructureErrorCode = scratchQuotaExceededCode
	case taskRes.ExitCode != 0:
		if containsInt(input.Plan.SourceRejectionExitCodes, int(taskRes.ExitCode)) {
			res.CompilerRejected = true
		} else {
			res.InfrastructureErrorCode = "CONTAINERD_PROCESS_EXIT_NONZERO"
		}
	default:
		if workspaceDir != "" {
			artifact, artErr := stageLocalArtifact(workspaceDir, input)
			if artErr == nil {
				res.StagedArtifact = artifact
			} else if len(input.Plan.Artifact.Paths) > 0 {
				if errors.Is(artErr, os.ErrNotExist) {
					res.InfrastructureErrorCode = "BUILD_ARTIFACT_MISSING"
				} else {
					res.InfrastructureErrorCode = "BUILD_ARTIFACT_INVALID"
				}
			} else if !errors.Is(artErr, os.ErrNotExist) {
				res.InfrastructureErrorCode = "BUILD_ARTIFACT_INVALID"
			}
		}
	}
	return res
}

type localStagedArtifact struct {
	path     string
	file     *os.File
	metadata StagedArtifactMetadata
}

func (a *localStagedArtifact) Read(p []byte) (int, error) {
	if a == nil || a.file == nil {
		return 0, os.ErrClosed
	}
	return a.file.Read(p)
}

func (a *localStagedArtifact) Close() error {
	if a.file != nil {
		err := a.file.Close()
		a.file = nil
		return err
	}
	return nil
}

func (a *localStagedArtifact) Metadata() StagedArtifactMetadata {
	return a.metadata
}

func (a *localStagedArtifact) MarshalJSON() ([]byte, error) {
	return json.Marshal(a.metadata)
}

var errArtifactUnsafe = errors.New("staged artifact is unsafe or not a regular file")

func validateArtifactPathsBeforeRun(workspaceDir string, input Input) error {
	cleanWS := filepath.Clean(workspaceDir)
	for _, raw := range input.Plan.Artifact.Paths {
		if !safeRelativePath(raw) {
			return fmt.Errorf("%w: artifact path is invalid", errArtifactUnsafe)
		}
		rel := filepath.Clean(raw)
		parts := strings.Split(filepath.ToSlash(rel), "/")
		cur := cleanWS
		for i, part := range parts {
			if part == "" || part == "." || part == ".." {
				return fmt.Errorf("%w: artifact path component is invalid", errArtifactUnsafe)
			}
			cur = filepath.Join(cur, part)
			if !strings.HasPrefix(cur, cleanWS+string(filepath.Separator)) {
				return fmt.Errorf("%w: artifact path escaped workspace", errArtifactUnsafe)
			}
			fi, err := os.Lstat(cur)
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			if err != nil {
				return fmt.Errorf("%w: inspect artifact path: %v", errArtifactUnsafe, err)
			}
			if fi.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: pre-existing symlink in artifact path rejected", errArtifactUnsafe)
			}
			if i < len(parts)-1 && !fi.IsDir() {
				return fmt.Errorf("%w: artifact parent is not a directory", errArtifactUnsafe)
			}
		}
	}
	return nil
}

func stageLocalArtifact(workspaceDir string, input Input) (StagedArtifact, error) {
	outName := "a.out"
	if len(input.Plan.Artifact.Paths) > 0 {
		outName = filepath.Clean(filepath.FromSlash(strings.TrimSpace(input.Plan.Artifact.Paths[0])))
	}
	if outName == "" || outName == "." || outName == ".." || filepath.IsAbs(outName) || strings.ContainsAny(outName, "\\\x00") {
		return nil, fmt.Errorf("%w: invalid artifact path", errArtifactUnsafe)
	}

	cleanWS := filepath.Clean(workspaceDir)
	outPath := filepath.Join(cleanWS, outName)
	rel, err := filepath.Rel(cleanWS, outPath)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, fmt.Errorf("%w: artifact path escaped workspace", errArtifactUnsafe)
	}

	f, err := openArtifactNoFollow(cleanWS, rel)
	if err != nil {
		return nil, err
	}
	keepFile := false
	defer func() {
		if !keepFile {
			_ = f.Close()
		}
	}()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: artifact is not a regular file", errArtifactUnsafe)
	}
	if info.Size() <= 0 || input.Plan.Resources.ArtifactLimitBytes == 0 || uint64(info.Size()) > input.Plan.Resources.ArtifactLimitBytes {
		return nil, fmt.Errorf("%w: artifact exceeds the trusted size limit", errArtifactUnsafe)
	}

	h := sha256.New()
	maxArtifactBytes := int64(input.Plan.Resources.ArtifactLimitBytes)
	written, err := io.Copy(h, io.LimitReader(f, maxArtifactBytes+1))
	if err != nil {
		return nil, err
	}
	if written <= 0 || written > maxArtifactBytes || written != info.Size() {
		return nil, fmt.Errorf("%w: artifact changed while staging or exceeded its trusted size limit", errArtifactUnsafe)
	}

	kind := input.Plan.Artifact.Kind
	if kind == "" {
		kind = "executable"
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	keepFile = true

	return &localStagedArtifact{
		path: outPath,
		file: f,
		metadata: StagedArtifactMetadata{
			Kind:            kind,
			SizeBytes:       uint64(info.Size()),
			SHA256:          "sha256:" + hex.EncodeToString(h.Sum(nil)),
			Platform:        input.Plan.Key.Platform,
			ABIProfile:      input.Plan.ABIProfile,
			ToolchainDigest: input.Plan.ImageDigest,
			RuntimeDigest:   input.Plan.RuntimeDigest,
		},
	}, nil
}
