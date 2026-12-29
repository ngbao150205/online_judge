package build

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func registryForTest(t *testing.T, mutate func(*ToolchainProfile), strategies ...BuildStrategy) (*ToolchainRegistry, *StrategyRegistry) {
	t.Helper()
	resources := ResourcePolicy{WallTimeLimitMs: 10000, MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024,
		CPUQuotaMilli: 1000, CPUTimeLimitMs: 10000, DiskLimitMiB: 128, PIDsLimit: 64,
		OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20}
	hostMax := ResourcePolicy{WallTimeLimitMs: 30000, MemoryLimitMiB: 2048, MemorySwapLimitMiB: 2048,
		CPUQuotaMilli: 2000, CPUTimeLimitMs: 30000, DiskLimitMiB: 512, PIDsLimit: 256,
		OutputLimitBytes: 4 << 20, ArtifactLimitBytes: 64 << 20}
	digest := "sha256:" + strings.Repeat("0", 64) // synthetic test fixture only.
	profiles := BuiltinToolchainProfiles("registry.example.test/judge/cpp@"+digest, digest,
		"registry.example.test/judge/python@"+digest, digest, resources)
	if mutate != nil {
		mutate(&profiles[0])
	}
	registry, err := NewToolchainRegistry(profiles, hostMax)
	if err != nil {
		t.Fatal(err)
	}
	if strategies == nil {
		var strategyRegistry *StrategyRegistry
		strategyRegistry, err = NewDefaultStrategyRegistry()
		if err != nil {
			t.Fatal(err)
		}
		return registry, strategyRegistry
	}
	strategyRegistry, err := NewStrategyRegistry(strategies...)
	if err != nil {
		t.Fatal(err)
	}
	return registry, strategyRegistry
}

func TestToolchainRegistryResolvesExactApprovedProfile(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, err := ValidateBuildInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	registry, _ := registryForTest(t, nil)
	profile, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: input.Profile,
		Platform: input.Artifact.Platform, ToolchainVersion: "14"}, input)
	if err != nil {
		t.Fatal(err)
	}
	if profile.Executable != "g++" || profile.SourceFilename != "main.cpp" || profile.ImageDigest != input.Artifact.ToolchainHash {
		t.Fatalf("resolved profile mismatch: %+v", profile)
	}
}

func TestToolchainRegistryRejectsMissingDigest(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, _ := ValidateBuildInput(raw)
	registry, _ := registryForTest(t, func(profile *ToolchainProfile) {
		profile.ImageDigest = ""
		profile.ImageReference = ""
	})
	_, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: input.Profile, Platform: input.Artifact.Platform, ToolchainVersion: "14"}, input)
	assertInputError(t, err, "BUILD_TOOLCHAIN_IMAGE_DIGEST_MISSING")
}

func TestToolchainRegistryRejectsDigestMismatch(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, _ := ValidateBuildInput(raw)
	registry, _ := registryForTest(t, func(profile *ToolchainProfile) {
		profile.ImageDigest = "sha256:" + strings.Repeat("1", 64)
		profile.RuntimeDigest = profile.ImageDigest
		profile.ImageReference = "registry.example.test/judge/cpp@" + profile.ImageDigest
	})
	_, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: input.Profile, Platform: input.Artifact.Platform, ToolchainVersion: "14"}, input)
	assertInputError(t, err, "BUILD_TOOLCHAIN_DIGEST_MISMATCH")
}

func TestToolchainRegistryRejectsProfileVersionMismatch(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, _ := ValidateBuildInput(raw)
	registry, _ := registryForTest(t, func(profile *ToolchainProfile) { profile.Key.ToolchainVersion = "13" })
	_, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: input.Profile, Platform: input.Artifact.Platform, ToolchainVersion: "14"}, input)
	assertInputError(t, err, "BUILD_TOOLCHAIN_VERSION_MISMATCH")
}

func TestToolchainRegistryRejectsUnsupportedProfile(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, _ := ValidateBuildInput(raw)
	registry, _ := registryForTest(t, nil)
	_, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: "linux-amd64-cpp-unknown",
		Platform: input.Artifact.Platform, ToolchainVersion: "14"}, input)
	assertInputError(t, err, "BUILD_TOOLCHAIN_PROFILE_NOT_FOUND")
}

func TestToolchainRegistryRejectsInvalidProfileFields(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*ToolchainProfile)
		code   string
	}{
		{name: "executable", mutate: func(p *ToolchainProfile) { p.Executable = "sh -c" }, code: "BUILD_TOOLCHAIN_EXECUTABLE_INVALID"},
		{name: "arguments", mutate: func(p *ToolchainProfile) {
			p.Arguments[0] = ArgumentSpec{Kind: ArgumentLiteral, Value: "bad\nargument"}
		}, code: "BUILD_TOOLCHAIN_ARGUMENT_INVALID"},
		{name: "source filename", mutate: func(p *ToolchainProfile) { p.SourceFilename = "../main.cpp" }, code: "BUILD_TOOLCHAIN_SOURCE_LAYOUT_INVALID"},
		{name: "resource policy", mutate: func(p *ToolchainProfile) { p.Resources.MemoryLimitMiB = 4096 }, code: "BUILD_RESOURCE_POLICY_EXCEEDS_HOST"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			raw := validBackendInput(t, "cpp")
			input, _ := ValidateBuildInput(raw)
			registry, _ := registryForTest(t, test.mutate)
			_, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: input.Profile, Platform: input.Artifact.Platform, ToolchainVersion: "14"}, input)
			assertInputError(t, err, test.code)
		})
	}
}

func TestBuiltinStrategiesProduceLanguageSpecificPlans(t *testing.T) {
	for _, language := range []string{"cpp", "python"} {
		t.Run(language, func(t *testing.T) {
			sandbox := &fakeSandbox{result: SandboxResult{Evidence: settledEvidence()}}
			result := testBuildExecutor(t, sandbox).Execute(context.Background(), validBackendInput(t, language))
			if result.Disposition != DispositionSucceeded || sandbox.calls != 1 {
				t.Fatalf("result=%+v calls=%d", result, sandbox.calls)
			}
			plan := sandbox.input.Plan
			if plan.ImageDigest == "" || plan.WorkingDirectory != "/workspace" || len(plan.Arguments) == 0 {
				t.Fatalf("incomplete BuildPlan: %+v", plan)
			}
			if language == "cpp" {
				want := []string{"-std=c++20", "-O2", "-pipe", "main.cpp", "-o", "solution"}
				if plan.Executable != "g++" || !sameStrings(plan.Arguments, want) || plan.Artifact.Kind != "EXECUTABLE" {
					t.Fatalf("unexpected C++ plan: %+v", plan)
				}
			} else {
				want := []string{"-m", "py_compile", "main.py"}
				if plan.Executable != "python3.12" || !sameStrings(plan.Arguments, want) || plan.Artifact.Kind != "SOURCE" || !sameStrings(plan.Artifact.Paths, []string{"main.py"}) {
					t.Fatalf("unexpected Python plan: %+v", plan)
				}
			}
		})
	}
}

type invalidPlanStrategy struct{ CppGCC14Strategy }

func (invalidPlanStrategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	plan, err := (CppGCC14Strategy{}).CreatePlan(profile, input)
	if err == nil {
		plan.Executable = "sh"
	}
	return plan, err
}

type resourceMutatingStrategy struct {
	CppGCC14Strategy
	mutate func(*BuildPlan)
}

func (s resourceMutatingStrategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	plan, err := (CppGCC14Strategy{}).CreatePlan(profile, input)
	if err == nil {
		s.mutate(&plan)
	}
	return plan, err
}

func TestBuildExecutorRejectsZeroResourcePlanFields(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*BuildPlan)
	}{
		{name: "zero CPU quota", mutate: func(plan *BuildPlan) { plan.Resources.CPUQuotaMilli = 0 }},
		{name: "zero CPU time", mutate: func(plan *BuildPlan) { plan.Resources.CPUTimeLimitMs = 0 }},
		{name: "zero disk limit", mutate: func(plan *BuildPlan) { plan.Resources.DiskLimitMiB = 0 }},
		{name: "zero artifact limit", mutate: func(plan *BuildPlan) { plan.Resources.ArtifactLimitBytes = 0 }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			sandbox := &fakeSandbox{}
			strategy := resourceMutatingStrategy{mutate: test.mutate}
			registry, strategies := registryForTest(t, nil, strategy)
			result := (BuildExecutor{Sandbox: sandbox, Toolchains: registry, Strategies: strategies}).Execute(context.Background(), validBackendInput(t, "cpp"))
			if result.FailureKind != FailureConfigurationError || result.FailureCode != "BUILD_RESOURCE_POLICY_INVALID" || sandbox.calls != 0 {
				t.Fatalf("invalid resource plan reached sandbox: result=%+v calls=%d", result, sandbox.calls)
			}
		})
	}
}

func TestBuildExecutorRejectsInvalidStrategyPlanBeforeSandbox(t *testing.T) {
	sandbox := &fakeSandbox{}
	registry, strategies := registryForTest(t, nil, invalidPlanStrategy{})
	result := (BuildExecutor{Sandbox: sandbox, Toolchains: registry, Strategies: strategies}).Execute(context.Background(), validBackendInput(t, "cpp"))
	if result.FailureKind != FailureConfigurationError || result.FailureCode != "BUILD_PLAN_PROFILE_MISMATCH" || sandbox.calls != 0 {
		t.Fatalf("invalid plan reached sandbox: result=%+v calls=%d", result, sandbox.calls)
	}
}

func TestBuildExecutorRejectsMissingStrategy(t *testing.T) {
	sandbox := &fakeSandbox{}
	registry, strategies := registryForTest(t, nil)
	strategies, err := NewStrategyRegistry()
	if err != nil {
		t.Fatal(err)
	}
	result := (BuildExecutor{Sandbox: sandbox, Toolchains: registry, Strategies: strategies}).Execute(context.Background(), validBackendInput(t, "cpp"))
	if result.FailureKind != FailureConfigurationError || result.FailureCode != "BUILD_STRATEGY_NOT_FOUND" || sandbox.calls != 0 {
		t.Fatalf("missing strategy was not rejected: %+v", result)
	}
}

func TestBuildExecutorDoesNotAcceptPlanOrCommandFromBackendConfig(t *testing.T) {
	tests := map[string]func(map[string]json.RawMessage){
		"backend supplied plan": func(config map[string]json.RawMessage) {
			config["plan"] = json.RawMessage(
				`{"executable":"sh","arguments":["-c","touch /host"]}`,
			)
		},
		"backend supplied executable": func(config map[string]json.RawMessage) {
			config["executable"] = json.RawMessage(`"sh"`)
		},
	}

	for name, inject := range tests {
		t.Run(name, func(t *testing.T) {
			raw := validBackendInput(t, "cpp")

			var config map[string]json.RawMessage
			if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
				t.Fatal(err)
			}

			inject(config)

			encoded, err := json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			raw.ImmutableConfig = encoded

			sandbox := &fakeSandbox{
				result: SandboxResult{
					Evidence: settledEvidence(),
				},
			}

			result := testBuildExecutor(t, sandbox).Execute(
				context.Background(),
				raw,
			)

			if result.FailureKind != FailureConfigurationError ||
				result.FailureCode != "BUILD_CONFIG_INVALID_JSON" ||
				sandbox.calls != 0 {
				t.Fatalf(
					"backend-controlled build configuration was not rejected: result=%+v sandbox.calls=%d",
					result,
					sandbox.calls,
				)
			}
		})
	}
}

type mutatingSandbox struct{}

func (mutatingSandbox) RunBuild(_ context.Context, input Input) SandboxResult {
	input.Source[0] = 'X'
	input.Plan.Arguments[0] = "mutated"
	input.Plan.Environment[0] = "PATH=/host"
	input.Plan.Artifact.Paths[0] = "../../escape"
	return SandboxResult{Evidence: settledEvidence()}
}

func TestSandboxMutationCannotChangeRegistryOrAnotherExecution(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	registry, strategies := registryForTest(t, nil)
	executor := BuildExecutor{Sandbox: mutatingSandbox{}, Toolchains: registry, Strategies: strategies}
	if result := executor.Execute(context.Background(), raw); result.Disposition != DispositionSucceeded {
		t.Fatalf("first fake sandbox run failed: %+v", result)
	}
	if raw.Source[0] == 'X' {
		t.Fatal("sandbox mutation changed the original source buffer")
	}
	validated, err := ValidateBuildInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	profile, err := registry.Resolve(ToolchainKey{Language: "cpp", Profile: validated.Profile,
		Platform: validated.Artifact.Platform, ToolchainVersion: "14"}, validated)
	if err != nil {
		t.Fatal(err)
	}
	if profile.Arguments[0].Value != "-std=c++20" || profile.Environment[0].Value != "/usr/local/bin:/usr/bin:/bin" ||
		profile.Artifact.Paths[0] != "solution" {
		t.Fatalf("sandbox mutation changed registry data: %+v", profile)
	}
	nextSandbox := &fakeSandbox{result: SandboxResult{Evidence: settledEvidence()}}
	result := (BuildExecutor{Sandbox: nextSandbox, Toolchains: registry, Strategies: strategies}).Execute(context.Background(), raw)
	if result.Disposition != DispositionSucceeded || nextSandbox.input.Plan.Arguments[0] != "-std=c++20" ||
		nextSandbox.input.Plan.Environment[0] != "PATH=/usr/local/bin:/usr/bin:/bin" || nextSandbox.input.Plan.Artifact.Paths[0] != "solution" {
		t.Fatalf("sandbox mutation affected a later execution: result=%+v plan=%+v", result, nextSandbox.input.Plan)
	}
}

func TestBuildExecutorRejectsRequestedResourceLimitAboveProfile(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	var config ImmutableConfiguration
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config.Limits.MemoryLimitMiB = 2048
	raw.ImmutableConfig, _ = json.Marshal(config)
	sandbox := &fakeSandbox{}
	result := testBuildExecutor(t, sandbox).Execute(context.Background(), raw)
	if result.FailureKind != FailureConfigurationError || result.FailureCode != "BUILD_RESOURCE_POLICY_INVALID" || sandbox.calls != 0 {
		t.Fatalf("resource policy exceeded registry limits: result=%+v calls=%d", result, sandbox.calls)
	}
}

func assertInputError(t *testing.T, err error, code string) {
	t.Helper()
	inputErr, ok := err.(*InputError)
	if !ok || inputErr.Kind != FailureConfigurationError || inputErr.Code != code {
		t.Fatalf("got error %v; want configuration error %s", err, code)
	}
}
