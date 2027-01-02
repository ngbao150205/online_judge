package build

import (
	"math"
	"path"
	"regexp"
	"strings"
	"time"
)

// ToolchainKey is the complete identity of an approved compiler/runtime
// profile. ToolchainVersion is supplied by the registered strategy, not by
// the request payload.
type ToolchainKey struct {
	Language         string
	Profile          string
	Platform         string
	ToolchainVersion string
}

type ArgumentKind string

const (
	ArgumentLiteral ArgumentKind = "LITERAL"
	ArgumentSource  ArgumentKind = "SOURCE_FILE"
	ArgumentOutput  ArgumentKind = "OUTPUT_FILE"
)

// ArgumentSpec is trusted profile data. Paths are typed references, never
// shell fragments or caller-controlled filenames.
type ArgumentSpec struct {
	Kind  ArgumentKind
	Value string
}

type EnvironmentVariable struct {
	Name  string
	Value string
}

type ArtifactOutputSpec struct {
	Kind  string
	Paths []string
}

// ResourcePolicy contains a profile's maxima and the effective policy copied
// into BuildPlan. All zero values are invalid for an executable profile.
type ResourcePolicy struct {
	WallTimeLimitMs    uint64
	MemoryLimitMiB     uint64
	MemorySwapLimitMiB uint64
	CPUQuotaMilli      uint64
	CPUTimeLimitMs     uint64
	DiskLimitMiB       uint64
	PIDsLimit          uint64
	OutputLimitBytes   uint64
	ArtifactLimitBytes uint64
}

type ToolchainProfile struct {
	Key                      ToolchainKey
	ImageReference           string
	ImageDigest              string
	RuntimeDigest            string
	ToolchainIdentity        string
	ProfileRevision          string
	ABIProfile               string
	Architecture             string
	Executable               string
	Arguments                []ArgumentSpec
	Environment              []EnvironmentVariable
	WorkingDirectory         string
	SourceFilename           string
	Artifact                 ArtifactOutputSpec
	SourceRejectionExitCodes []int
	Resources                ResourcePolicy
}

// ToolchainRegistry only contains profiles explicitly supplied by trusted
// process configuration. It deliberately has no implicit or mutable-tag
// fallback profile.
type ToolchainRegistry struct {
	profiles       map[ToolchainKey]ToolchainProfile
	hostMax        ResourcePolicy
	targetPlatform string
}

// PinnedImageDigest validates an OCI image reference pinned by sha256 digest
// and returns the exact digest suffix. Mutable tags are never accepted for
// build toolchain configuration.
func PinnedImageDigest(imageReference string) (string, error) {
	imageReference = strings.TrimSpace(imageReference)
	if !safeImageReference.MatchString(imageReference) {
		return "", invalidConfiguration("BUILD_TOOLCHAIN_IMAGE_REFERENCE_UNPINNED", nil)
	}
	idx := strings.LastIndex(imageReference, "@")
	if idx <= 0 {
		return "", invalidConfiguration("BUILD_TOOLCHAIN_IMAGE_REFERENCE_UNPINNED", nil)
	}
	digest := imageReference[idx+1:]
	if _, err := parseDigest(digest); err != nil {
		return "", invalidConfiguration("BUILD_TOOLCHAIN_IMAGE_DIGEST_INVALID", err)
	}
	return digest, nil
}

func expectedArchitectureForPlatform(platform string) (string, bool) {
	switch platform {
	case "linux/amd64":
		return "amd64", true
	case "linux/arm64":
		return "arm64", true
	default:
		return "", false
	}
}

func NewToolchainRegistry(profiles []ToolchainProfile, hostMax ResourcePolicy) (*ToolchainRegistry, error) {
	return NewToolchainRegistryForPlatform(profiles, hostMax, "linux/amd64")
}

// NewToolchainRegistryForPlatform binds registry resolution to a single supported
// target platform (defaulting to linux/amd64 when empty) and requires matching arch.
func NewToolchainRegistryForPlatform(profiles []ToolchainProfile, hostMax ResourcePolicy, targetPlatform string) (*ToolchainRegistry, error) {
	if strings.TrimSpace(targetPlatform) == "" {
		targetPlatform = "linux/amd64"
	}
	if _, ok := expectedArchitectureForPlatform(targetPlatform); !ok {
		return nil, invalidConfiguration("BUILD_TOOLCHAIN_PLATFORM_INVALID", nil)
	}
	if !validResourcePolicy(hostMax) {
		return nil, invalidConfiguration("BUILD_HOST_RESOURCE_POLICY_INVALID", nil)
	}
	registry := &ToolchainRegistry{profiles: make(map[ToolchainKey]ToolchainProfile, len(profiles)), hostMax: hostMax, targetPlatform: targetPlatform}
	for _, profile := range profiles {
		if profile.Key.Language == "" || profile.Key.Profile == "" || profile.Key.Platform == "" || profile.Key.ToolchainVersion == "" {
			return nil, invalidConfiguration("BUILD_TOOLCHAIN_KEY_INVALID", nil)
		}
		if _, exists := registry.profiles[profile.Key]; exists {
			return nil, invalidConfiguration("BUILD_TOOLCHAIN_PROFILE_DUPLICATE", nil)
		}
		registry.profiles[profile.Key] = cloneProfile(profile)
	}
	return registry, nil
}

// Resolve verifies the exact strategy-selected key and binds it to the
// immutable artifact metadata returned by Backend. No request field can
// supply or override the image, command, environment, or resource profile.
func (r *ToolchainRegistry) Resolve(key ToolchainKey, input Input) (ToolchainProfile, error) {
	if r == nil {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_REGISTRY_UNAVAILABLE", nil)
	}
	profile, ok := r.profiles[key]
	if !ok {
		for candidate := range r.profiles {
			if candidate.Language == key.Language && candidate.Profile == key.Profile && candidate.Platform == key.Platform {
				return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_VERSION_MISMATCH", nil)
			}
		}
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_PROFILE_NOT_FOUND", nil)
	}
	if profile.Key != key || key.Language != input.Language || key.Profile != input.Profile || key.Platform != input.Artifact.Platform {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_KEY_MISMATCH", nil)
	}
	if profile.ImageDigest == "" || profile.RuntimeDigest == "" || profile.ImageReference == "" {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_IMAGE_DIGEST_MISSING", nil)
	}
	if _, err := parseDigest(profile.ImageDigest); err != nil {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_IMAGE_DIGEST_INVALID", err)
	}
	if _, err := parseDigest(profile.RuntimeDigest); err != nil {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_RUNTIME_DIGEST_INVALID", err)
	}
	if !safeImageReference.MatchString(profile.ImageReference) || !strings.HasSuffix(profile.ImageReference, "@"+profile.ImageDigest) {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_IMAGE_REFERENCE_UNPINNED", nil)
	}
	if input.Artifact.ToolchainHash != profile.ImageDigest || input.Artifact.RuntimeHash != profile.RuntimeDigest {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_DIGEST_MISMATCH", nil)
	}
	targetPlatform := r.targetPlatform
	if targetPlatform == "" {
		targetPlatform = "linux/amd64"
	}
	wantArch, ok := expectedArchitectureForPlatform(targetPlatform)
	if !ok || profile.ABIProfile == "" || profile.ABIProfile != input.Artifact.ABIProfile || profile.Architecture != wantArch {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_ABI_MISMATCH", nil)
	}
	if profile.ToolchainIdentity == "" || profile.Key.Platform != targetPlatform {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_IDENTITY_INVALID", nil)
	}
	if profile.ProfileRevision == "" {
		return ToolchainProfile{}, invalidConfiguration("BUILD_TOOLCHAIN_PROFILE_REVISION_MISSING", nil)
	}
	if err := validateProfile(profile, r.hostMax); err != nil {
		return ToolchainProfile{}, err
	}
	return cloneProfile(profile), nil
}

// ValidatePlan runs at the executor boundary as well as during built-in plan
// construction. Strategies are trusted code, but the sandbox boundary still
// rejects malformed or mutated commands before launching anything.
func (r *ToolchainRegistry) ValidatePlan(plan BuildPlan, profile ToolchainProfile, input Input) error {
	if r == nil {
		return invalidConfiguration("BUILD_TOOLCHAIN_REGISTRY_UNAVAILABLE", nil)
	}
	return validateBuildPlan(plan, profile, input, r.hostMax)
}

func validateProfile(profile ToolchainProfile, hostMax ResourcePolicy) error {
	if !safeExecutable.MatchString(profile.Executable) {
		return invalidConfiguration("BUILD_TOOLCHAIN_EXECUTABLE_INVALID", nil)
	}
	if profile.WorkingDirectory != "/workspace" || !safeFilename(profile.SourceFilename) {
		return invalidConfiguration("BUILD_TOOLCHAIN_SOURCE_LAYOUT_INVALID", nil)
	}
	if len(profile.Arguments) == 0 || len(profile.Artifact.Paths) != 1 || profile.Artifact.Kind == "" {
		return invalidConfiguration("BUILD_TOOLCHAIN_OUTPUT_SPEC_INVALID", nil)
	}
	if len(profile.SourceRejectionExitCodes) == 0 {
		return invalidConfiguration("BUILD_SOURCE_REJECTION_SEMANTICS_MISSING", nil)
	}
	seenExitCodes := make(map[int]struct{}, len(profile.SourceRejectionExitCodes))
	for _, code := range profile.SourceRejectionExitCodes {
		if code <= 0 {
			return invalidConfiguration("BUILD_SOURCE_REJECTION_SEMANTICS_INVALID", nil)
		}
		if _, exists := seenExitCodes[code]; exists {
			return invalidConfiguration("BUILD_SOURCE_REJECTION_SEMANTICS_DUPLICATE", nil)
		}
		seenExitCodes[code] = struct{}{}
	}
	for _, arg := range profile.Arguments {
		switch arg.Kind {
		case ArgumentLiteral:
			if arg.Value == "" || strings.ContainsAny(arg.Value, "\x00\r\n") || strings.Contains(arg.Value, "${") {
				return invalidConfiguration("BUILD_TOOLCHAIN_ARGUMENT_INVALID", nil)
			}
		case ArgumentSource:
			if arg.Value != "" {
				return invalidConfiguration("BUILD_TOOLCHAIN_ARGUMENT_INVALID", nil)
			}
		case ArgumentOutput:
			if !safeRelativePath(arg.Value) || !contains(profile.Artifact.Paths, arg.Value) {
				return invalidConfiguration("BUILD_TOOLCHAIN_ARGUMENT_INVALID", nil)
			}
		default:
			return invalidConfiguration("BUILD_TOOLCHAIN_ARGUMENT_INVALID", nil)
		}
	}
	for _, output := range profile.Artifact.Paths {
		if !safeRelativePath(output) {
			return invalidConfiguration("BUILD_TOOLCHAIN_OUTPUT_PATH_INVALID", nil)
		}
	}
	seenEnv := make(map[string]struct{}, len(profile.Environment))
	for _, env := range profile.Environment {
		if !allowedEnvironment[env.Name] || env.Value == "" || strings.ContainsAny(env.Value, "\x00\r\n") {
			return invalidConfiguration("BUILD_TOOLCHAIN_ENVIRONMENT_INVALID", nil)
		}
		if _, exists := seenEnv[env.Name]; exists {
			return invalidConfiguration("BUILD_TOOLCHAIN_ENVIRONMENT_DUPLICATE", nil)
		}
		seenEnv[env.Name] = struct{}{}
	}
	if !validResourcePolicy(profile.Resources) || !withinPolicy(profile.Resources, hostMax) {
		return invalidConfiguration("BUILD_RESOURCE_POLICY_EXCEEDS_HOST", nil)
	}
	return nil
}

func validateBuildPlan(plan BuildPlan, profile ToolchainProfile, input Input, hostMax ResourcePolicy) error {
	if plan.Key != profile.Key || plan.ImageReference != profile.ImageReference || plan.ImageDigest != profile.ImageDigest ||
		plan.RuntimeDigest != profile.RuntimeDigest || plan.ToolchainIdentity != profile.ToolchainIdentity ||
		plan.ProfileRevision != profile.ProfileRevision || plan.SandboxPolicyRevision != input.PolicyVersion ||
		plan.ABIProfile != profile.ABIProfile || plan.Architecture != profile.Architecture ||
		plan.Executable != profile.Executable || plan.WorkingDirectory != profile.WorkingDirectory ||
		plan.SourceFilename != profile.SourceFilename || plan.Artifact.Kind != profile.Artifact.Kind {
		return invalidConfiguration("BUILD_PLAN_PROFILE_MISMATCH", nil)
	}
	if !sameInts(plan.SourceRejectionExitCodes, profile.SourceRejectionExitCodes) {
		return invalidConfiguration("BUILD_PLAN_REJECTION_SEMANTICS_INVALID", nil)
	}
	if !safeExecutable.MatchString(plan.Executable) || !safeFilename(plan.SourceFilename) || plan.WorkingDirectory != "/workspace" {
		return invalidConfiguration("BUILD_PLAN_INVALID", nil)
	}
	if _, err := parseDigest(plan.ImageDigest); err != nil || !safeImageReference.MatchString(plan.ImageReference) || !strings.HasSuffix(plan.ImageReference, "@"+plan.ImageDigest) {
		return invalidConfiguration("BUILD_PLAN_IMAGE_NOT_PINNED", err)
	}
	if len(plan.Arguments) != len(profile.Arguments) || len(plan.Environment) != len(profile.Environment) {
		return invalidConfiguration("BUILD_PLAN_COMMAND_MISMATCH", nil)
	}
	for i, arg := range profile.Arguments {
		want := arg.Value
		switch arg.Kind {
		case ArgumentSource:
			want = profile.SourceFilename
		case ArgumentOutput:
			want = arg.Value
		}
		if plan.Arguments[i] != want || strings.ContainsAny(plan.Arguments[i], "\x00\r\n") || strings.Contains(plan.Arguments[i], "${") {
			return invalidConfiguration("BUILD_PLAN_ARGUMENT_INVALID", nil)
		}
	}
	for i, env := range profile.Environment {
		if plan.Environment[i] != env.Name+"="+env.Value {
			return invalidConfiguration("BUILD_PLAN_ENVIRONMENT_INVALID", nil)
		}
	}
	if len(plan.Artifact.Paths) != len(profile.Artifact.Paths) {
		return invalidConfiguration("BUILD_PLAN_OUTPUT_INVALID", nil)
	}
	for i, output := range profile.Artifact.Paths {
		if plan.Artifact.Paths[i] != output || !safeRelativePath(plan.Artifact.Paths[i]) {
			return invalidConfiguration("BUILD_PLAN_OUTPUT_INVALID", nil)
		}
	}
	expectedResources := profile.Resources
	expectedResources.WallTimeLimitMs = input.Limits.TimeLimitMs
	expectedResources.MemoryLimitMiB = input.Limits.MemoryLimitMiB
	expectedResources.MemorySwapLimitMiB = input.Limits.MemoryLimitMiB // equal memory disables container swap.
	expectedResources.OutputLimitBytes = input.Limits.OutputLimitBytes
	if !validResourcePolicy(plan.Resources) || plan.Resources != expectedResources ||
		!withinPolicy(plan.Resources, profile.Resources) || !withinPolicy(plan.Resources, hostMax) {
		return invalidConfiguration("BUILD_RESOURCE_POLICY_INVALID", nil)
	}
	return nil
}

func validResourcePolicy(p ResourcePolicy) bool {
	return p.WallTimeLimitMs > 0 && p.WallTimeLimitMs <= uint64(math.MaxInt64/int64(time.Millisecond)) &&
		p.MemoryLimitMiB > 0 && p.MemoryLimitMiB <= uint64(math.MaxInt64/(1024*1024)) &&
		p.MemorySwapLimitMiB >= p.MemoryLimitMiB && p.MemorySwapLimitMiB <= uint64(math.MaxInt64/(1024*1024)) &&
		p.CPUQuotaMilli > 0 && p.CPUTimeLimitMs > 0 && p.DiskLimitMiB > 0 && p.PIDsLimit > 0 &&
		p.CPUQuotaMilli <= uint64(math.MaxInt64/1_000_000) && p.PIDsLimit <= math.MaxInt64 &&
		p.DiskLimitMiB <= ^uint64(0)/(1024*1024) &&
		p.OutputLimitBytes > 0 && p.OutputLimitBytes < uint64(math.MaxInt64) &&
		p.ArtifactLimitBytes > 0 && p.ArtifactLimitBytes < uint64(math.MaxInt64)
}

func withinPolicy(value, maximum ResourcePolicy) bool {
	return value.WallTimeLimitMs <= maximum.WallTimeLimitMs && value.MemoryLimitMiB <= maximum.MemoryLimitMiB &&
		value.MemorySwapLimitMiB <= maximum.MemorySwapLimitMiB &&
		value.CPUQuotaMilli <= maximum.CPUQuotaMilli && value.CPUTimeLimitMs <= maximum.CPUTimeLimitMs &&
		value.DiskLimitMiB <= maximum.DiskLimitMiB && value.PIDsLimit <= maximum.PIDsLimit && value.OutputLimitBytes <= maximum.OutputLimitBytes &&
		value.ArtifactLimitBytes <= maximum.ArtifactLimitBytes
}

func cloneProfile(p ToolchainProfile) ToolchainProfile {
	p.Arguments = append([]ArgumentSpec(nil), p.Arguments...)
	p.Environment = append([]EnvironmentVariable(nil), p.Environment...)
	p.Artifact.Paths = append([]string(nil), p.Artifact.Paths...)
	p.SourceRejectionExitCodes = append([]int(nil), p.SourceRejectionExitCodes...)
	return p
}

func safeFilename(value string) bool {
	return value != "" && path.Base(value) == value && value != "." && value != ".." && !strings.ContainsAny(value, "/\\\x00\r\n")
}

func safeRelativePath(value string) bool {
	return value != "" && !path.IsAbs(value) && path.Clean(value) == value && value != "." && !strings.HasPrefix(value, "../") && !strings.ContainsAny(value, "\\\x00\r\n")
}

func contains(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}

var (
	safeExecutable     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._+-]*$`)
	safeImageReference = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9./:_-]*@sha256:[a-f0-9]{64}$`)
	allowedEnvironment = map[string]bool{"PATH": true, "LANG": true, "LC_ALL": true, "HOME": true, "TMPDIR": true, "UV_THREADPOOL_SIZE": true, "GOPROXY": true, "CGO_ENABLED": true, "GOCACHE": true, "GOPATH": true, "GOMAXPROCS": true, "GOTOOLCHAIN": true, "GO111MODULE": true}
)
