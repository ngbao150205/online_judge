package build

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestSPV2NodeStrategies(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	ref := "registry.example.test/judge/node@" + digest
	max := ResourcePolicy{WallTimeLimitMs: 10000, MemoryLimitMiB: 512, MemorySwapLimitMiB: 512,
		CPUQuotaMilli: 1000, CPUTimeLimitMs: 10000, DiskLimitMiB: 128, PIDsLimit: 128,
		OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20}
	profiles := NodeToolchainProfiles(ref, digest, max)
	registry, err := NewToolchainRegistry(profiles, max)
	if err != nil {
		t.Fatal(err)
	}
	disabledRegistry, err := NewToolchainRegistry(BuiltinToolchainProfiles(ref, digest, ref, digest, max), max)
	if err != nil {
		t.Fatal(err)
	}
	strategies, err := NewDefaultStrategyRegistry()
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		language, profile, version, executable, source, artifact string
		args                                                     []string
	}{
		{"javascript", "linux-amd64-node24-js", "24", "node", "main.js", "main.js",
			[]string{"--check", "main.js"}},
		{"typescript", "linux-amd64-node24-ts59", "5.9.3", "tsc", "main.ts", "out/main.js",
			[]string{"--strict", "--noEmitOnError", "--target", "ES2022", "--module", "commonjs",
				"--moduleResolution", "node", "--typeRoots", "/opt/judge-node/node_modules/@types",
				"--types", "node", "--rootDir", "/workspace", "--outDir", "out", "main.ts"}},
	}
	for _, tc := range cases {
		t.Run(tc.language, func(t *testing.T) {
			raw := validBackendInput(t, "cpp")
			var config ImmutableConfiguration
			if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
				t.Fatal(err)
			}
			config.Language, config.TargetProfile = tc.language, tc.profile
			config.Artifact.ABIProfile = "node-24-linux-amd64"
			config.Artifact.ToolchainHash, config.Artifact.RuntimeHash = digest, digest
			raw.Language, raw.ClaimedProfile = tc.language, tc.profile
			raw.ImmutableConfig, err = json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			input, err := ValidateBuildInput(raw)
			if err != nil {
				t.Fatal(err)
			}
			key := ToolchainKey{Language: tc.language, Profile: tc.profile, Platform: "linux/amd64", ToolchainVersion: tc.version}
			_, err = disabledRegistry.Resolve(key, input)
			assertInputError(t, err, "BUILD_TOOLCHAIN_PROFILE_NOT_FOUND")
			strategy, err := strategies.Resolve(tc.language, tc.profile)
			if err != nil {
				t.Fatal(err)
			}
			if strategy.ToolchainVersion() != tc.version {
				t.Fatal("unexpected strategy version")
			}
			profile, err := registry.Resolve(key, input)
			if err != nil {
				t.Fatal(err)
			}
			plan, err := strategy.CreatePlan(profile, input)
			if err != nil {
				t.Fatal(err)
			}
			if plan.Executable != tc.executable || plan.SourceFilename != tc.source ||
				plan.Artifact.Kind != "NODE_BUNDLE" || !sameStrings(plan.Artifact.Paths, []string{tc.artifact}) ||
				!sameStrings(plan.Arguments, tc.args) || !sameInts(plan.SourceRejectionExitCodes, []int{1}) ||
				!sameStrings(plan.Environment, []string{"PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", "UV_THREADPOOL_SIZE=1"}) ||
				plan.Resources.PIDsLimit != 64 || plan.Resources.DiskLimitMiB != 96 {
				t.Fatalf("unexpected Node plan: %+v", plan)
			}
			if err := registry.ValidatePlan(plan, profile, input); err != nil {
				t.Fatal(err)
			}
			for _, mutate := range []func(*ToolchainProfile){
				func(p *ToolchainProfile) { p.Executable = "sh" },
				func(p *ToolchainProfile) { p.Arguments[0].Value = "--eval" },
				func(p *ToolchainProfile) { p.Environment[2].Value = "8" },
				func(p *ToolchainProfile) { p.Artifact.Paths[0] = "../escape" },
				func(p *ToolchainProfile) { p.Resources.PIDsLimit = 65 },
				func(p *ToolchainProfile) { p.Resources.DiskLimitMiB = 97 },
				func(p *ToolchainProfile) { p.RuntimeDigest = "sha256:" + strings.Repeat("b", 64) },
			} {
				bad := cloneProfile(profile)
				mutate(&bad)
				_, err := strategy.CreatePlan(bad, input)
				assertInputError(t, err, "BUILD_NODE_PROFILE_INVALID")
			}
			badInput := input
			badInput.Artifact.ToolchainHash = "sha256:" + strings.Repeat("b", 64)
			_, err = registry.Resolve(key, badInput)
			assertInputError(t, err, "BUILD_TOOLCHAIN_DIGEST_MISMATCH")
			badKey := key
			badKey.Platform = "linux/arm64"
			_, err = registry.Resolve(badKey, input)
			assertInputError(t, err, "BUILD_TOOLCHAIN_PROFILE_NOT_FOUND")
			badKey = key
			badKey.ToolchainVersion = "0"
			_, err = registry.Resolve(badKey, input)
			assertInputError(t, err, "BUILD_TOOLCHAIN_VERSION_MISMATCH")
		})
	}
	for _, alias := range []string{"js", "ts", "JavaScript", "TypeScript"} {
		_, err := strategies.Resolve(alias, nodeJSProfile)
		assertInputError(t, err, "BUILD_STRATEGY_NOT_FOUND")
	}
	_, err = strategies.Resolve("typescript", nodeJSProfile)
	assertInputError(t, err, "BUILD_STRATEGY_NOT_FOUND")
	_, err = strategies.Resolve("javascript", nodeTSProfile)
	assertInputError(t, err, "BUILD_STRATEGY_NOT_FOUND")
}

func TestSPV2NodeProfilesRespectLowerHostCaps(t *testing.T) {
	p := ResourcePolicy{PIDsLimit: 32, DiskLimitMiB: 64}
	for _, profile := range NodeToolchainProfiles("", "", p) {
		if profile.Resources.PIDsLimit != 32 || profile.Resources.DiskLimitMiB != 64 {
			t.Fatal("Node profile relaxed a lower host cap")
		}
	}
}
