package build

// NodeWorkerContract binds the transport and workspace layout to the trusted
// language/profile identities. The caller receives a value, not mutable state.
type NodeWorkerContract struct {
	Language     string
	Profile      string
	Capability   string
	SourcePath   string
	ArtifactPath string
}

const NodeBuildMaxWorkspaceBytes int64 = 96 * 1024 * 1024

func NodeContractForLanguage(language string) (NodeWorkerContract, bool) {
	switch language {
	case "javascript":
		return NodeWorkerContract{"javascript", nodeJSProfile, "javascript.node24", "main.js", "main.js"}, true
	case "typescript":
		return NodeWorkerContract{"typescript", nodeTSProfile, "typescript.tsc59", "main.ts", "out/main.js"}, true
	default:
		return NodeWorkerContract{}, false
	}
}

func NodeContractForProfile(profile string) (NodeWorkerContract, bool) {
	switch profile {
	case nodeJSProfile:
		return NodeContractForLanguage("javascript")
	case nodeTSProfile:
		return NodeContractForLanguage("typescript")
	default:
		return NodeWorkerContract{}, false
	}
}

// ValidateNodeWorkerIdentity leaves the existing non-Node contracts untouched.
// If either side names a Node identity, all fields must match exactly.
func ValidateNodeWorkerIdentity(language, profile, platform string) bool {
	contract, isNodeLanguage := NodeContractForLanguage(language)
	_, isNodeProfile := NodeContractForProfile(profile)
	if !isNodeLanguage && !isNodeProfile {
		return true
	}
	return isNodeLanguage && platform == "linux/amd64" && contract.Profile == profile
}
