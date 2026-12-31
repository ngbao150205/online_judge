package build

const (
	nodeABI          = "node-24-linux-amd64"
	nodeJSProfile    = "linux-amd64-node24-js"
	nodeTSProfile    = "linux-amd64-node24-ts59"
	nodeArtifactKind = "NODE_BUNDLE"
)

type JavaScriptNode24Strategy struct{}

func (JavaScriptNode24Strategy) Language() string         { return "javascript" }
func (JavaScriptNode24Strategy) Profile() string          { return nodeJSProfile }
func (JavaScriptNode24Strategy) ToolchainVersion() string { return "24" }

func (s JavaScriptNode24Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	return createNodePlan(s, profile, input)
}

type TypeScript59Strategy struct{}

func (TypeScript59Strategy) Language() string         { return "typescript" }
func (TypeScript59Strategy) Profile() string          { return nodeTSProfile }
func (TypeScript59Strategy) ToolchainVersion() string { return "5.9.3" }

func (s TypeScript59Strategy) CreatePlan(profile ToolchainProfile, input Input) (BuildPlan, error) {
	return createNodePlan(s, profile, input)
}

// NodeToolchainProfiles is deliberately separate from BuiltinToolchainProfiles.
// A deployment must supply the trusted pinned image explicitly. Merely
// registering a strategy does not activate a profile or permit submissions.
func NodeToolchainProfiles(imageReference, digest string, resources ResourcePolicy) []ToolchainProfile {
	if resources.PIDsLimit > 64 {
		resources.PIDsLimit = 64
	}
	if resources.DiskLimitMiB > 96 {
		resources.DiskLimitMiB = 96
	}
	return []ToolchainProfile{
		nodeToolchainProfile(JavaScriptNode24Strategy{}, imageReference, digest, resources),
		nodeToolchainProfile(TypeScript59Strategy{}, imageReference, digest, resources),
	}
}

func nodeToolchainProfile(strategy BuildStrategy, imageReference, digest string, resources ResourcePolicy) ToolchainProfile {
	p := ToolchainProfile{
		Key:            ToolchainKey{Language: strategy.Language(), Profile: strategy.Profile(), Platform: "linux/amd64", ToolchainVersion: strategy.ToolchainVersion()},
		ImageReference: imageReference, ImageDigest: digest, RuntimeDigest: digest,
		ProfileRevision: "v1", ABIProfile: nodeABI, Architecture: "amd64",
		Environment: []EnvironmentVariable{
			{Name: "PATH", Value: "/usr/local/bin:/usr/bin:/bin"},
			{Name: "LANG", Value: "C.UTF-8"},
			{Name: "UV_THREADPOOL_SIZE", Value: "1"},
		},
		WorkingDirectory: "/workspace", SourceRejectionExitCodes: []int{1}, Resources: resources,
	}
	if strategy.Language() == "javascript" {
		p.ToolchainIdentity = "Node.js 24"
		p.Executable = "node"
		p.SourceFilename = "main.js"
		p.Arguments = []ArgumentSpec{{Kind: ArgumentLiteral, Value: "--check"}, {Kind: ArgumentSource}}
		p.Artifact = ArtifactOutputSpec{Kind: nodeArtifactKind, Paths: []string{"main.js"}}
	} else {
		p.ToolchainIdentity = "Node.js 24 / TypeScript 5.9.3"
		p.Executable = "tsc"
		p.SourceFilename = "main.ts"
		p.Arguments = []ArgumentSpec{
			{Kind: ArgumentLiteral, Value: "--strict"},
			{Kind: ArgumentLiteral, Value: "--noEmitOnError"},
			{Kind: ArgumentLiteral, Value: "--target"}, {Kind: ArgumentLiteral, Value: "ES2022"},
			{Kind: ArgumentLiteral, Value: "--module"}, {Kind: ArgumentLiteral, Value: "commonjs"},
			{Kind: ArgumentLiteral, Value: "--moduleResolution"}, {Kind: ArgumentLiteral, Value: "node"},
			{Kind: ArgumentLiteral, Value: "--typeRoots"}, {Kind: ArgumentLiteral, Value: "/opt/judge-node/node_modules/@types"},
			{Kind: ArgumentLiteral, Value: "--types"}, {Kind: ArgumentLiteral, Value: "node"},
			{Kind: ArgumentLiteral, Value: "--rootDir"}, {Kind: ArgumentLiteral, Value: "/workspace"},
			{Kind: ArgumentLiteral, Value: "--outDir"}, {Kind: ArgumentLiteral, Value: "out"},
			{Kind: ArgumentSource},
		}
		p.Artifact = ArtifactOutputSpec{Kind: nodeArtifactKind, Paths: []string{"out/main.js"}}
	}
	return p
}

func createNodePlan(strategy BuildStrategy, profile ToolchainProfile, input Input) (BuildPlan, error) {
	want := nodeToolchainProfile(strategy, profile.ImageReference, profile.ImageDigest, profile.Resources)
	if profile.Key != want.Key || profile.Key.Language != input.Language || profile.Key.Profile != input.Profile ||
		profile.Key.Platform != input.Artifact.Platform || profile.ABIProfile != input.Artifact.ABIProfile ||
		profile.ImageDigest != input.Artifact.ToolchainHash || profile.RuntimeDigest != input.Artifact.RuntimeHash ||
		profile.RuntimeDigest != want.RuntimeDigest || profile.ToolchainIdentity != want.ToolchainIdentity ||
		profile.ProfileRevision != want.ProfileRevision || profile.ABIProfile != want.ABIProfile ||
		profile.Architecture != want.Architecture || profile.Executable != want.Executable ||
		profile.SourceFilename != want.SourceFilename || profile.WorkingDirectory != want.WorkingDirectory ||
		profile.Artifact.Kind != want.Artifact.Kind || !sameStrings(profile.Artifact.Paths, want.Artifact.Paths) ||
		!sameArguments(profile.Arguments, want.Arguments) || !sameInts(profile.SourceRejectionExitCodes, want.SourceRejectionExitCodes) ||
		profile.Resources.PIDsLimit > 64 || profile.Resources.DiskLimitMiB > 96 ||
		len(profile.Environment) != len(want.Environment) {
		return BuildPlan{}, invalidConfiguration("BUILD_NODE_PROFILE_INVALID", nil)
	}
	for i, env := range profile.Environment {
		if env != want.Environment[i] {
			return BuildPlan{}, invalidConfiguration("BUILD_NODE_PROFILE_INVALID", nil)
		}
	}
	if err := validateProfile(profile, profile.Resources); err != nil {
		return BuildPlan{}, err
	}
	return createBuildPlan(profile, input)
}
