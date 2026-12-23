package build

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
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

type OCISpec struct {
	ContainerID     string
	ImageRef        string
	User            *OCIUser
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
type ContainerdTaskResult struct {
	ExitCode  uint32
	OOMKilled bool
	Duration  time.Duration
	CPUTimeMs uint64
	Stdout          string
	Stderr          string
	StdoutTruncated bool
	StderrTruncated bool
	TimedOut        bool
	Cancelled       bool
}

// ContainerdClient abstracts the real containerd gRPC client so lifecycle
// orchestration can be tested on macOS without a running containerd daemon.
type ContainerdClient interface {
	EnsureImage(ctx context.Context, imageRef string) error
	CreateContainer(ctx context.Context, spec OCISpec, snapshotter, runtimeClass string) error
	RunTask(ctx context.Context, containerID string) (ContainerdTaskResult, error)
	KillTask(ctx context.Context, containerID string) error
	DeleteContainer(ctx context.Context, containerID string) error
}

// ContainerAbsentEnsurer is optionally implemented by containerd clients that
// can stop, delete, and verify absence of a container by ID during recovery.
type ContainerAbsentEnsurer interface {
	EnsureContainerAbsent(ctx context.Context, containerID string) error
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
	if prep.Attempt.BuildAttemptID == "" || prep.Attempt.ExecutionID == "" || prep.Attempt.Generation == 0 {
		return OCISpec{}, errors.New("invalid attempt identity for OCI spec")
	}
	imageRef = strings.TrimSpace(imageRef)
	if imageRef == "" {
		return OCISpec{}, errors.New("image reference is required for OCI spec")
	}
	if !prep.ReadOnlyRootFS {
		return OCISpec{}, errors.New("OCI build spec requires read-only rootfs")
	}
	if !prep.DisableNetwork {
		return OCISpec{}, errors.New("OCI build spec requires disabled network")
	}
	if prep.MemoryLimitMiB == 0 {
		return OCISpec{}, errors.New("OCI build spec requires positive memory limit")
	}

	memBytes := int64(prep.MemoryLimitMiB) * 1024 * 1024
	pids := prep.PidsLimit
	if pids <= 0 {
		pids = 64
	}
	cpuPeriod := prep.CPUPeriodMicros
	if cpuPeriod <= 0 {
		cpuPeriod = 100000
	}
	cpuQuota := prep.CPUQuotaMicros
	if cpuQuota <= 0 {
		cpuQuota = 100000
	}

	containerID := fmt.Sprintf("build-%s-g%d", prep.Attempt.BuildAttemptID, prep.Attempt.Generation)
	if workspaceDir == "" {
		workspaceDir = filepath.Join("/var/lib/kltn-build/workspaces", prep.Attempt.BuildAttemptID)
	}

	args := []string{"/bin/sh", "-c", "true"}
	if input.Plan.Executable != "" {
		args = make([]string, 0, 1+len(input.Plan.Arguments))
		args = append(args, input.Plan.Executable)
		args = append(args, input.Plan.Arguments...)
	}
	env := []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
	if len(input.Plan.Environment) > 0 {
		env = append([]string(nil), input.Plan.Environment...)
	}
	workDir := "/workspace"
	if strings.TrimSpace(input.Plan.WorkingDirectory) != "" {
		workDir = strings.TrimSpace(input.Plan.WorkingDirectory)
	}

	if (input.ProcessUID == 0) != (input.ProcessGID == 0) {
		return OCISpec{}, errors.New("OCI build spec requires both non-zero ProcessUID and ProcessGID")
	}
	var user *OCIUser
	if input.ProcessUID != 0 && input.ProcessGID != 0 {
		user = &OCIUser{UID: input.ProcessUID, GID: input.ProcessGID}
	}

	return OCISpec{
		ContainerID:     containerID,
		ImageRef:        imageRef,
		User:            user,
		Args:            args,
		Env:             env,
		WorkingDir:      workDir,
		ReadOnlyRootFS:  true,
		DisableNetwork:  true,
		NoNewPrivileges: true,
		Namespaces:      []string{"pid", "ipc", "uts", "mount", "network", "cgroup"},
		Mounts: []OCIMount{
			{
				Destination: "/workspace",
				Source:      workspaceDir,
				Type:        "bind",
				Options:     []string{"rbind", "rw", "nosuid", "nodev"},
			},
			{
				Destination: "/tmp",
				Source:      "tmpfs",
				Type:        "tmpfs",
				Options:     []string{"rw", "nosuid", "nodev", "noexec", "size=64m"},
			},
		},
		Resources: OCILinuxResources{
			MemoryLimitBytes: memBytes,
			MemorySwapBytes:  memBytes, // disable swap
			PidsLimit:        pids,
			CPUQuotaMicros:   cpuQuota,
			CPUPeriodMicros:  cpuPeriod,
		},
	}, nil
}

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
			Attempt:         identity,
			RuntimeIdentity: string(RuntimeKindContainerd),
		},
	}

	if client == nil {
		res.InfrastructureErrorCode = "CONTAINERD_CLIENT_UNAVAILABLE"
		return res
	}
	if err := ctx.Err(); err != nil {
		if err == context.Canceled {
			res.Evidence.Reason = TerminationCancelled
		} else {
			res.Evidence.Reason = TerminationBuildTimeout
			res.BuildTimeoutCode = "BUILD_TIMEOUT"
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

	if err := client.EnsureImage(ctx, spec.ImageRef); err != nil {
		res.InfrastructureErrorCode = "CONTAINERD_IMAGE_ERROR"
		return res
	}
	if err := ctx.Err(); err != nil {
		if err == context.Canceled {
			res.Evidence.Reason = TerminationCancelled
		} else {
			res.Evidence.Reason = TerminationBuildTimeout
			res.BuildTimeoutCode = "BUILD_TIMEOUT"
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
		} else if res.ContainerEvidence.CleanupFailureCode == "" {
			res.ContainerEvidence.CleanupFailureCode = "CONTAINERD_DELETE_FAILED"
		}
	}()

	res.Evidence.ProcessStarted = true
	res.ContainerEvidence.Started = true
	taskRes, err := client.RunTask(ctx, spec.ContainerID)
	if err != nil {
		killCtx, killCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = client.KillTask(killCtx, spec.ContainerID)
		killCancel()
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
	res.Output = ProcessOutput{Stdout: []byte(taskRes.Stdout), Stderr: []byte(taskRes.Stderr)}
	res.Evidence.StdoutTruncated = taskRes.StdoutTruncated
	res.Evidence.StderrTruncated = taskRes.StderrTruncated

	switch {
	case taskRes.TimedOut:
		res.Evidence.Reason = TerminationBuildTimeout
		res.BuildTimeoutCode = "BUILD_TIMEOUT"
	case taskRes.Cancelled:
		res.Evidence.Reason = TerminationCancelled
	case taskRes.OOMKilled:
		res.InfrastructureErrorCode = "BUILD_OOM_KILLED"
	case taskRes.ExitCode != 0:
		res.CompilerRejected = true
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
	if a.file == nil {
		f, err := os.Open(a.path)
		if err != nil {
			return 0, err
		}
		a.file = f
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

func stageLocalArtifact(workspaceDir string, input Input) (StagedArtifact, error) {
	outName := "a.out"
	if len(input.Plan.Artifact.Paths) > 0 {
		outName = filepath.Clean(filepath.FromSlash(strings.TrimSpace(input.Plan.Artifact.Paths[0])))
	}
	if outName == "" || outName == "." || outName == ".." || filepath.IsAbs(outName) || strings.ContainsAny(outName, "\\\x00") {
		return nil, fmt.Errorf("%w: invalid artifact path", errArtifactUnsafe)
	}

	cleanWS := filepath.Clean(workspaceDir)
	wsInfo, err := os.Lstat(cleanWS)
	if err != nil {
		return nil, err
	}
	if wsInfo.Mode()&os.ModeSymlink != 0 || !wsInfo.IsDir() {
		return nil, fmt.Errorf("%w: workspace root is symlink or not a directory", errArtifactUnsafe)
	}

	outPath := filepath.Join(cleanWS, outName)
	rel, err := filepath.Rel(cleanWS, outPath)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, fmt.Errorf("%w: artifact path escaped workspace", errArtifactUnsafe)
	}

	if parentRel := filepath.Dir(rel); parentRel != "." {
		cur := cleanWS
		for _, seg := range strings.Split(parentRel, string(filepath.Separator)) {
			cur = filepath.Join(cur, seg)
			segInfo, statErr := os.Lstat(cur)
			if statErr != nil {
				return nil, statErr
			}
			if segInfo.Mode()&os.ModeSymlink != 0 || !segInfo.IsDir() {
				return nil, fmt.Errorf("%w: artifact parent directory is symlink or invalid", errArtifactUnsafe)
			}
		}
	}

	f, err := os.OpenFile(outPath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, fmt.Errorf("%w: symlink artifact rejected", errArtifactUnsafe)
		}
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: artifact is not a regular file", errArtifactUnsafe)
	}

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return nil, err
	}

	kind := input.Plan.Artifact.Kind
	if kind == "" {
		kind = "executable"
	}

	return &localStagedArtifact{
		path: outPath,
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
