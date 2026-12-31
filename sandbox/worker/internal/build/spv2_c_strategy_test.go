package build

import (
	"testing"
)

func TestSPV2CStrategy(t *testing.T) {
	input, err := ValidateBuildInput(validBackendInput(t, "c"))
	if err != nil {
		t.Fatal(err)
	}
	reg, strategies := registryForTest(t, nil)
	strategy, err := strategies.Resolve("c", input.Profile)
	if err != nil {
		t.Fatal(err)
	}
	key := ToolchainKey{Language: "c", Profile: input.Profile, Platform: "linux/amd64", ToolchainVersion: "14"}
	profile, err := reg.Resolve(key, input)
	if err != nil {
		t.Fatal(err)
	}
	plan, err := strategy.CreatePlan(profile, input)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Executable != "gcc" || plan.SourceFilename != "main.c" ||
		plan.Artifact.Kind != "EXECUTABLE" || !sameStrings(plan.Artifact.Paths, []string{"solution"}) ||
		!sameStrings(plan.Arguments, []string{"-std=c17", "-O2", "main.c", "-o", "solution"}) {
		t.Fatalf("unexpected C plan: %+v", plan)
	}
	if err := reg.ValidatePlan(plan, profile, input); err != nil {
		t.Fatal(err)
	}
	tampered := cloneProfile(profile)
	tampered.Executable = "g++"
	_, err = strategy.CreatePlan(tampered, input)
	assertInputError(t, err, "BUILD_C_GCC14_PROFILE_INVALID")

	for _, invalid := range []ToolchainKey{
		{Language: "c", Profile: input.Profile, Platform: "linux/arm64", ToolchainVersion: "14"},
		{Language: "c", Profile: "linux-amd64-cpp-gcc14", Platform: "linux/amd64", ToolchainVersion: "14"},
	} {
		if _, err := reg.Resolve(invalid, input); err == nil {
			t.Fatalf("invalid C key accepted: %+v", invalid)
		}
	}
}
