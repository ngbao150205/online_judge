package build

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestD2B5PinnedImageDigestAndParseDigest(t *testing.T) {
	validLower := "sha256:" + strings.Repeat("a", 64)
	got, err := PinnedImageDigest("  registry.example.test/judge/cpp@" + validLower + "  ")
	if err != nil || got != validLower {
		t.Fatalf("got (%q, %v); want (%q, nil)", got, err, validLower)
	}
	if _, err := parseDigest(validLower); err != nil {
		t.Fatalf("expected valid lowercase sha256 digest, got %v", err)
	}

	invalidRefs := []struct {
		name string
		ref  string
	}{
		{name: "empty", ref: ""},
		{name: "mutable_tag_14", ref: "docker.io/library/gcc:14"},
		{name: "mutable_tag_latest", ref: "docker.io/library/gcc:latest"},
		{name: "bare_repo_no_at", ref: "registry.example.test/judge/cpp"},
		{name: "wrong_algo_sha512", ref: "registry.example.test/judge/cpp@sha512:" + strings.Repeat("a", 128)},
		{name: "wrong_algo_md5", ref: "registry.example.test/judge/cpp@md5:" + strings.Repeat("a", 32)},
		{name: "short_63", ref: "registry.example.test/judge/cpp@sha256:" + strings.Repeat("a", 63)},
		{name: "long_65", ref: "registry.example.test/judge/cpp@sha256:" + strings.Repeat("a", 65)},
		{name: "non_hex_z", ref: "registry.example.test/judge/cpp@sha256:" + strings.Repeat("z", 64)},
		{name: "placeholder_deadbeef", ref: "registry.example.test/judge/cpp@sha256:deadbeef"},
		{name: "placeholder_fake", ref: "registry.example.test/judge/cpp@fake-digest"},
		{name: "uppercase_hex_all", ref: "registry.example.test/judge/cpp@sha256:" + strings.Repeat("A", 64)},
		{name: "uppercase_hex_mixed", ref: "registry.example.test/judge/cpp@sha256:A" + strings.Repeat("b", 63)},
	}
	for _, tc := range invalidRefs {
		t.Run("pinned/"+tc.name, func(t *testing.T) {
			_, err := PinnedImageDigest(tc.ref)
			assertInputError(t, err, "BUILD_TOOLCHAIN_IMAGE_REFERENCE_UNPINNED")
		})
	}

	invalidDigests := []string{
		"",
		"sha512:" + strings.Repeat("a", 128),
		"sha256:" + strings.Repeat("a", 63),
		"sha256:" + strings.Repeat("a", 65),
		"sha256:" + strings.Repeat("A", 64),
		"sha256:A" + strings.Repeat("b", 63),
		"sha256:" + strings.Repeat("g", 64),
		"deadbeef",
		"fake-digest",
	}
	for _, d := range invalidDigests {
		t.Run("parse/"+d, func(t *testing.T) {
			if _, err := parseDigest(d); err == nil {
				t.Fatalf("parseDigest(%q) succeeded; want error", d)
			}
		})
	}
}

func TestD2B5ToolchainRegistryFailClosed(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, err := ValidateBuildInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	key := ToolchainKey{
		Language:         "cpp",
		Profile:          input.Profile,
		Platform:         input.Artifact.Platform,
		ToolchainVersion: "14",
	}

	t.Run("nil_registry", func(t *testing.T) {
		var r *ToolchainRegistry
		_, err := r.Resolve(key, input)
		assertInputError(t, err, "BUILD_TOOLCHAIN_REGISTRY_UNAVAILABLE")
	})

	cases := []struct {
		name   string
		mutate func(*ToolchainProfile)
		code   string
	}{
		{name: "runtime_digest_missing", mutate: func(p *ToolchainProfile) { p.RuntimeDigest = "" }, code: "BUILD_TOOLCHAIN_IMAGE_DIGEST_MISSING"},
		{name: "runtime_digest_uppercase", mutate: func(p *ToolchainProfile) { p.RuntimeDigest = "sha256:" + strings.Repeat("A", 64) }, code: "BUILD_TOOLCHAIN_RUNTIME_DIGEST_INVALID"},
		{name: "image_digest_uppercase", mutate: func(p *ToolchainProfile) {
			upper := "sha256:" + strings.Repeat("A", 64)
			p.ImageDigest = upper
			p.ImageReference = "registry.example.test/judge/cpp@" + upper
		}, code: "BUILD_TOOLCHAIN_IMAGE_DIGEST_INVALID"},
		{name: "image_ref_digest_mismatch", mutate: func(p *ToolchainProfile) {
			p.ImageReference = "registry.example.test/judge/cpp@sha256:" + strings.Repeat("1", 64)
		}, code: "BUILD_TOOLCHAIN_IMAGE_REFERENCE_UNPINNED"},
		{name: "image_ref_mutable_tag", mutate: func(p *ToolchainProfile) {
			p.ImageReference = "registry.example.test/judge/cpp:latest"
		}, code: "BUILD_TOOLCHAIN_IMAGE_REFERENCE_UNPINNED"},
		{name: "runtime_digest_mismatch", mutate: func(p *ToolchainProfile) {
			p.RuntimeDigest = "sha256:" + strings.Repeat("2", 64)
		}, code: "BUILD_TOOLCHAIN_DIGEST_MISMATCH"},
		{name: "abi_profile_mismatch", mutate: func(p *ToolchainProfile) { p.ABIProfile = "other-abi" }, code: "BUILD_TOOLCHAIN_ABI_MISMATCH"},
		{name: "architecture_non_amd64", mutate: func(p *ToolchainProfile) { p.Architecture = "arm64" }, code: "BUILD_TOOLCHAIN_ABI_MISMATCH"},
		{name: "toolchain_identity_missing", mutate: func(p *ToolchainProfile) { p.ToolchainIdentity = "" }, code: "BUILD_TOOLCHAIN_IDENTITY_INVALID"},
		{name: "profile_revision_missing", mutate: func(p *ToolchainProfile) { p.ProfileRevision = "" }, code: "BUILD_TOOLCHAIN_PROFILE_REVISION_MISSING"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg, _ := registryForTest(t, tc.mutate)
			_, err := reg.Resolve(key, input)
			assertInputError(t, err, tc.code)
		})
	}

	t.Run("platform_arm64_rejected", func(t *testing.T) {
		resources := ResourcePolicy{
			WallTimeLimitMs: 10000, MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024,
			CPUQuotaMilli: 1000, CPUTimeLimitMs: 10000, DiskLimitMiB: 128, PIDsLimit: 64,
			OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
		}
		digest := "sha256:" + strings.Repeat("1", 64)
		profiles := BuiltinToolchainProfiles("registry.example.test/judge/cpp@"+digest, digest,
			"registry.example.test/judge/python@"+digest, digest, resources)
		profiles[0].Key.Platform = "linux/arm64"
		reg, err := NewToolchainRegistry(profiles, resources)
		if err != nil {
			t.Fatal(err)
		}
		armInput := input
		armInput.Artifact.Platform = "linux/arm64"
		armInput.Artifact.ToolchainHash = digest
		armInput.Artifact.RuntimeHash = digest
		armKey := key
		armKey.Platform = "linux/arm64"
		_, err = reg.Resolve(armKey, armInput)
		assertInputError(t, err, "BUILD_TOOLCHAIN_IDENTITY_INVALID")
	})
}

func TestD2B5StrategyCrossPairAndUnsupportedLanguages(t *testing.T) {
	strategies, err := NewDefaultStrategyRegistry()
	if err != nil {
		t.Fatal(err)
	}

	t.Run("nil_registry", func(t *testing.T) {
		var nilReg *StrategyRegistry
		_, err := nilReg.Resolve("cpp", "linux-amd64-cpp-gcc14")
		assertInputError(t, err, "BUILD_STRATEGY_REGISTRY_UNAVAILABLE")
	})
	t.Run("nil_and_duplicate_strategy", func(t *testing.T) {
		_, err := NewStrategyRegistry(nil)
		assertInputError(t, err, "BUILD_STRATEGY_IDENTITY_INVALID")
		_, err = NewStrategyRegistry(CppGCC14Strategy{}, CppGCC14Strategy{})
		assertInputError(t, err, "BUILD_STRATEGY_DUPLICATE")
	})

	pairs := []struct {
		name     string
		language string
		profile  string
	}{
		{name: "cross_cpp_python_profile", language: "cpp", profile: "linux-amd64-python312"},
		{name: "cross_python_cpp_profile", language: "python", profile: "linux-amd64-cpp-gcc14"},
		{name: "cross_c_cpp_profile", language: "c", profile: "linux-amd64-cpp-gcc14"},
		{name: "cross_cpp_c_profile", language: "cpp", profile: "linux-amd64-c-gcc14"},
		{name: "unsupported_c_arm64", language: "c", profile: "linux-arm64-c-gcc14"},
		{name: "unsupported_js", language: "js", profile: "linux-amd64-node20"},
		{name: "unsupported_ts", language: "ts", profile: "linux-amd64-ts"},
		{name: "unsupported_javascript", language: "javascript", profile: "linux-amd64-node20"},
		{name: "unsupported_typescript", language: "typescript", profile: "linux-amd64-ts"},
		{name: "empty_language", language: "", profile: "linux-amd64-cpp-gcc14"},
		{name: "uppercase_CPP", language: "CPP", profile: "linux-amd64-cpp-gcc14"},
	}
	for _, tc := range pairs {
		t.Run(tc.name, func(t *testing.T) {
			_, err := strategies.Resolve(tc.language, tc.profile)
			assertInputError(t, err, "BUILD_STRATEGY_NOT_FOUND")
		})
	}

	reg, _ := registryForTest(t, nil)
	cppIn, err := ValidateBuildInput(validBackendInput(t, "cpp"))
	if err != nil {
		t.Fatal(err)
	}
	pyIn, err := ValidateBuildInput(validBackendInput(t, "python"))
	if err != nil {
		t.Fatal(err)
	}
	cppProf, err := reg.Resolve(ToolchainKey{Language: "cpp", Profile: cppIn.Profile, Platform: "linux/amd64", ToolchainVersion: "14"}, cppIn)
	if err != nil {
		t.Fatal(err)
	}
	pyProf, err := reg.Resolve(ToolchainKey{Language: "python", Profile: pyIn.Profile, Platform: "linux/amd64", ToolchainVersion: "3.12"}, pyIn)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := (CppGCC14Strategy{}).CreatePlan(pyProf, cppIn); err == nil {
		t.Fatal("expected CppGCC14Strategy to reject python profile")
	} else {
		assertInputError(t, err, "BUILD_CPP_GCC14_PROFILE_INVALID")
	}
	if _, err := (Python312Strategy{}).CreatePlan(cppProf, pyIn); err == nil {
		t.Fatal("expected Python312Strategy to reject cpp profile")
	} else {
		assertInputError(t, err, "BUILD_PYTHON_312_PROFILE_INVALID")
	}
}

func TestD2B5PlanIdentityPreservationAndMutationRejection(t *testing.T) {
	reg, strategies := registryForTest(t, nil)
	for _, lang := range []string{"cpp", "python", "c"} {
		t.Run(lang, func(t *testing.T) {
			input, err := ValidateBuildInput(validBackendInput(t, lang))
			if err != nil {
				t.Fatal(err)
			}
			strategy, err := strategies.Resolve(input.Language, input.Profile)
			if err != nil {
				t.Fatal(err)
			}
			profile, err := reg.Resolve(ToolchainKey{
				Language: input.Language, Profile: input.Profile,
				Platform: input.Artifact.Platform, ToolchainVersion: strategy.ToolchainVersion(),
			}, input)
			if err != nil {
				t.Fatal(err)
			}
			plan, err := strategy.CreatePlan(profile, input)
			if err != nil {
				t.Fatal(err)
			}
			if err := reg.ValidatePlan(plan, profile, input); err != nil {
				t.Fatalf("valid plan rejected: %v", err)
			}
			if plan.Key != profile.Key || plan.ImageReference != profile.ImageReference ||
				plan.ImageDigest != input.Artifact.ToolchainHash ||
				plan.RuntimeDigest != input.Artifact.RuntimeHash ||
				plan.ToolchainIdentity != profile.ToolchainIdentity ||
				plan.ProfileRevision != profile.ProfileRevision ||
				plan.ABIProfile != input.Artifact.ABIProfile ||
				plan.Architecture != "amd64" ||
				plan.Resources.MemorySwapLimitMiB != plan.Resources.MemoryLimitMiB {
				t.Fatalf("plan identity mismatch: plan=%+v profile=%+v", plan, profile)
			}

			mutations := []struct {
				name   string
				mutate func(*BuildPlan)
				code   string
			}{
				{name: "image_digest", mutate: func(p *BuildPlan) { p.ImageDigest = "sha256:" + strings.Repeat("9", 64) }, code: "BUILD_PLAN_PROFILE_MISMATCH"},
				{name: "runtime_digest", mutate: func(p *BuildPlan) { p.RuntimeDigest = "sha256:" + strings.Repeat("9", 64) }, code: "BUILD_PLAN_PROFILE_MISMATCH"},
				{name: "profile_revision", mutate: func(p *BuildPlan) { p.ProfileRevision = "v2" }, code: "BUILD_PLAN_PROFILE_MISMATCH"},
				{name: "policy_revision", mutate: func(p *BuildPlan) { p.SandboxPolicyRevision = "tampered" }, code: "BUILD_PLAN_PROFILE_MISMATCH"},
				{name: "argument", mutate: func(p *BuildPlan) { p.Arguments[0] = "-O0" }, code: "BUILD_PLAN_ARGUMENT_INVALID"},
				{name: "env", mutate: func(p *BuildPlan) { p.Environment[0] = "PATH=/tmp" }, code: "BUILD_PLAN_ENVIRONMENT_INVALID"},
				{name: "artifact_path", mutate: func(p *BuildPlan) { p.Artifact.Paths[0] = "../evil" }, code: "BUILD_PLAN_OUTPUT_INVALID"},
				{name: "swap_zero", mutate: func(p *BuildPlan) { p.Resources.MemorySwapLimitMiB = 0 }, code: "BUILD_RESOURCE_POLICY_INVALID"},
			}
			for _, m := range mutations {
				t.Run("reject_"+m.name, func(t *testing.T) {
					tampered := clonePlan(plan)
					m.mutate(&tampered)
					err := reg.ValidatePlan(tampered, profile, input)
					assertInputError(t, err, m.code)
				})
			}
		})
	}
}

func TestD2B5BackendInputRejectsTamperedIdentityAndDigest(t *testing.T) {
	mutate := func(t *testing.T, fn func(*BackendBuildInput, *ImmutableConfiguration)) BackendBuildInput {
		t.Helper()
		raw := validBackendInput(t, "cpp")
		var cfg ImmutableConfiguration
		if err := json.Unmarshal(raw.ImmutableConfig, &cfg); err != nil {
			t.Fatal(err)
		}
		fn(&raw, &cfg)
		encoded, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		raw.ImmutableConfig = encoded
		return raw
	}

	rejectAtInput := []struct {
		name string
		code string
		fn   func(*BackendBuildInput, *ImmutableConfiguration)
	}{
		{name: "claimed_profile_mismatch", code: "BUILD_PROFILE_CLAIM_MISMATCH", fn: func(r *BackendBuildInput, _ *ImmutableConfiguration) { r.ClaimedProfile = "linux-amd64-python312" }},
		{name: "claimed_profile_evil_prefix", code: "BUILD_PROFILE_CLAIM_MISMATCH", fn: func(r *BackendBuildInput, _ *ImmutableConfiguration) { r.ClaimedProfile = "evil-cpp-gcc14" }},
		{name: "toolchain_hash_uppercase", code: "BUILD_TOOLCHAIN_DIGEST_INVALID", fn: func(_ *BackendBuildInput, c *ImmutableConfiguration) {
			c.Artifact.ToolchainHash = "sha256:" + strings.Repeat("A", 64)
		}},
		{name: "runtime_hash_uppercase", code: "BUILD_RUNTIME_DIGEST_INVALID", fn: func(_ *BackendBuildInput, c *ImmutableConfiguration) {
			c.Artifact.RuntimeHash = "sha256:" + strings.Repeat("A", 64)
		}},
		{name: "toolchain_hash_placeholder", code: "BUILD_TOOLCHAIN_DIGEST_INVALID", fn: func(_ *BackendBuildInput, c *ImmutableConfiguration) { c.Artifact.ToolchainHash = "deadbeef" }},
		{name: "runtime_hash_empty", code: "BUILD_RUNTIME_DIGEST_INVALID", fn: func(_ *BackendBuildInput, c *ImmutableConfiguration) { c.Artifact.RuntimeHash = "" }},
	}
	for _, tc := range rejectAtInput {
		t.Run(tc.name, func(t *testing.T) {
			raw := mutate(t, tc.fn)
			_, err := ValidateBuildInput(raw)
			assertInputError(t, err, tc.code)
		})
	}

	// ValidateBuildInput deliberately defers language/profile allowlisting to
	// StrategyRegistry and ToolchainRegistry (see input_test.go:
	// TestValidateBuildInputAllowsFutureLanguageAndProfileForStrategyResolution).
	reg, strategies := registryForTest(t, nil)
	deferredCases := []struct {
		name string
		fn   func(*BackendBuildInput, *ImmutableConfiguration)
	}{
		{name: "target_profile_evil_prefix", fn: func(r *BackendBuildInput, c *ImmutableConfiguration) {
			c.TargetProfile = "evil-cpp-gcc14"
			r.ClaimedProfile = "evil-cpp-gcc14"
		}},
		{name: "language_c_cpp_profile_rejected_at_resolution", fn: func(r *BackendBuildInput, c *ImmutableConfiguration) { r.Language = "c"; c.Language = "c" }},
		{name: "language_js_rejected_at_resolution", fn: func(r *BackendBuildInput, c *ImmutableConfiguration) { r.Language = "js"; c.Language = "js" }},
		{name: "language_ts_rejected_at_resolution", fn: func(r *BackendBuildInput, c *ImmutableConfiguration) { r.Language = "ts"; c.Language = "ts" }},
	}
	for _, tc := range deferredCases {
		t.Run(tc.name, func(t *testing.T) {
			raw := mutate(t, tc.fn)
			in, err := ValidateBuildInput(raw)
			if err != nil {
				t.Fatalf("unexpected ValidateBuildInput error for %s: %v", tc.name, err)
			}
			if _, err := strategies.Resolve(in.Language, in.Profile); err == nil {
				t.Fatalf("expected StrategyRegistry.Resolve(%s) to fail closed", tc.name)
			} else {
				assertInputError(t, err, "BUILD_STRATEGY_NOT_FOUND")
			}
			if _, err := reg.Resolve(ToolchainKey{
				Language: in.Language, Profile: in.Profile,
				Platform: in.Artifact.Platform, ToolchainVersion: "14",
			}, in); err == nil {
				t.Fatalf("expected ToolchainRegistry.Resolve(%s) to fail closed", tc.name)
			} else {
				assertInputError(t, err, "BUILD_TOOLCHAIN_PROFILE_NOT_FOUND")
			}
		})
	}
}
