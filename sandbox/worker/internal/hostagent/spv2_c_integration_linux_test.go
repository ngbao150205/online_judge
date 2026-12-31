//go:build linux

package hostagent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"debug/elf"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kltn-worker/internal/build"
)

func TestSPV2CContainerdEndToEnd(t *testing.T) {
	if os.Getenv("JUDGE_CONTAINERD_INTEGRATION") != "true" {
		t.Skip("real containerd integration is opt-in")
	}

	image := strings.TrimSpace(os.Getenv("JUDGE_CONTAINERD_IMAGE_REF"))
	digest, err := build.PinnedImageDigest(image)
	if err != nil {
		t.Fatal(err)
	}

	policy := build.ResourcePolicy{
		WallTimeLimitMs:    30000,
		MemoryLimitMiB:     512,
		MemorySwapLimitMiB: 512,
		CPUQuotaMilli:      1000,
		CPUTimeLimitMs:     30000,
		DiskLimitMiB:       1024,
		PIDsLimit:          128,
		OutputLimitBytes:   1 << 20,
		ArtifactLimitBytes: 16 << 20,
	}

	profiles := build.BuiltinToolchainProfiles(
		image, digest, image, digest, policy,
	)[2:3]

	tests := []struct {
		name        string
		source      string
		attempt     string
		workspaceID string
		rejected    bool
	}{
		{
			name:        "valid_c17_source",
			source:      "int main(void) { return 0; }\n",
			attempt:     "33333333-3333-4333-8333-333333333334",
			workspaceID: "44444444-4444-4444-8444-444444444445",
		},
		{
			name:        "invalid_c_syntax",
			source:      "int main(void) { return @; }\n",
			attempt:     "33333333-3333-4333-8333-333333333335",
			workspaceID: "44444444-4444-4444-8444-444444444446",
			rejected:    true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			workspace := t.TempDir()
			source := []byte(tc.source)
			path := filepath.Join(workspace, "main.c")

			if err := os.WriteFile(path, source, 0600); err != nil {
				t.Fatal(err)
			}

			if os.Geteuid() == 0 {
				if err := os.Chown(workspace, 1000, 1000); err != nil {
					t.Fatal(err)
				}
				if err := os.Chown(path, 1000, 1000); err != nil {
					t.Fatal(err)
				}
			}

			sourceDigest := sha256.Sum256(source)

			immutable := build.ImmutableConfiguration{
				SchemaVersion:     1,
				ExecutionID:       "11111111-1111-4111-8111-111111111111",
				BuildJobID:        "22222222-2222-4222-8222-222222222222",
				BuildAttemptID:    tc.attempt,
				FencingGeneration: "2",
				Language:          "c",
				TargetProfile:     "linux-amd64-c-gcc14",
				PolicyVersion:     "policy-v2",
				DeadlineAt:        time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
				Limits: build.Limits{
					TimeLimitMs:      15000,
					MemoryLimitMiB:   256,
					OutputLimitBytes: 1 << 20,
				},
				Artifact: build.ArtifactConfiguration{
					Platform:      "linux/amd64",
					ABIProfile:    "gcc-14-linux-amd64",
					ToolchainHash: digest,
					RuntimeHash:   digest,
				},
			}

			encoded, err := json.Marshal(immutable)
			if err != nil {
				t.Fatal(err)
			}

			input, err := build.ValidateBuildInput(build.BackendBuildInput{
				Source:          source,
				ExpectedSHA256:  sourceDigest[:],
				Language:        "c",
				ImmutableConfig: encoded,
				ClaimedAttempt: build.AttemptIdentity{
					ExecutionID:    immutable.ExecutionID,
					BuildJobID:     immutable.BuildJobID,
					BuildAttemptID: immutable.BuildAttemptID,
					Generation:     2,
				},
				ClaimedProfile: immutable.TargetProfile,
			})
			if err != nil {
				t.Fatal(err)
			}

			input.WorkspaceID = tc.workspaceID
			input.WorkspacePath = workspace
			input.ProcessUID = 1000
			input.ProcessGID = 1000

			runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
				SocketPath:          "/run/containerd/containerd.sock",
				Namespace:           "kltn-build",
				WorkspaceRoot:       workspace,
				RequireScratchQuota: false,
				ToolchainProfiles:   profiles,
				HostMaxResources:    policy,
			})
			if err != nil {
				t.Fatal(err)
			}

			result := runner.RunBuild(context.Background(), input)

			if result.StagedArtifact != nil {
				defer result.StagedArtifact.Close()
			}

			if result.ConfigurationErrorCode != "" ||
				result.InfrastructureErrorCode != "" ||
				result.BuildTimeoutCode != "" {
				t.Fatalf("config=%q infra=%q timeout=%q stdout=%q",
					result.ConfigurationErrorCode,
					result.InfrastructureErrorCode,
					result.BuildTimeoutCode,
					string(result.Output.Stdout))
			}

			if !result.Evidence.ProcessExited ||
				!result.Evidence.TerminationObserved ||
				!result.Evidence.ProcessGroupGone ||
				!result.ContainerEvidence.Created ||
				!result.ContainerEvidence.Started ||
				!result.ContainerEvidence.Removed {
				t.Fatalf("incomplete cleanup evidence: %+v %+v",
					result.Evidence, result.ContainerEvidence)
			}

			if result.CompilerRejected != tc.rejected {
				t.Fatalf("CompilerRejected=%v, want %v",
					result.CompilerRejected, tc.rejected)
			}

			if tc.rejected {
				if result.StagedArtifact != nil {
					t.Fatal("invalid source produced an artifact")
				}
				t.Log("C_SYNTAX_REJECTION_VERIFIED")
				return
			}

			if result.StagedArtifact == nil {
				t.Fatal("missing C executable artifact")
			}

			meta := result.StagedArtifact.Metadata()

			if meta.Kind != "EXECUTABLE" ||
				meta.Platform != "linux/amd64" ||
				meta.ABIProfile != "gcc-14-linux-amd64" ||
				meta.SizeBytes == 0 || meta.ToolchainDigest != digest || meta.RuntimeDigest != digest {
				t.Fatalf("unexpected artifact metadata: %+v", meta)
			}

			actual, err := io.ReadAll(result.StagedArtifact)
			if err != nil {
				t.Fatal(err)
			}
			if uint64(len(actual)) != meta.SizeBytes {
				t.Fatal("artifact size mismatch")
			}
			binary, err := elf.NewFile(bytes.NewReader(actual))
			if err != nil {
				t.Fatal(err)
			}
			defer binary.Close()
			if binary.Machine != elf.EM_X86_64 || binary.Class != elf.ELFCLASS64 ||
				(binary.Type != elf.ET_EXEC && binary.Type != elf.ET_DYN) || binary.Entry == 0 {
				t.Fatalf("not an AMD64 ELF executable: %+v", binary.FileHeader)
			}
			artifactDigest := sha256.Sum256(actual)

			if strings.TrimPrefix(meta.SHA256, "sha256:") !=
				hex.EncodeToString(artifactDigest[:]) {
				t.Fatal("artifact digest mismatch")
			}

			t.Log("C_AMD64_ELF_ARTIFACT_VERIFIED")
			t.Log("C_ARTIFACT_DIGEST_VERIFIED")
		})
	}
}
