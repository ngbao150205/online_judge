package build

// ExtendedWorkerContract binds the transport, workspace layout, and resource
// ceiling for Java and Go toolchains to immutable language/profile identities.
type ExtendedWorkerContract struct {
	Language               string
	Platform               string
	Architecture           string
	Profile                string
	ABIProfile             string
	Capability             string
	SourcePath             string
	ArtifactPath           string
	ArtifactKind           string
	ArtifactType           string
	MaxBuildPIDs           uint64
	MaxBuildDiskMiB        uint64
	MaxBuildWorkspaceBytes int64
	MaxRunPIDs             uint64
	MaxRunWorkspaceBytes   int64
}

const (
	javaAMD64Profile = "linux-amd64-java-openjdk21"
	javaARM64Profile = "linux-arm64-java-openjdk21"
	javaAMD64ABI     = "openjdk-21-linux-amd64"
	javaARM64ABI     = "openjdk-21-linux-arm64"
	javaArtifactKind = "JVM_JAR"
	javaArtifactType = "jvm_jar"

	goAMD64Profile = "linux-amd64-go"
	goARM64Profile = "linux-arm64-go"
	goAMD64ABI     = "go-linux-amd64"
	goARM64ABI     = "go-linux-arm64"
	goArtifactKind = "ELF_BINARY"
	goArtifactType = "elf_binary"

	JavaBuildMaxPIDs           uint64 = 96
	JavaBuildMaxDiskMiB        uint64 = 128
	JavaBuildMaxWorkspaceBytes int64  = 128 * 1024 * 1024
	JavaRunMaxPIDs             uint64 = 64
	JavaRunMaxWorkspaceBytes   int64  = 64 * 1024 * 1024

	GoBuildMaxPIDs           uint64 = 96
	GoBuildMaxDiskMiB        uint64 = 192
	GoBuildMaxWorkspaceBytes int64  = 192 * 1024 * 1024
	GoRunMaxPIDs             uint64 = 64
	GoRunMaxWorkspaceBytes   int64  = 32 * 1024 * 1024
)

// JavaRuntimeFlags returns the fixed JVM safety/GC flags for Checker/Interactive runtime.
// Callers append "-Xmx<limit>m" according to the execution memory policy.
func JavaRuntimeFlags() []string {
	return []string{"-XX:+UseSerialGC", "-XX:ActiveProcessorCount=1", "-Xms32m"}
}

func JavaOrGoContractForPlatform(language, platform string) (ExtendedWorkerContract, bool) {
	switch language {
	case "java":
		switch platform {
		case "linux/amd64":
			return ExtendedWorkerContract{
				Language: "java", Platform: "linux/amd64", Architecture: "amd64",
				Profile: javaAMD64Profile, ABIProfile: javaAMD64ABI, Capability: "java.openjdk21",
				SourcePath: "Main.java", ArtifactPath: "solution.jar",
				ArtifactKind: javaArtifactKind, ArtifactType: javaArtifactType,
				MaxBuildPIDs: JavaBuildMaxPIDs, MaxBuildDiskMiB: JavaBuildMaxDiskMiB, MaxBuildWorkspaceBytes: JavaBuildMaxWorkspaceBytes,
				MaxRunPIDs: JavaRunMaxPIDs, MaxRunWorkspaceBytes: JavaRunMaxWorkspaceBytes,
			}, true
		case "linux/arm64":
			return ExtendedWorkerContract{
				Language: "java", Platform: "linux/arm64", Architecture: "arm64",
				Profile: javaARM64Profile, ABIProfile: javaARM64ABI, Capability: "java.openjdk21",
				SourcePath: "Main.java", ArtifactPath: "solution.jar",
				ArtifactKind: javaArtifactKind, ArtifactType: javaArtifactType,
				MaxBuildPIDs: JavaBuildMaxPIDs, MaxBuildDiskMiB: JavaBuildMaxDiskMiB, MaxBuildWorkspaceBytes: JavaBuildMaxWorkspaceBytes,
				MaxRunPIDs: JavaRunMaxPIDs, MaxRunWorkspaceBytes: JavaRunMaxWorkspaceBytes,
			}, true
		}
	case "go":
		switch platform {
		case "linux/amd64":
			return ExtendedWorkerContract{
				Language: "go", Platform: "linux/amd64", Architecture: "amd64",
				Profile: goAMD64Profile, ABIProfile: goAMD64ABI, Capability: "go.static",
				SourcePath: "main.go", ArtifactPath: "solution",
				ArtifactKind: goArtifactKind, ArtifactType: goArtifactType,
				MaxBuildPIDs: GoBuildMaxPIDs, MaxBuildDiskMiB: GoBuildMaxDiskMiB, MaxBuildWorkspaceBytes: GoBuildMaxWorkspaceBytes,
				MaxRunPIDs: GoRunMaxPIDs, MaxRunWorkspaceBytes: GoRunMaxWorkspaceBytes,
			}, true
		case "linux/arm64":
			return ExtendedWorkerContract{
				Language: "go", Platform: "linux/arm64", Architecture: "arm64",
				Profile: goARM64Profile, ABIProfile: goARM64ABI, Capability: "go.static",
				SourcePath: "main.go", ArtifactPath: "solution",
				ArtifactKind: goArtifactKind, ArtifactType: goArtifactType,
				MaxBuildPIDs: GoBuildMaxPIDs, MaxBuildDiskMiB: GoBuildMaxDiskMiB, MaxBuildWorkspaceBytes: GoBuildMaxWorkspaceBytes,
				MaxRunPIDs: GoRunMaxPIDs, MaxRunWorkspaceBytes: GoRunMaxWorkspaceBytes,
			}, true
		}
	}
	return ExtendedWorkerContract{}, false
}

// JavaOrGoContractForLanguage returns the layout contract for language when
// source/artifact filenames are platform-independent (Main.java/solution.jar, main.go/solution).
func JavaOrGoContractForLanguage(language string) (ExtendedWorkerContract, bool) {
	return JavaOrGoContractForPlatform(language, "linux/amd64")
}

func JavaOrGoContractForProfile(profile string) (ExtendedWorkerContract, bool) {
	switch profile {
	case javaAMD64Profile:
		return JavaOrGoContractForPlatform("java", "linux/amd64")
	case javaARM64Profile:
		return JavaOrGoContractForPlatform("java", "linux/arm64")
	case goAMD64Profile:
		return JavaOrGoContractForPlatform("go", "linux/amd64")
	case goARM64Profile:
		return JavaOrGoContractForPlatform("go", "linux/arm64")
	default:
		return ExtendedWorkerContract{}, false
	}
}

// ValidateJavaGoWorkerIdentity leaves non-Java/Go contracts untouched.
// If either side names a Java or Go identity, language, profile, and platform must match exactly.
func ValidateJavaGoWorkerIdentity(language, profile, platform string) bool {
	_, isExtLang := JavaOrGoContractForLanguage(language)
	_, isExtProfile := JavaOrGoContractForProfile(profile)
	if !isExtLang && !isExtProfile {
		return true
	}
	contract, ok := JavaOrGoContractForPlatform(language, platform)
	return ok && contract.Profile == profile
}
