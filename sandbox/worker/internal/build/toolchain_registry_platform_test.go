package build

import (
	"strings"
	"testing"
)

func TestToolchainRegistryTargetPlatformOptIn(t *testing.T) {
	resources := ResourcePolicy{
		WallTimeLimitMs: 10000, MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024,
		CPUQuotaMilli: 1000, CPUTimeLimitMs: 10000, DiskLimitMiB: 192, PIDsLimit: 96,
		OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
	}
	digest := "sha256:" + strings.Repeat("1", 64)
	javaProfiles := JavaToolchainProfiles("docker.io/local/judge-java-openjdk21@"+digest, digest, resources)
	goProfiles := GoToolchainProfiles("docker.io/local/judge-go-static@"+digest, digest, resources)
	allProfiles := append(javaProfiles, goProfiles...)

	javaArmKey := javaProfiles[1].Key
	javaArmIn := Input{
		Language: "java", Profile: javaArmKey.Profile,
		Artifact: ArtifactConfiguration{
			Platform: "linux/arm64", ABIProfile: javaProfiles[1].ABIProfile,
			ToolchainHash: digest, RuntimeHash: digest,
		},
	}

	t.Run("default_registry_still_rejects_arm64", func(t *testing.T) {
		reg, err := NewToolchainRegistry(allProfiles, resources)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := reg.Resolve(javaArmKey, javaArmIn); err == nil {
			t.Fatal("default linux/amd64 registry must reject linux/arm64 profile")
		}
	})

	t.Run("unsupported_target_platform_rejected", func(t *testing.T) {
		if _, err := NewToolchainRegistryForPlatform(allProfiles, resources, "linux/riscv64"); err == nil {
			t.Fatal("expected unsupported target platform error")
		}
	})

	t.Run("arm64_optin_accepts_java_and_go_arm64", func(t *testing.T) {
		reg, err := NewToolchainRegistryForPlatform(allProfiles, resources, "linux/arm64")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := reg.Resolve(javaArmKey, javaArmIn); err != nil {
			t.Fatalf("java arm64 resolve failed: %v", err)
		}
		goArmKey := goProfiles[1].Key
		goArmIn := Input{
			Language: "go", Profile: goArmKey.Profile,
			Artifact: ArtifactConfiguration{
				Platform: "linux/arm64", ABIProfile: goProfiles[1].ABIProfile,
				ToolchainHash: digest, RuntimeHash: digest,
			},
		}
		if _, err := reg.Resolve(goArmKey, goArmIn); err != nil {
			t.Fatalf("go arm64 resolve failed: %v", err)
		}
	})

	t.Run("arm64_optin_rejects_amd64_and_cross_pair", func(t *testing.T) {
		badProfiles := append([]ToolchainProfile(nil), javaProfiles...)
		badProfiles[1].Architecture = "amd64" // mismatched linux/arm64 + amd64
		reg, err := NewToolchainRegistryForPlatform(badProfiles, resources, "linux/arm64")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := reg.Resolve(javaArmKey, javaArmIn); err == nil {
			t.Fatal("expected cross-pair linux/arm64 + amd64 rejection")
		}
		amdKey := javaProfiles[0].Key
		amdIn := Input{
			Language: "java", Profile: amdKey.Profile,
			Artifact: ArtifactConfiguration{
				Platform: "linux/amd64", ABIProfile: javaProfiles[0].ABIProfile,
				ToolchainHash: digest, RuntimeHash: digest,
			},
		}
		if _, err := reg.Resolve(amdKey, amdIn); err == nil {
			t.Fatal("arm64 registry must reject linux/amd64 profile")
		}
	})
}
