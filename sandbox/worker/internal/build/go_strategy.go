package build

type GoStaticStrategy struct{}

func (GoStaticStrategy) Language() string         { return "go" }
func (GoStaticStrategy) Profile() string          { return goAMD64Profile }
func (GoStaticStrategy) ToolchainVersion() string { return "1" }
func (s GoStaticStrategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	return createGoPlan(s, "linux/amd64", profile, input)
}

type GoStaticArm64Strategy struct{}

func (GoStaticArm64Strategy) Language() string         { return "go" }
func (GoStaticArm64Strategy) Profile() string          { return goARM64Profile }
func (GoStaticArm64Strategy) ToolchainVersion() string { return "1" }
func (s GoStaticArm64Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	return createGoPlan(s, "linux/arm64", profile, input)
}

// GoToolchainProfiles is kept separate from BuiltinToolchainProfiles.
// Deployments must explicitly pin the trusted Go image digest.
func GoToolchainProfiles(imageReference, digest string, resources ResourcePolicy) []ToolchainProfile {
	if resources.PIDsLimit > GoBuildMaxPIDs {
		resources.PIDsLimit = GoBuildMaxPIDs
	}
	if resources.DiskLimitMiB > GoBuildMaxDiskMiB {
		resources.DiskLimitMiB = GoBuildMaxDiskMiB
	}
	return []ToolchainProfile{
		goToolchainProfile(GoStaticStrategy{}, "linux/amd64", imageReference, digest, resources),
		goToolchainProfile(GoStaticArm64Strategy{}, "linux/arm64", imageReference, digest, resources),
	}
}

func goToolchainProfile(strategy BuildStrategy, platform, imageReference, digest string, resources ResourcePolicy) ToolchainProfile {
	contract, _ := JavaOrGoContractForPlatform("go", platform)
	return ToolchainProfile{
		Key:            ToolchainKey{Language: strategy.Language(), Profile: strategy.Profile(), Platform: platform, ToolchainVersion: strategy.ToolchainVersion()},
		ImageReference: imageReference, ImageDigest: digest, RuntimeDigest: digest,
		ToolchainIdentity: "Go static (CGO_ENABLED=0)",
		ProfileRevision:   "v1",
		ABIProfile:        contract.ABIProfile,
		Architecture:      contract.Architecture,
		Executable:        "go",
		SourceFilename:    contract.SourcePath,
		WorkingDirectory:  "/workspace",
		Arguments: []ArgumentSpec{
			{Kind: ArgumentLiteral, Value: "build"},
			{Kind: ArgumentLiteral, Value: "-trimpath"},
			{Kind: ArgumentLiteral, Value: "-o"},
			{Kind: ArgumentOutput, Value: contract.ArtifactPath},
			{Kind: ArgumentSource},
		},
		Environment: []EnvironmentVariable{
			{Name: "PATH", Value: "/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin"},
			{Name: "LANG", Value: "C.UTF-8"},
			{Name: "HOME", Value: "/workspace"},
			{Name: "TMPDIR", Value: "/tmp"},
			{Name: "GOPROXY", Value: "off"},
			{Name: "CGO_ENABLED", Value: "0"},
			{Name: "GOCACHE", Value: "/workspace/.gocache"},
			{Name: "GOPATH", Value: "/workspace/.gopath"},
			{Name: "GOTOOLCHAIN", Value: "local"},
			{Name: "GO111MODULE", Value: "off"},
			{Name: "GOMAXPROCS", Value: "1"},
		},
		Artifact:                 ArtifactOutputSpec{Kind: contract.ArtifactKind, Paths: []string{contract.ArtifactPath}},
		SourceRejectionExitCodes: []int{1},
		Resources:                resources,
	}
}

func createGoPlan(strategy BuildStrategy, platform string, profile ToolchainProfile, input Input) (BuildPlan, error) {
	want := goToolchainProfile(strategy, platform, profile.ImageReference, profile.ImageDigest, profile.Resources)
	if profile.Key != want.Key || profile.Key.Language != input.Language || profile.Key.Profile != input.Profile ||
		profile.Key.Platform != input.Artifact.Platform || profile.ABIProfile != input.Artifact.ABIProfile ||
		profile.ImageDigest != input.Artifact.ToolchainHash || profile.RuntimeDigest != input.Artifact.RuntimeHash ||
		profile.RuntimeDigest != want.RuntimeDigest || profile.ToolchainIdentity != want.ToolchainIdentity ||
		profile.ProfileRevision != want.ProfileRevision || profile.ABIProfile != want.ABIProfile ||
		profile.Architecture != want.Architecture || profile.Executable != want.Executable ||
		profile.SourceFilename != want.SourceFilename || profile.WorkingDirectory != want.WorkingDirectory ||
		profile.Artifact.Kind != want.Artifact.Kind || !sameStrings(profile.Artifact.Paths, want.Artifact.Paths) ||
		!sameArguments(profile.Arguments, want.Arguments) || !sameInts(profile.SourceRejectionExitCodes, want.SourceRejectionExitCodes) ||
		profile.Resources.PIDsLimit > GoBuildMaxPIDs || profile.Resources.DiskLimitMiB > GoBuildMaxDiskMiB ||
		len(profile.Environment) != len(want.Environment) {
		return BuildPlan{}, invalidConfiguration("BUILD_GO_PROFILE_INVALID", nil)
	}
	for i, env := range profile.Environment {
		if env != want.Environment[i] {
			return BuildPlan{}, invalidConfiguration("BUILD_GO_PROFILE_INVALID", nil)
		}
	}
	if err := validateProfile(profile, profile.Resources); err != nil {
		return BuildPlan{}, err
	}
	return createBuildPlan(profile, input)
}
