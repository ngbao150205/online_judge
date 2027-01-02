package build

import (
	"fmt"
)

type BuildPlan struct {
	Key                      ToolchainKey
	ImageReference           string
	ImageDigest              string
	RuntimeDigest            string
	ToolchainIdentity        string
	ProfileRevision          string
	SandboxPolicyRevision    string
	ABIProfile               string
	Architecture             string
	Executable               string
	Arguments                []string
	Environment              []string
	WorkingDirectory         string
	SourceFilename           string
	Artifact                 ArtifactOutputSpec
	SourceRejectionExitCodes []int
	Resources                ResourcePolicy
}

// BuildStrategy turns a validated immutable input and trusted profile into a
// language-specific command plan. The sandbox consumes only BuildPlan and
// does not branch on Language.
type BuildStrategy interface {
	Language() string
	Profile() string
	ToolchainVersion() string
	CreatePlan(ToolchainProfile, Input) (BuildPlan, error)
}

type StrategyRegistry struct {
	strategies map[string]BuildStrategy
}

func NewStrategyRegistry(strategies ...BuildStrategy) (*StrategyRegistry, error) {
	registry := &StrategyRegistry{strategies: make(map[string]BuildStrategy, len(strategies))}
	for _, strategy := range strategies {
		if strategy == nil || strategy.Language() == "" || strategy.Profile() == "" || strategy.ToolchainVersion() == "" {
			return nil, invalidConfiguration("BUILD_STRATEGY_IDENTITY_INVALID", nil)
		}
		key := strategyKey(strategy.Language(), strategy.Profile())
		if _, exists := registry.strategies[key]; exists {
			return nil, invalidConfiguration("BUILD_STRATEGY_DUPLICATE", nil)
		}
		registry.strategies[key] = strategy
	}
	return registry, nil
}

func NewDefaultStrategyRegistry() (*StrategyRegistry, error) {
	return NewStrategyRegistry(CppGCC14Strategy{}, Python312Strategy{}, CGCC14Strategy{}, JavaScriptNode24Strategy{}, TypeScript59Strategy{}, JavaOpenJDK21Strategy{}, JavaOpenJDK21Arm64Strategy{}, GoStaticStrategy{}, GoStaticArm64Strategy{})
}

func (r *StrategyRegistry) Resolve(language, profile string) (BuildStrategy, error) {
	if r == nil {
		return nil, invalidConfiguration("BUILD_STRATEGY_REGISTRY_UNAVAILABLE", nil)
	}
	strategy, ok := r.strategies[strategyKey(language, profile)]
	if !ok {
		return nil, invalidConfiguration("BUILD_STRATEGY_NOT_FOUND", nil)
	}
	return strategy, nil
}

func strategyKey(language, profile string) string { return language + "\x00" + profile }

type CppGCC14Strategy struct{}

func (CppGCC14Strategy) Language() string         { return "cpp" }
func (CppGCC14Strategy) Profile() string          { return "linux-amd64-cpp-gcc14" }
func (CppGCC14Strategy) ToolchainVersion() string { return "14" }

func (CppGCC14Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	if profile.Key.Language != "cpp" || profile.Key.Profile != "linux-amd64-cpp-gcc14" ||
		profile.Key.ToolchainVersion != "14" || profile.Key.Platform != "linux/amd64" ||
		profile.ToolchainIdentity != "GCC 14" || profile.ABIProfile != "gcc-14-linux-amd64" ||
		profile.Executable != "g++" || profile.SourceFilename != "main.cpp" || profile.Artifact.Kind != "EXECUTABLE" ||
		!sameArguments(profile.Arguments, []ArgumentSpec{
			{Kind: ArgumentLiteral, Value: "-std=c++20"}, {Kind: ArgumentLiteral, Value: "-O2"},
			{Kind: ArgumentLiteral, Value: "-pipe"}, {Kind: ArgumentSource},
			{Kind: ArgumentLiteral, Value: "-o"}, {Kind: ArgumentOutput, Value: "solution"},
		}) || !sameStrings(profile.Artifact.Paths, []string{"solution"}) {
		return BuildPlan{}, invalidConfiguration("BUILD_CPP_GCC14_PROFILE_INVALID", nil)
	}
	return createBuildPlan(profile, input)
}

type CGCC14Strategy struct{}

func (CGCC14Strategy) Language() string         { return "c" }
func (CGCC14Strategy) Profile() string          { return "linux-amd64-c-gcc14" }
func (CGCC14Strategy) ToolchainVersion() string { return "14" }

func (CGCC14Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	if profile.Key.Language != "c" || profile.Key.Profile != "linux-amd64-c-gcc14" ||
		profile.Key.ToolchainVersion != "14" || profile.Key.Platform != "linux/amd64" ||
		profile.ToolchainIdentity != "GCC 14" || profile.ABIProfile != "gcc-14-linux-amd64" ||
		profile.Executable != "gcc" || profile.SourceFilename != "main.c" || profile.Artifact.Kind != "EXECUTABLE" ||
		!sameArguments(profile.Arguments, []ArgumentSpec{
			{Kind: ArgumentLiteral, Value: "-std=c17"}, {Kind: ArgumentLiteral, Value: "-O2"},
			{Kind: ArgumentSource},
			{Kind: ArgumentLiteral, Value: "-o"}, {Kind: ArgumentOutput, Value: "solution"},
		}) || !sameStrings(profile.Artifact.Paths, []string{"solution"}) {
		return BuildPlan{}, invalidConfiguration("BUILD_C_GCC14_PROFILE_INVALID", nil)
	}
	return createBuildPlan(profile, input)
}

type Python312Strategy struct{}

func (Python312Strategy) Language() string         { return "python" }
func (Python312Strategy) Profile() string          { return "linux-amd64-python312" }
func (Python312Strategy) ToolchainVersion() string { return "3.12" }

func (Python312Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	if profile.Key.Language != "python" || profile.Key.Profile != "linux-amd64-python312" ||
		profile.Key.ToolchainVersion != "3.12" || profile.Key.Platform != "linux/amd64" ||
		profile.ToolchainIdentity != "Python 3.12" || profile.ABIProfile != "python-3.12-linux-amd64" ||
		profile.Executable != "python3.12" || profile.SourceFilename != "main.py" || profile.Artifact.Kind != "SOURCE" ||
		!sameArguments(profile.Arguments, []ArgumentSpec{
			{Kind: ArgumentLiteral, Value: "-m"}, {Kind: ArgumentLiteral, Value: "py_compile"}, {Kind: ArgumentSource},
		}) || !sameStrings(profile.Artifact.Paths, []string{"main.py"}) {
		return BuildPlan{}, invalidConfiguration("BUILD_PYTHON_312_PROFILE_INVALID", nil)
	}
	// py_compile parses source without executing the user's program. The
	// artifact contract remains the original immutable main.py source.
	return createBuildPlan(profile, input)
}

func createBuildPlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	args := make([]string, 0, len(profile.Arguments))
	for _, arg := range profile.Arguments {
		switch arg.Kind {
		case ArgumentLiteral:
			args = append(args, arg.Value)
		case ArgumentSource:
			args = append(args, profile.SourceFilename)
		case ArgumentOutput:
			args = append(args, arg.Value)
		default:
			return BuildPlan{}, invalidConfiguration("BUILD_TOOLCHAIN_ARGUMENT_INVALID", nil)
		}
	}
	env := make([]string, 0, len(profile.Environment))
	for _, item := range profile.Environment {
		env = append(env, item.Name+"="+item.Value)
	}
	resources := profile.Resources
	resources.WallTimeLimitMs = input.Limits.TimeLimitMs
	resources.MemoryLimitMiB = input.Limits.MemoryLimitMiB
	resources.MemorySwapLimitMiB = input.Limits.MemoryLimitMiB
	resources.OutputLimitBytes = input.Limits.OutputLimitBytes
	plan := BuildPlan{
		Key: profile.Key, ImageReference: profile.ImageReference, ImageDigest: profile.ImageDigest,
		RuntimeDigest: profile.RuntimeDigest, ToolchainIdentity: profile.ToolchainIdentity,
		ProfileRevision: profile.ProfileRevision, SandboxPolicyRevision: input.PolicyVersion,
		ABIProfile: profile.ABIProfile, Architecture: profile.Architecture, Executable: profile.Executable,
		Arguments: args, Environment: env, WorkingDirectory: profile.WorkingDirectory,
		SourceFilename:           profile.SourceFilename,
		Artifact:                 ArtifactOutputSpec{Kind: profile.Artifact.Kind, Paths: append([]string(nil), profile.Artifact.Paths...)},
		SourceRejectionExitCodes: append([]int(nil), profile.SourceRejectionExitCodes...),
		Resources:                resources,
	}
	if err := validateBuildPlan(plan, profile, input, profile.Resources); err != nil {
		return BuildPlan{}, err
	}
	return clonePlan(plan), nil
}

func sameArguments(a, b []ArgumentSpec) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func sameInts(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func clonePlan(plan BuildPlan) BuildPlan {
	plan.Arguments = append([]string(nil), plan.Arguments...)
	plan.Environment = append([]string(nil), plan.Environment...)
	plan.Artifact.Paths = append([]string(nil), plan.Artifact.Paths...)
	plan.SourceRejectionExitCodes = append([]int(nil), plan.SourceRejectionExitCodes...)
	return plan
}

// Builtin profiles are created from trusted deployment configuration. Empty
// or invalid digests are intentionally retained as configuration errors at
// Resolve time; callers must never substitute a fabricated digest.
func BuiltinToolchainProfiles(cppImageReference, cppDigest, pythonImageReference, pythonDigest string, resources ResourcePolicy) []ToolchainProfile {
	return []ToolchainProfile{
		{
			Key:            ToolchainKey{Language: "cpp", Profile: "linux-amd64-cpp-gcc14", Platform: "linux/amd64", ToolchainVersion: "14"},
			ImageReference: cppImageReference, ImageDigest: cppDigest, RuntimeDigest: cppDigest,
			ToolchainIdentity: "GCC 14", ProfileRevision: "v1", ABIProfile: "gcc-14-linux-amd64", Architecture: "amd64", Executable: "g++",
			Arguments: []ArgumentSpec{{Kind: ArgumentLiteral, Value: "-std=c++20"}, {Kind: ArgumentLiteral, Value: "-O2"},
				{Kind: ArgumentLiteral, Value: "-pipe"}, {Kind: ArgumentSource}, {Kind: ArgumentLiteral, Value: "-o"},
				{Kind: ArgumentOutput, Value: "solution"}},
			Environment:      []EnvironmentVariable{{Name: "PATH", Value: "/usr/local/bin:/usr/bin:/bin"}, {Name: "LANG", Value: "C.UTF-8"}},
			WorkingDirectory: "/workspace", SourceFilename: "main.cpp",
			Artifact:                 ArtifactOutputSpec{Kind: "EXECUTABLE", Paths: []string{"solution"}},
			SourceRejectionExitCodes: []int{1}, Resources: resources,
		},
		{
			Key:            ToolchainKey{Language: "python", Profile: "linux-amd64-python312", Platform: "linux/amd64", ToolchainVersion: "3.12"},
			ImageReference: pythonImageReference, ImageDigest: pythonDigest, RuntimeDigest: pythonDigest,
			ToolchainIdentity: "Python 3.12", ProfileRevision: "v1", ABIProfile: "python-3.12-linux-amd64", Architecture: "amd64", Executable: "python3.12",
			Arguments:        []ArgumentSpec{{Kind: ArgumentLiteral, Value: "-m"}, {Kind: ArgumentLiteral, Value: "py_compile"}, {Kind: ArgumentSource}},
			Environment:      []EnvironmentVariable{{Name: "PATH", Value: "/usr/local/bin:/usr/bin:/bin"}, {Name: "LANG", Value: "C.UTF-8"}},
			WorkingDirectory: "/workspace", SourceFilename: "main.py",
			Artifact:                 ArtifactOutputSpec{Kind: "SOURCE", Paths: []string{"main.py"}},
			SourceRejectionExitCodes: []int{1}, Resources: resources,
		},
		{
			Key:            ToolchainKey{Language: "c", Profile: "linux-amd64-c-gcc14", Platform: "linux/amd64", ToolchainVersion: "14"},
			ImageReference: cppImageReference, ImageDigest: cppDigest, RuntimeDigest: cppDigest,
			ToolchainIdentity: "GCC 14", ProfileRevision: "v1", ABIProfile: "gcc-14-linux-amd64", Architecture: "amd64", Executable: "gcc",
			Arguments: []ArgumentSpec{{Kind: ArgumentLiteral, Value: "-std=c17"}, {Kind: ArgumentLiteral, Value: "-O2"},
				{Kind: ArgumentSource}, {Kind: ArgumentLiteral, Value: "-o"},
				{Kind: ArgumentOutput, Value: "solution"}},
			Environment:      []EnvironmentVariable{{Name: "PATH", Value: "/usr/local/bin:/usr/bin:/bin"}, {Name: "LANG", Value: "C.UTF-8"}},
			WorkingDirectory: "/workspace", SourceFilename: "main.c",
			Artifact:                 ArtifactOutputSpec{Kind: "EXECUTABLE", Paths: []string{"solution"}},
			SourceRejectionExitCodes: []int{1}, Resources: resources,
		},
	}
}

func (p BuildPlan) String() string {
	return fmt.Sprintf("%s/%s %s", p.Key.Language, p.Key.Profile, p.Executable)
}
