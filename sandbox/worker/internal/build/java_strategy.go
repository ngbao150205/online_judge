package build

type JavaOpenJDK21Strategy struct{}

func (JavaOpenJDK21Strategy) Language() string         { return "java" }
func (JavaOpenJDK21Strategy) Profile() string          { return javaAMD64Profile }
func (JavaOpenJDK21Strategy) ToolchainVersion() string { return "21" }
func (s JavaOpenJDK21Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	return createJavaPlan(s, "linux/amd64", profile, input)
}

type JavaOpenJDK21Arm64Strategy struct{}

func (JavaOpenJDK21Arm64Strategy) Language() string         { return "java" }
func (JavaOpenJDK21Arm64Strategy) Profile() string          { return javaARM64Profile }
func (JavaOpenJDK21Arm64Strategy) ToolchainVersion() string { return "21" }
func (s JavaOpenJDK21Arm64Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	return createJavaPlan(s, "linux/arm64", profile, input)
}

// JavaToolchainProfiles is kept separate from BuiltinToolchainProfiles.
// Deployments must explicitly pin the trusted OpenJDK image digest.
func JavaToolchainProfiles(imageReference, digest string, resources ResourcePolicy) []ToolchainProfile {
	if resources.PIDsLimit > JavaBuildMaxPIDs {
		resources.PIDsLimit = JavaBuildMaxPIDs
	}
	if resources.DiskLimitMiB > JavaBuildMaxDiskMiB {
		resources.DiskLimitMiB = JavaBuildMaxDiskMiB
	}
	return []ToolchainProfile{
		javaToolchainProfile(JavaOpenJDK21Strategy{}, "linux/amd64", imageReference, digest, resources),
		javaToolchainProfile(JavaOpenJDK21Arm64Strategy{}, "linux/arm64", imageReference, digest, resources),
	}
}

func javaToolchainProfile(strategy BuildStrategy, platform, imageReference, digest string, resources ResourcePolicy) ToolchainProfile {
	contract, _ := JavaOrGoContractForPlatform("java", platform)
	return ToolchainProfile{
		Key:            ToolchainKey{Language: strategy.Language(), Profile: strategy.Profile(), Platform: platform, ToolchainVersion: strategy.ToolchainVersion()},
		ImageReference: imageReference, ImageDigest: digest, RuntimeDigest: digest,
		ToolchainIdentity: "OpenJDK 21",
		ProfileRevision:   "v1",
		ABIProfile:        contract.ABIProfile,
		Architecture:      contract.Architecture,
		Executable:        "judge-build-java",
		SourceFilename:    contract.SourcePath,
		WorkingDirectory:  "/workspace",
		Arguments: []ArgumentSpec{
			{Kind: ArgumentSource},
			{Kind: ArgumentOutput, Value: contract.ArtifactPath},
		},
		Environment: []EnvironmentVariable{
			{Name: "PATH", Value: "/usr/local/bin:/opt/java/openjdk/bin:/usr/bin:/bin"},
			{Name: "LANG", Value: "C.UTF-8"},
			{Name: "HOME", Value: "/workspace"},
			{Name: "TMPDIR", Value: "/tmp"},
		},
		Artifact:                 ArtifactOutputSpec{Kind: contract.ArtifactKind, Paths: []string{contract.ArtifactPath}},
		SourceRejectionExitCodes: []int{1},
		Resources:                resources,
	}
}

func createJavaPlan(strategy BuildStrategy, platform string, profile ToolchainProfile, input Input) (BuildPlan, error) {
	want := javaToolchainProfile(strategy, platform, profile.ImageReference, profile.ImageDigest, profile.Resources)
	if profile.Key != want.Key || profile.Key.Language != input.Language || profile.Key.Profile != input.Profile ||
		profile.Key.Platform != input.Artifact.Platform || profile.ABIProfile != input.Artifact.ABIProfile ||
		profile.ImageDigest != input.Artifact.ToolchainHash || profile.RuntimeDigest != input.Artifact.RuntimeHash ||
		profile.RuntimeDigest != want.RuntimeDigest || profile.ToolchainIdentity != want.ToolchainIdentity ||
		profile.ProfileRevision != want.ProfileRevision || profile.ABIProfile != want.ABIProfile ||
		profile.Architecture != want.Architecture || profile.Executable != want.Executable ||
		profile.SourceFilename != want.SourceFilename || profile.WorkingDirectory != want.WorkingDirectory ||
		profile.Artifact.Kind != want.Artifact.Kind || !sameStrings(profile.Artifact.Paths, want.Artifact.Paths) ||
		!sameArguments(profile.Arguments, want.Arguments) || !sameInts(profile.SourceRejectionExitCodes, want.SourceRejectionExitCodes) ||
		profile.Resources.PIDsLimit > JavaBuildMaxPIDs || profile.Resources.DiskLimitMiB > JavaBuildMaxDiskMiB ||
		len(profile.Environment) != len(want.Environment) {
		return BuildPlan{}, invalidConfiguration("BUILD_JAVA_PROFILE_INVALID", nil)
	}
	for i, env := range profile.Environment {
		if env != want.Environment[i] {
			return BuildPlan{}, invalidConfiguration("BUILD_JAVA_PROFILE_INVALID", nil)
		}
	}
	if err := validateProfile(profile, profile.Resources); err != nil {
		return BuildPlan{}, err
	}
	return createBuildPlan(profile, input)
}
