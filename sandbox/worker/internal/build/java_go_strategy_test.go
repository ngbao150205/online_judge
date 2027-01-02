package build

import (
	"strings"
	"testing"
)

func TestJavaAndGoToolchainProfilesAndRegistry(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	ref := "docker.io/library/test@" + digest
	hostMax := ResourcePolicy{
		WallTimeLimitMs:    60000,
		CPUTimeLimitMs:     60000,
		MemoryLimitMiB:     2048,
		MemorySwapLimitMiB: 2048,
		CPUQuotaMilli:      2000,
		DiskLimitMiB:       512,
		PIDsLimit:          256,
		OutputLimitBytes:   2 * 1024 * 1024,
		ArtifactLimitBytes: 16 << 20,
	}

	reg, err := NewDefaultStrategyRegistry()
	if err != nil {
		t.Fatalf("NewDefaultStrategyRegistry: %v", err)
	}

	javaProfiles := JavaToolchainProfiles(ref, digest, hostMax)
	if len(javaProfiles) != 2 {
		t.Fatalf("expected 2 java profiles, got %d", len(javaProfiles))
	}
	for _, p := range javaProfiles {
		if p.Resources.PIDsLimit != JavaBuildMaxPIDs || p.Resources.DiskLimitMiB != JavaBuildMaxDiskMiB {
			t.Fatalf("java resources not capped: %+v", p.Resources)
		}
		strategy, err := reg.Resolve(p.Key.Language, p.Key.Profile)
		if err != nil {
			t.Fatalf("Resolve(%s,%s): %v", p.Key.Language, p.Key.Profile, err)
		}
		var in Input
		in.Language = p.Key.Language
		in.Profile = p.Key.Profile
		in.PolicyVersion = "be-2.2-v1"
		in.Artifact.Platform = p.Key.Platform
		in.Artifact.ABIProfile = p.ABIProfile
		in.Artifact.ToolchainHash = digest
		in.Artifact.RuntimeHash = digest
		in.Limits.TimeLimitMs = 15000
		in.Limits.MemoryLimitMiB = 512
		in.Limits.OutputLimitBytes = 1024 * 1024
		plan, err := strategy.CreatePlan(p, in)
		if err != nil {
			t.Fatalf("java CreatePlan(%s): %v", p.Key.Platform, err)
		}
		if plan.Artifact.Kind != "JVM_JAR" || !sameStrings(plan.Artifact.Paths, []string{"solution.jar"}) ||
			plan.Executable != "judge-build-java" || plan.SourceFilename != "Main.java" {
			t.Fatalf("unexpected java plan: %+v", plan)
		}
		bad := p
		bad.Environment = append([]EnvironmentVariable(nil), p.Environment...)
		bad.Environment[0].Value = "/tmp"
		if _, err := strategy.CreatePlan(bad, in); err == nil {
			t.Fatalf("expected mutated java env to fail")
		}
	}

	goProfiles := GoToolchainProfiles(ref, digest, hostMax)
	if len(goProfiles) != 2 {
		t.Fatalf("expected 2 go profiles, got %d", len(goProfiles))
	}
	for _, p := range goProfiles {
		if p.Resources.PIDsLimit != GoBuildMaxPIDs || p.Resources.DiskLimitMiB != GoBuildMaxDiskMiB {
			t.Fatalf("go resources not capped: %+v", p.Resources)
		}
		strategy, err := reg.Resolve(p.Key.Language, p.Key.Profile)
		if err != nil {
			t.Fatalf("Resolve(%s,%s): %v", p.Key.Language, p.Key.Profile, err)
		}
		var in Input
		in.Language = p.Key.Language
		in.Profile = p.Key.Profile
		in.PolicyVersion = "be-2.2-v1"
		in.Artifact.Platform = p.Key.Platform
		in.Artifact.ABIProfile = p.ABIProfile
		in.Artifact.ToolchainHash = digest
		in.Artifact.RuntimeHash = digest
		in.Limits.TimeLimitMs = 15000
		in.Limits.MemoryLimitMiB = 512
		in.Limits.OutputLimitBytes = 1024 * 1024
		plan, err := strategy.CreatePlan(p, in)
		if err != nil {
			t.Fatalf("go CreatePlan(%s): %v", p.Key.Platform, err)
		}
		if plan.Artifact.Kind != "ELF_BINARY" || !sameStrings(plan.Artifact.Paths, []string{"solution"}) ||
			plan.Executable != "go" || plan.SourceFilename != "main.go" {
			t.Fatalf("unexpected go plan: %+v", plan)
		}
		envSet := map[string]bool{}
		for _, kv := range plan.Environment {
			envSet[kv] = true
		}
		for _, want := range []string{"GOPROXY=off", "CGO_ENABLED=0", "GOCACHE=/workspace/.gocache", "GOTOOLCHAIN=local", "GO111MODULE=off", "GOMAXPROCS=1"} {
			if !envSet[want] {
				t.Fatalf("missing go env %s in %v", want, plan.Environment)
			}
		}
	}

	flags := JavaRuntimeFlags()
	if !sameStrings(flags, []string{"-XX:+UseSerialGC", "-XX:ActiveProcessorCount=1", "-Xms32m"}) {
		t.Fatalf("unexpected java runtime flags: %v", flags)
	}
	if !ValidateJavaGoWorkerIdentity("cpp", "linux-amd64-cpp-gcc14", "linux/amd64") {
		t.Fatal("cpp identity should stay untouched")
	}
	if ValidateJavaGoWorkerIdentity("java", "linux-amd64-java-openjdk21", "linux/arm64") {
		t.Fatal("cross-platform java identity must fail")
	}
	if ValidateJavaGoWorkerIdentity("go", "linux-amd64-java-openjdk21", "linux/amd64") {
		t.Fatal("cross-language profile mismatch must fail")
	}
}
