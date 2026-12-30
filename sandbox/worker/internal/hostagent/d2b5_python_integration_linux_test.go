//go:build linux

package hostagent

import (
	"bytes"
	"context"
	"crypto/sha256"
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

func TestD2B5PythonContainerdEndToEnd(t *testing.T) {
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
	)[1:2]

	tests := []struct {
		name        string
		source      string
		attempt     string
		workspaceID string
		rejected    bool
	}{
		{
			name:        "valid_python_source_not_executed",
			source:      "raise RuntimeError('must not execute during build')\n",
			attempt:     "33333333-3333-4333-8333-333333333334",
			workspaceID: "44444444-4444-4444-8444-444444444445",
		},
		{
			name:        "invalid_python_syntax",
			source:      "def broken(:\n",
			attempt:     "33333333-3333-4333-8333-333333333335",
			workspaceID: "44444444-4444-4444-8444-444444444446",
			rejected:    true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			workspace := t.TempDir()
			source := []byte(tc.source)
			path := filepath.Join(workspace, "main.py")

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
				Language:          "python",
				TargetProfile:     "linux-amd64-python312",
				PolicyVersion:     "policy-v2",
				DeadlineAt:        time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
				Limits: build.Limits{
					TimeLimitMs:      15000,
					MemoryLimitMiB:   256,
					OutputLimitBytes: 1 << 20,
				},
				Artifact: build.ArtifactConfiguration{
					Platform:      "linux/amd64",
					ABIProfile:    "python-3.12-linux-amd64",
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
				Language:        "python",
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
				t.Log("PYTHON_SYNTAX_REJECTION_VERIFIED")
				return
			}

			if result.StagedArtifact == nil {
				t.Fatal("missing Python source artifact")
			}

			meta := result.StagedArtifact.Metadata()

			if meta.Kind != "SOURCE" ||
				meta.Platform != "linux/amd64" ||
				meta.ABIProfile != "python-3.12-linux-amd64" ||
				meta.SizeBytes != uint64(len(source)) {
				t.Fatalf("unexpected artifact metadata: %+v", meta)
			}

			actual, err := io.ReadAll(result.StagedArtifact)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(actual, source) {
				t.Fatal("artifact does not preserve original source")
			}

			if strings.TrimPrefix(meta.SHA256, "sha256:") !=
				hex.EncodeToString(sourceDigest[:]) {
				t.Fatal("artifact digest mismatch")
			}

			t.Log("PYTHON_SOURCE_ARTIFACT_VERIFIED")
			t.Log("PYTHON_BUILD_NON_EXECUTION_VERIFIED")
		})
	}
}
