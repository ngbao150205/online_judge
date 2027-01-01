// Package build contains the BuildAttempt validation and execution core.
// Production BuildSandbox implementations must execute only inside the
// isolated Build sandbox added by BE-2.4.2.
package build

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"path/filepath"
	"strconv"
	"time"
)

type BuildDisposition string

const (
	DispositionSucceeded BuildDisposition = "SUCCEEDED"
	DispositionFailed    BuildDisposition = "FAILED"
	DispositionCancelled BuildDisposition = "CANCELLED"
)

type TerminationReason string

const (
	TerminationNormalExit     TerminationReason = "NORMAL_EXIT"
	TerminationBuildTimeout   TerminationReason = "BUILD_TIMEOUT"
	TerminationCancelled      TerminationReason = "CANCELLED"
	TerminationParentDeadline TerminationReason = "PARENT_DEADLINE"
	TerminationNotStarted     TerminationReason = "NOT_STARTED"
)

// AttemptIdentity is copied into every executor result so later durable
// settlement can correlate evidence without trusting timestamps.
type AttemptIdentity struct {
	ExecutionID    string
	BuildJobID     string
	BuildAttemptID string
	Generation     uint64
}

type TerminationEvidence struct {
	Attempt             AttemptIdentity
	ProcessStarted      bool
	ProcessExited       bool
	ProcessGroupGone    bool
	TerminationObserved bool
	ExitCode            *int
	Signal              string
	Reason              TerminationReason
	DurationNanos       int64
	SpawnFailureCode    string
	WaitFailureCode     string
	CleanupFailureCode  string
	StdoutTruncated     bool
	StderrTruncated     bool
	CapturedBytes       uint64
}

// ContainerEvidence is separate from Docker CLI process evidence. It does not
// declare RuntimeSettlement; durable reconciliation owns that decision.
type ContainerEvidence struct {
	Attempt              AttemptIdentity
	RuntimeIdentity      string
	ContainerName        string
	ContainerID          string
	IdentityVerified     bool
	Created              bool
	Started              bool
	Running              bool
	TerminationVerified  bool
	Removed              bool
	ScratchQuotaEnforced bool
	ScratchLimitBytes    uint64
	ScratchWorkspaceID   string
	ScratchQgroupID      string
	ScratchUsageBytes    uint64
	ScratchReleased      bool
	CPUTimeMs            uint64
	MemoryPeakBytes      uint64
	CleanupFailureCode   string
}

type StagedArtifactMetadata struct {
	Kind            string
	SizeBytes       uint64
	SHA256          string
	Platform        string
	ABIProfile      string
	ToolchainDigest string
	RuntimeDigest   string
}

// StagedArtifact is a handoff contract only. The bounded staging subsystem is
// implemented in the next milestone.
type StagedArtifact interface {
	io.Reader
	io.Closer
	Metadata() StagedArtifactMetadata
}

type BuildResult struct {
	Attempt           AttemptIdentity
	Disposition       BuildDisposition
	FailureKind       FailureKind
	FailureCode       string
	Diagnostics       ProcessOutput
	Evidence          TerminationEvidence
	ContainerEvidence ContainerEvidence
	StagedArtifact    StagedArtifact
}

// SandboxResult is returned by the sandbox adapter. The adapter may classify
// a compiler rejection only after observing the trusted compiler's exit;
// generic process failures are never guessed to be COMPILE_ERROR.
type SandboxResult struct {
	Evidence                TerminationEvidence
	Output                  ProcessOutput
	CompilerRejected        bool
	ConfigurationErrorCode  string
	InfrastructureErrorCode string
	ContainerEvidence       ContainerEvidence
	StagedArtifact          StagedArtifact
	BuildTimeoutCode        string
}

type BuildSandbox interface {
	RunBuild(context.Context, Input) SandboxResult
}

type BuildExecutor struct {
	Sandbox    BuildSandbox
	Toolchains *ToolchainRegistry
	Strategies *StrategyRegistry
}

func (e BuildExecutor) Execute(ctx context.Context, raw BackendBuildInput) BuildResult {
	input, err := ValidateBuildInput(raw)
	if err != nil {
		return buildInputFailure(raw.ClaimedAttempt, err)
	}
	return e.executeValidated(ctx, input)
}

// ExecuteInput revalidates the Host Agent's resolved immutable Input before
// constructing a trusted BuildPlan. Workspace paths, peer IDs and quota
// evidence are copied only from Host Agent-owned fields; any caller-supplied
// Plan is deliberately discarded and rebuilt from the registries.
func (e BuildExecutor) ExecuteInput(ctx context.Context, resolved Input) BuildResult {
	config := ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: resolved.ExecutionID, BuildJobID: resolved.BuildJobID,
		BuildAttemptID: resolved.BuildAttemptID, FencingGeneration: strconv.FormatUint(resolved.Generation, 10),
		Language: resolved.Language, TargetProfile: resolved.Profile, PolicyVersion: resolved.PolicyVersion,
		DeadlineAt: resolved.DeadlineAt.UTC().Format(time.RFC3339Nano), Limits: resolved.Limits, Artifact: resolved.Artifact,
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		identity := AttemptIdentity{ExecutionID: resolved.ExecutionID, BuildJobID: resolved.BuildJobID,
			BuildAttemptID: resolved.BuildAttemptID, Generation: resolved.Generation}
		return buildInputFailure(identity, err)
	}
	raw := BackendBuildInput{
		Source: append([]byte(nil), resolved.Source...), ExpectedSHA256: append([]byte(nil), resolved.SourceSHA256[:]...),
		Language: resolved.Language, ImmutableConfig: encoded,
		ClaimedAttempt: AttemptIdentity{ExecutionID: resolved.ExecutionID, BuildJobID: resolved.BuildJobID,
			BuildAttemptID: resolved.BuildAttemptID, Generation: resolved.Generation},
		ClaimedProfile: resolved.Profile,
	}
	input, err := ValidateBuildInput(raw)
	if err != nil {
		return buildInputFailure(raw.ClaimedAttempt, err)
	}
	input.WorkspaceID = resolved.WorkspaceID
	input.WorkspacePath = resolved.WorkspacePath
	input.ProcessUID = resolved.ProcessUID
	input.ProcessGID = resolved.ProcessGID
	input.WorkspaceQuotaEnforced = resolved.WorkspaceQuotaEnforced
	input.WorkspaceQuotaLimitBytes = resolved.WorkspaceQuotaLimitBytes
	input.WorkspaceQuotaUsageBytes = resolved.WorkspaceQuotaUsageBytes
	input.WorkspaceQgroupID = resolved.WorkspaceQgroupID
	if (input.ProcessUID == 0) != (input.ProcessGID == 0) {
		return buildInputFailure(raw.ClaimedAttempt, invalidConfiguration("BUILD_PROCESS_IDENTITY_INVALID", nil))
	}
	if input.WorkspaceID != "" && !uuidPattern.MatchString(input.WorkspaceID) {
		return buildInputFailure(raw.ClaimedAttempt, invalidConfiguration("BUILD_WORKSPACE_ID_INVALID", nil))
	}
	if input.WorkspacePath != "" && (!filepath.IsAbs(input.WorkspacePath) || filepath.Clean(input.WorkspacePath) != input.WorkspacePath) {
		return buildInputFailure(raw.ClaimedAttempt, invalidConfiguration("BUILD_WORKSPACE_PATH_INVALID", nil))
	}
	if input.WorkspaceQuotaEnforced && (input.WorkspaceQuotaLimitBytes == 0 || input.WorkspaceQgroupID == "") {
		return buildInputFailure(raw.ClaimedAttempt, invalidConfiguration("BUILD_WORKSPACE_QUOTA_EVIDENCE_INVALID", nil))
	}
	if input.WorkspaceQuotaEnforced && input.WorkspaceQuotaUsageBytes > input.WorkspaceQuotaLimitBytes {
		return buildInputFailure(raw.ClaimedAttempt, invalidConfiguration("BUILD_WORKSPACE_QUOTA_USAGE_INVALID", nil))
	}
	return e.executeValidated(ctx, input)
}

func buildInputFailure(identity AttemptIdentity, err error) BuildResult {
	result := BuildResult{Attempt: identity, Disposition: DispositionFailed}
	var inputErr *InputError
	if errors.As(err, &inputErr) {
		result.FailureKind, result.FailureCode = inputErr.Kind, inputErr.Code
	} else {
		result.FailureKind, result.FailureCode = FailureConfigurationError, "BUILD_INPUT_INVALID"
	}
	return result
}

func (e BuildExecutor) executeValidated(ctx context.Context, input Input) BuildResult {
	identity := AttemptIdentity{ExecutionID: input.ExecutionID, BuildJobID: input.BuildJobID,
		BuildAttemptID: input.BuildAttemptID, Generation: input.Generation}
	if !time.Now().Before(input.DeadlineAt) {
		return BuildResult{Attempt: identity, Disposition: DispositionCancelled,
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationParentDeadline}}
	}
	if err := ctx.Err(); err != nil {
		return BuildResult{Attempt: identity, Disposition: DispositionCancelled,
			Evidence: TerminationEvidence{Attempt: identity, Reason: cancellationReason(ctx)}}
	}
	if e.Sandbox == nil {
		return BuildResult{Attempt: identity, Disposition: DispositionFailed,
			FailureKind: FailureConfigurationError, FailureCode: "BUILD_SANDBOX_UNAVAILABLE",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}
	if e.Toolchains == nil || e.Strategies == nil {
		return BuildResult{Attempt: identity, Disposition: DispositionFailed,
			FailureKind: FailureConfigurationError, FailureCode: "BUILD_TOOLCHAIN_REGISTRY_UNAVAILABLE",
			Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
	}
	strategy, err := e.Strategies.Resolve(input.Language, input.Profile)
	if err != nil {
		return buildConfigurationFailure(identity, err)
	}
	profile, err := e.Toolchains.Resolve(ToolchainKey{
		Language: input.Language, Profile: input.Profile, Platform: input.Artifact.Platform,
		ToolchainVersion: strategy.ToolchainVersion(),
	}, input)
	if err != nil {
		return buildConfigurationFailure(identity, err)
	}
	plan, err := strategy.CreatePlan(profile, input)
	if err != nil {
		return buildConfigurationFailure(identity, err)
	}
	if err := e.Toolchains.ValidatePlan(plan, profile, input); err != nil {
		return buildConfigurationFailure(identity, err)
	}
	input.Plan = clonePlan(plan)
	response := e.Sandbox.RunBuild(ctx, cloneInputForSandbox(input))
	response.Evidence.Attempt = identity
	response.ContainerEvidence.Attempt = identity
	result := BuildResult{Attempt: identity, Diagnostics: response.Output, Evidence: response.Evidence,
		ContainerEvidence: response.ContainerEvidence, StagedArtifact: response.StagedArtifact}
	switch {
	case response.ConfigurationErrorCode != "":
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureConfigurationError, response.ConfigurationErrorCode
	case response.InfrastructureErrorCode != "":
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureSystemError, response.InfrastructureErrorCode
	case response.Evidence.Reason == TerminationBuildTimeout:
		code := response.BuildTimeoutCode
		if code == "" {
			code = "BUILD_WALL_TIMEOUT"
		}
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureBuildTimeout, code
	case response.Evidence.Reason == TerminationCancelled || response.Evidence.Reason == TerminationParentDeadline:
		result.Disposition = DispositionCancelled
	case !response.Evidence.ProcessStarted:
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureSystemError, "BUILD_PROCESS_NOT_STARTED"
	case !response.Evidence.TerminationObserved || !response.Evidence.ProcessGroupGone || response.Evidence.CleanupFailureCode != "" || response.Evidence.WaitFailureCode != "":
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureSystemError, "BUILD_PROCESS_TERMINATION_UNVERIFIED"
	case response.CompilerRejected:
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureCompileError, "COMPILER_REJECTED_SOURCE"
	case response.Evidence.ExitCode != nil && *response.Evidence.ExitCode != 0:
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureSystemError, "BUILD_PROCESS_EXIT_NONZERO"
	case response.Evidence.ExitCode == nil:
		result.Disposition, result.FailureKind, result.FailureCode = DispositionFailed, FailureSystemError, "BUILD_PROCESS_EXIT_CODE_MISSING"
	default:
		result.Disposition = DispositionSucceeded
	}
	return result
}

func cloneInputForSandbox(input Input) Input {
	// Keep this exhaustive when Input grows: its mutable references are Source
	// and the BuildPlan slices Arguments, Environment, and Artifact.Paths. The
	// remaining fields are strings or value-only structs.
	input.Source = append([]byte(nil), input.Source...)
	input.Plan = clonePlan(input.Plan)
	return input
}

func buildConfigurationFailure(identity AttemptIdentity, err error) BuildResult {
	code := "BUILD_TOOLCHAIN_CONFIGURATION_INVALID"
	var inputErr *InputError
	if errors.As(err, &inputErr) && inputErr.Code != "" {
		code = inputErr.Code
	}
	return BuildResult{Attempt: identity, Disposition: DispositionFailed,
		FailureKind: FailureConfigurationError, FailureCode: code,
		Evidence: TerminationEvidence{Attempt: identity, Reason: TerminationNotStarted}}
}

func cancellationReason(ctx context.Context) TerminationReason {
	if errors.Is(context.Cause(ctx), ErrBuildTimeout) {
		return TerminationBuildTimeout
	}
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return TerminationParentDeadline
	}
	return TerminationCancelled
}

var ErrBuildTimeout = errors.New("build process timeout")
