package build

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"testing"
)

func validBackendInput(t *testing.T, language string) BackendBuildInput {
	t.Helper()
	source := []byte("intentionally inert test source\n")
	if language == "python" {
		source = []byte("inert test source\n")
	}
	digest := sha256.Sum256(source)
	profile, abi := "linux-amd64-cpp-gcc14", "gcc-14-linux-amd64"
	if language == "python" {
		profile, abi = "linux-amd64-python312", "python-3.12-linux-amd64"
	}
	if language == "c" {
		profile = "linux-amd64-c-gcc14"
	}
	config := ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: "10000000-0000-4000-8000-000000000001",
		BuildJobID: "20000000-0000-4000-8000-000000000002", BuildAttemptID: "30000000-0000-4000-8000-000000000003",
		FencingGeneration: "7", Language: language, TargetProfile: profile, PolicyVersion: "be-2.2-v1",
		DeadlineAt: "2030-01-01T00:00:00.000Z", Limits: Limits{TimeLimitMs: 2000, MemoryLimitMiB: 256, OutputLimitBytes: 4096},
		Artifact: ArtifactConfiguration{Platform: "linux/amd64", ABIProfile: abi,
			ToolchainHash: "sha256:" + hex.EncodeToString(make([]byte, 32)), RuntimeHash: "sha256:" + hex.EncodeToString(make([]byte, 32))},
	}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	return BackendBuildInput{Source: source, ExpectedSHA256: digest[:], Language: language, ImmutableConfig: encoded,
		ClaimedAttempt: AttemptIdentity{ExecutionID: config.ExecutionID, BuildJobID: config.BuildJobID,
			BuildAttemptID: config.BuildAttemptID, Generation: 7}, ClaimedProfile: profile}
}

func TestValidateBuildInputAcceptsImmutableCppInput(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	input, err := ValidateBuildInput(raw)
	if err != nil {
		t.Fatal(err)
	}
	if input.BuildJobID != "20000000-0000-4000-8000-000000000002" || input.BuildAttemptID != "30000000-0000-4000-8000-000000000003" || input.Generation != 7 {
		t.Fatalf("attempt identity not preserved: %+v", input)
	}
	if input.Profile != "linux-amd64-cpp-gcc14" || input.Language != "cpp" || input.PolicyVersion != "be-2.2-v1" {
		t.Fatalf("configuration not preserved: %+v", input)
	}
	input.Source[0] = 'X'
	if raw.Source[0] == 'X' {
		t.Fatal("validated source must not alias the transport buffer")
	}
}

func TestValidateBuildInputAcceptsPythonProfile(t *testing.T) {
	input, err := ValidateBuildInput(validBackendInput(t, "python"))
	if err != nil || input.Profile != "linux-amd64-python312" || input.Artifact.ABIProfile != "python-3.12-linux-amd64" {
		t.Fatalf("input=%+v err=%v", input, err)
	}
}

func TestValidateBuildInputRejectsSourceDigestMismatch(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	raw.Source[0] ^= 1
	_, err := ValidateBuildInput(raw)
	inputErr, ok := err.(*InputError)
	if !ok || inputErr.Code != "BUILD_SOURCE_DIGEST_MISMATCH" || inputErr.Kind != FailureSystemError {
		t.Fatalf("expected source integrity rejection, got %v", err)
	}
}

func TestValidateBuildInputAllowsFutureLanguageAndProfileForStrategyResolution(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	var config ImmutableConfiguration
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config.Language = "java"
	config.TargetProfile = "linux-amd64-java17"
	config.Artifact.ABIProfile = "java-17-linux-amd64"
	raw.Language = "java"
	raw.ClaimedProfile = config.TargetProfile
	raw.ImmutableConfig, _ = json.Marshal(config)
	input, err := ValidateBuildInput(raw)
	if err != nil || input.Language != "java" || input.Profile != "linux-amd64-java17" {
		t.Fatalf("future language should pass transport validation: input=%+v err=%v", input, err)
	}

	config.TargetProfile = "linux-amd64-cpp-future-profile"
	raw.ImmutableConfig, _ = json.Marshal(config)
	raw.ClaimedProfile = config.TargetProfile
	if _, err := ValidateBuildInput(raw); err != nil {
		t.Fatalf("unknown but syntactically valid profile should reach Strategy Registry: %v", err)
	}

	raw.Language = "Java;sh"
	config.Language = raw.Language
	raw.ImmutableConfig, _ = json.Marshal(config)
	if _, err := ValidateBuildInput(raw); err == nil {
		t.Fatal("malformed language identifier accepted")
	}
}

func TestValidateBuildInputRejectsInvalidAttemptIdentityAndLimits(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	var config ImmutableConfiguration
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config.FencingGeneration = "0"
	raw.ImmutableConfig, _ = json.Marshal(config)
	if _, err := ValidateBuildInput(raw); err == nil {
		t.Fatal("zero generation accepted")
	}

	raw = validBackendInput(t, "cpp")
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config.BuildJobID = "not-a-uuid"
	raw.ImmutableConfig, _ = json.Marshal(config)
	if _, err := ValidateBuildInput(raw); err == nil {
		t.Fatal("invalid BuildJob ID accepted")
	}
}

func TestValidateBuildInputBindsFetchedConfigToClaim(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	raw.ClaimedAttempt.Generation = 6
	_, err := ValidateBuildInput(raw)
	if inputErr, ok := err.(*InputError); !ok || inputErr.Code != "BUILD_CONFIG_CLAIM_MISMATCH" {
		t.Fatalf("config from a different generation was accepted: %v", err)
	}

	raw = validBackendInput(t, "cpp")
	raw.ClaimedProfile = "linux-amd64-cpp-mutable-tag"
	_, err = ValidateBuildInput(raw)
	if inputErr, ok := err.(*InputError); !ok || inputErr.Code != "BUILD_PROFILE_CLAIM_MISMATCH" {
		t.Fatalf("config from a different claim profile was accepted: %v", err)
	}
}

func TestValidateBuildInputRejectsUnknownImmutableConfigFields(t *testing.T) {
	raw := validBackendInput(t, "cpp")
	var config map[string]any
	if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
		t.Fatal(err)
	}
	config["unrecognizedPolicyOverride"] = true
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	raw.ImmutableConfig = encoded
	if _, err := ValidateBuildInput(raw); err == nil {
		t.Fatal("expected unknown immutable config field to be rejected")
	}
}

func TestValidateBuildInputAcceptsBackendImmutableConfigFields(t *testing.T) {
	cases := []struct {
		name        string
		retryPolicy map[string]any
	}{
		{
			name: "acceptance_shape",
			retryPolicy: map[string]any{
				"maxAttempts":   1,
				"policyVersion": "be-2.2-v1",
			},
		},
		{
			name: "integration_test_shape_with_capabilities",
			retryPolicy: map[string]any{
				"maxAttempts":          2,
				"policyVersion":        "build-claim-test-v1",
				"requiredCapabilities": []string{"compiler.experimental"},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw := validBackendInput(t, "cpp")
			var config map[string]any
			if err := json.Unmarshal(raw.ImmutableConfig, &config); err != nil {
				t.Fatal(err)
			}
			config["retryPolicy"] = tc.retryPolicy
			artifact := config["artifact"].(map[string]any)
			artifact["artifactId"] = "11111111-1111-4111-8111-111111111111"
			artifact["version"] = 1
			artifact["objectKey"] = "artifacts/exec/attempt/payload"
			artifact["manifestKey"] = "artifacts/exec/attempt/manifest"
			encoded, err := json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			raw.ImmutableConfig = encoded

			in, err := ValidateBuildInput(raw)
			if err != nil {
				t.Fatalf("expected backend immutableConfig shape to pass, got: %v", err)
			}
			if in.Artifact.ArtifactID != "11111111-1111-4111-8111-111111111111" || in.Artifact.Version != 1 ||
				in.Artifact.ObjectKey != "artifacts/exec/attempt/payload" ||
				in.Artifact.ManifestKey != "artifacts/exec/attempt/manifest" {
				t.Fatalf("artifact metadata not preserved: %+v", in.Artifact)
			}

			artifact["unrecognizedArtifactField"] = true
			bad, err := json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			raw.ImmutableConfig = bad
			if _, err := ValidateBuildInput(raw); err == nil {
				t.Fatal("expected unknown nested artifact field to be rejected")
			}
		})
	}
}
