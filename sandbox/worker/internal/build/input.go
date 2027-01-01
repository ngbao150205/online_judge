package build

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const maxSourceBytes = 64 * 1024

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
var languagePattern = regexp.MustCompile(`^[a-z][a-z0-9+.-]{0,31}$`)
var profilePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)

// FailureKind is the approved Build failure taxonomy. Artifact integrity
// failures are deliberately handled by the Artifact layer, not this package.
type FailureKind string

const (
	FailureCompileError       FailureKind = "COMPILE_ERROR"
	FailureBuildTimeout       FailureKind = "BUILD_TIMEOUT"
	FailureSystemError        FailureKind = "SYSTEM_ERROR"
	FailureConfigurationError FailureKind = "CONFIGURATION_ERROR"
)

type Limits struct {
	TimeLimitMs      uint64 `json:"timeLimitMs"`
	MemoryLimitMiB   uint64 `json:"memoryLimitMiB"`
	OutputLimitBytes uint64 `json:"outputLimitBytes"`
}

type RetryPolicyConfiguration struct {
	MaxAttempts          uint64   `json:"maxAttempts,omitempty"`
	PolicyVersion        string   `json:"policyVersion,omitempty"`
	RequiredCapabilities []string `json:"requiredCapabilities,omitempty"`
}

type ArtifactConfiguration struct {
	ArtifactID    string `json:"artifactId,omitempty"`
	Version       int    `json:"version,omitempty"`
	ObjectKey     string `json:"objectKey,omitempty"`
	ManifestKey   string `json:"manifestKey,omitempty"`
	Platform      string `json:"platform"`
	ABIProfile    string `json:"abiProfile"`
	ToolchainHash string `json:"toolchainDigest"`
	RuntimeHash   string `json:"runtimeDigest"`
}

type ImmutableConfiguration struct {
	SchemaVersion     int                       `json:"schemaVersion"`
	ExecutionID       string                    `json:"executionId"`
	BuildJobID        string                    `json:"buildJobId"`
	BuildAttemptID    string                    `json:"buildAttemptId"`
	FencingGeneration string                    `json:"fencingGeneration"`
	Language          string                    `json:"language"`
	TargetProfile     string                    `json:"targetProfile"`
	PolicyVersion     string                    `json:"policyVersion"`
	DeadlineAt        string                    `json:"deadlineAt"`
	RetryPolicy       *RetryPolicyConfiguration `json:"retryPolicy,omitempty"`
	Limits            Limits                    `json:"limits"`
	Artifact          ArtifactConfiguration     `json:"artifact"`
}

// BackendBuildInput mirrors the existing authenticated FetchBuildInput reply.
// It contains no testcase data and is never filled from a legacy Submission.
type BackendBuildInput struct {
	Source          []byte
	ExpectedSHA256  []byte
	Language        string
	ImmutableConfig []byte
	// These values come from the durable claim command/response, not from the
	// fetched config. They bind source/config to the claimed attempt and profile.
	ClaimedAttempt AttemptIdentity
	ClaimedProfile string
}

// Input is the validated, immutable BuildAttempt snapshot passed to a sandbox.
type Input struct {
	ExecutionID    string
	BuildJobID     string
	BuildAttemptID string
	Generation     uint64
	WorkspaceID    string
	WorkspacePath  string
	ProcessUID     uint32
	ProcessGID     uint32
	// Workspace quota evidence is populated by the Host Agent from its
	// authoritative scratch provider, never from the Backend request.
	WorkspaceQuotaEnforced   bool
	WorkspaceQuotaLimitBytes uint64
	WorkspaceQuotaUsageBytes uint64
	WorkspaceQgroupID        string
	Language                 string
	Profile                  string
	PolicyVersion            string
	DeadlineAt               time.Time
	Limits                   Limits
	Artifact                 ArtifactConfiguration
	// Plan is populated by BuildExecutor from the trusted registry and strategy
	// catalog immediately before the sandbox call. It is never decoded from the
	// Backend request/config payload. Sandbox implementations must treat it as
	// read-only; the executor passes defensive copies at the interface boundary.
	Plan         BuildPlan
	Source       []byte
	SourceSHA256 [sha256.Size]byte
}

type InputError struct {
	Code       string
	Kind       FailureKind
	Underlying error
}

func (e *InputError) Error() string {
	if e.Underlying != nil {
		return e.Code + ": " + e.Underlying.Error()
	}
	return e.Code
}

func (e *InputError) Unwrap() error { return e.Underlying }

func invalidConfiguration(code string, cause error) error {
	return &InputError{Code: code, Kind: FailureConfigurationError, Underlying: cause}
}

func invalidSource(code string) error {
	return &InputError{Code: code, Kind: FailureSystemError}
}

// ValidateBuildInput parses and validates the immutable source/config returned
// by FetchBuildInput. It checks identity, supported profile, resource limits,
// toolchain digests and the source digest before any sandbox sees the input.
func ValidateBuildInput(raw BackendBuildInput) (Input, error) {
	var config ImmutableConfiguration
	decoder := json.NewDecoder(bytes.NewReader(raw.ImmutableConfig))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&config); err != nil {
		return Input{}, invalidConfiguration("BUILD_CONFIG_INVALID_JSON", err)
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		if err == nil {
			return Input{}, invalidConfiguration("BUILD_CONFIG_TRAILING_DATA", nil)
		}
		return Input{}, invalidConfiguration("BUILD_CONFIG_INVALID_JSON", err)
	}
	if config.SchemaVersion != 1 {
		return Input{}, invalidConfiguration("BUILD_CONFIG_VERSION_UNSUPPORTED", nil)
	}
	for name, value := range map[string]string{
		"execution_id": config.ExecutionID, "build_job_id": config.BuildJobID, "build_attempt_id": config.BuildAttemptID,
	} {
		if !uuidPattern.MatchString(value) {
			return Input{}, invalidConfiguration("BUILD_"+strings.ToUpper(name)+"_INVALID", nil)
		}
	}
	generation, err := strconv.ParseUint(config.FencingGeneration, 10, 64)
	if err != nil || generation == 0 {
		return Input{}, invalidConfiguration("BUILD_GENERATION_INVALID", err)
	}
	if !uuidPattern.MatchString(raw.ClaimedAttempt.ExecutionID) || !uuidPattern.MatchString(raw.ClaimedAttempt.BuildJobID) ||
		!uuidPattern.MatchString(raw.ClaimedAttempt.BuildAttemptID) || raw.ClaimedAttempt.Generation == 0 {
		return Input{}, invalidConfiguration("BUILD_CLAIM_IDENTITY_INVALID", nil)
	}
	if config.ExecutionID != raw.ClaimedAttempt.ExecutionID || config.BuildJobID != raw.ClaimedAttempt.BuildJobID ||
		config.BuildAttemptID != raw.ClaimedAttempt.BuildAttemptID || generation != raw.ClaimedAttempt.Generation {
		return Input{}, invalidConfiguration("BUILD_CONFIG_CLAIM_MISMATCH", nil)
	}
	if raw.Language != config.Language {
		return Input{}, invalidConfiguration("BUILD_LANGUAGE_MISMATCH", nil)
	}
	if !profilePattern.MatchString(raw.ClaimedProfile) || raw.ClaimedProfile != config.TargetProfile {
		return Input{}, invalidConfiguration("BUILD_PROFILE_CLAIM_MISMATCH", nil)
	}
	if !languagePattern.MatchString(config.Language) {
		return Input{}, invalidConfiguration("BUILD_LANGUAGE_INVALID", nil)
	}
	if strings.TrimSpace(config.PolicyVersion) == "" {
		return Input{}, invalidConfiguration("BUILD_POLICY_VERSION_MISSING", nil)
	}
	if config.Limits.TimeLimitMs == 0 || config.Limits.MemoryLimitMiB == 0 || config.Limits.OutputLimitBytes == 0 {
		return Input{}, invalidConfiguration("BUILD_LIMITS_INVALID", nil)
	}
	if _, err := parseDigest(config.Artifact.ToolchainHash); err != nil {
		return Input{}, invalidConfiguration("BUILD_TOOLCHAIN_DIGEST_INVALID", err)
	}
	if _, err := parseDigest(config.Artifact.RuntimeHash); err != nil {
		return Input{}, invalidConfiguration("BUILD_RUNTIME_DIGEST_INVALID", err)
	}
	if config.Artifact.Platform != "linux/amd64" && config.Artifact.Platform != "linux/arm64" {
		return Input{}, invalidConfiguration("BUILD_PLATFORM_UNSUPPORTED", nil)
	}

	if !profilePattern.MatchString(config.TargetProfile) || !profilePattern.MatchString(config.Artifact.ABIProfile) {
		return Input{}, invalidConfiguration("BUILD_PROFILE_INVALID", nil)
	}
	if len(raw.Source) == 0 || len(raw.Source) > maxSourceBytes || !utf8.Valid(raw.Source) {
		return Input{}, invalidConfiguration("BUILD_SOURCE_INVALID", nil)
	}
	if len(raw.ExpectedSHA256) != sha256.Size {
		return Input{}, invalidSource("BUILD_SOURCE_DIGEST_INVALID")
	}
	actual := sha256.Sum256(raw.Source)
	if !bytes.Equal(actual[:], raw.ExpectedSHA256) {
		return Input{}, invalidSource("BUILD_SOURCE_DIGEST_MISMATCH")
	}
	deadlineAt, err := time.Parse(time.RFC3339Nano, config.DeadlineAt)
	if err != nil {
		return Input{}, invalidConfiguration("BUILD_DEADLINE_INVALID", err)
	}
	return Input{
		ExecutionID: raw.ClaimedAttempt.ExecutionID, BuildJobID: raw.ClaimedAttempt.BuildJobID,
		BuildAttemptID: raw.ClaimedAttempt.BuildAttemptID,
		Generation:     raw.ClaimedAttempt.Generation, Language: raw.Language, Profile: raw.ClaimedProfile,
		PolicyVersion: config.PolicyVersion, DeadlineAt: deadlineAt, Limits: config.Limits,
		Artifact: config.Artifact, Source: bytes.Clone(raw.Source), SourceSHA256: actual,
	}, nil
}

func parseDigest(value string) ([]byte, error) {
	if !strings.HasPrefix(value, "sha256:") || len(value) != len("sha256:")+sha256.Size*2 {
		return nil, fmt.Errorf("expected sha256 digest")
	}
	hexPart := strings.TrimPrefix(value, "sha256:")
	for i := 0; i < len(hexPart); i++ {
		c := hexPart[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return nil, fmt.Errorf("invalid sha256 digest")
		}
	}
	decoded, err := hex.DecodeString(hexPart)
	if err != nil || len(decoded) != sha256.Size {
		return nil, fmt.Errorf("invalid sha256 digest")
	}
	return decoded, nil
}
