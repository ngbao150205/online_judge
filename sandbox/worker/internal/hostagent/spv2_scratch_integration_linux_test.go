//go:build linux

package hostagent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/google/uuid"

	"kltn-worker/internal/build"
)

// This acceptance test exercises real qgroup-backed compiler workspaces. It
// verifies the quota binding and cleanup for each language. The separate
// Btrfs and B1 suites provide the deliberate disk exhaustion workloads.
func TestSPV2QuotaBackedBuilds(t *testing.T) {
	if os.Getenv("JUDGE_SPV2_QUOTA_INTEGRATION") != "true" {
		t.Skip("requires a privileged Linux containerd and Btrfs qgroup host")
	}
	root, meta := os.Getenv("KLTN_BTRFS_ROOT"), os.Getenv("KLTN_BTRFS_META")
	if root == "" || meta == "" {
		t.Fatal("KLTN_BTRFS_ROOT and KLTN_BTRFS_META must identify test directories")
	}
	pinnedImage := func(name string) (string, string) {
		t.Helper()
		ref := os.Getenv(name)
		digest, err := build.PinnedImageDigest(ref)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return ref, digest
	}
	gcc, gccDigest := pinnedImage("JUDGE_SPV2_GCC_IMAGE")
	python, pythonDigest := pinnedImage("JUDGE_SPV2_PYTHON_IMAGE")
	node, nodeDigest := pinnedImage("JUDGE_SPV2_NODE_IMAGE")
	policy := build.ResourcePolicy{
		WallTimeLimitMs: 45000, CPUTimeLimitMs: 45000, CPUQuotaMilli: 1000,
		MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024, PIDsLimit: 64,
		DiskLimitMiB: 32, OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
	}
	profiles := append(build.BuiltinToolchainProfiles(gcc, gccDigest, python, pythonDigest, policy),
		build.NodeToolchainProfiles(node, nodeDigest, policy)...)
	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: profiles, HostMaxResources: policy,
	})
	if err != nil {
		t.Fatal(err)
	}
	sources := map[string]string{
		"c": "int main(void) { return 0; }\n", "cpp": "int main() { return 0; }\n",
		"python": "print(1)\n", "javascript": "console.log(1);\n",
		"typescript": "export const answer: number = 42;\n",
	}
	provider := &build.BtrfsScratchWorkspaceProvider{Config: build.BtrfsScratchConfig{
		WorkerRoot: root, DaemonRoot: root, MetadataRoot: meta,
		BtrfsExecutable: "/usr/bin/btrfs", CommandTimeout: 30 * time.Second,
	}}
	const quotaBytes = 32 << 20
	for _, profile := range profiles {
		t.Run(profile.Key.Language, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
			defer cancel()
			attempt := build.AttemptIdentity{ExecutionID: uuid.NewString(), BuildJobID: uuid.NewString(),
				BuildAttemptID: uuid.NewString(), Generation: 1}
			ws, err := provider.Acquire(ctx, "spv2-quota-"+attempt.BuildAttemptID, 1000, 1000, quotaBytes)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if err := provider.Release(context.Background(), ws); err != nil {
					t.Errorf("release %s: %v", ws.QgroupIdentity, err)
					return
				}
				if _, err := os.Lstat(ws.WorkerPath); !errors.Is(err, os.ErrNotExist) {
					t.Errorf("workspace remains or cannot be verified: %v", err)
				}
			})

			source := []byte(sources[profile.Key.Language])
			sum := sha256.Sum256(source)
			sourcePath := filepath.Join(ws.WorkerPath, profile.SourceFilename)
			if err := os.WriteFile(sourcePath, source, 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(sourcePath, 1000, 1000); err != nil {
				t.Fatal(err)
			}
			immutable, err := json.Marshal(build.ImmutableConfiguration{
				SchemaVersion: 1, ExecutionID: attempt.ExecutionID, BuildJobID: attempt.BuildJobID, BuildAttemptID: attempt.BuildAttemptID,
				FencingGeneration: "1", Language: profile.Key.Language, TargetProfile: profile.Key.Profile, PolicyVersion: "quota-acceptance-v1",
				DeadlineAt: time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
				Limits:     build.Limits{TimeLimitMs: 45000, MemoryLimitMiB: 1024, OutputLimitBytes: 1 << 20},
				Artifact: build.ArtifactConfiguration{Platform: "linux/amd64", ABIProfile: profile.ABIProfile,
					ToolchainHash: profile.ImageDigest, RuntimeHash: profile.RuntimeDigest},
			})
			if err != nil {
				t.Fatal(err)
			}
			input, err := build.ValidateBuildInput(build.BackendBuildInput{
				Source: source, ExpectedSHA256: sum[:], Language: profile.Key.Language, ImmutableConfig: immutable,
				ClaimedAttempt: attempt, ClaimedProfile: profile.Key.Profile,
			})
			if err != nil {
				t.Fatal(err)
			}
			input.WorkspaceID, input.WorkspacePath = uuid.NewString(), ws.Path
			input.ProcessUID, input.ProcessGID = ws.AccessUID, ws.AccessGID
			unverified := runner.RunBuild(ctx, input)
			if unverified.ConfigurationErrorCode != "BUILD_SCRATCH_QUOTA_UNENFORCED" || unverified.ContainerEvidence.Created || unverified.StagedArtifact != nil {
				t.Fatalf("missing scratch proof failed to block launch: %+v", unverified)
			}

			input.WorkspaceQuotaEnforced, input.WorkspaceQuotaLimitBytes = ws.QuotaEnforced, ws.EffectiveLimitBytes
			input.WorkspaceQgroupID = ws.QgroupIdentity
			input.WorkspaceQuotaUsageBytes, err = provider.ObservedUsage(ctx, ws)
			if err != nil {
				t.Fatal(err)
			}
			result := runner.RunBuild(ctx, input)
			if result.StagedArtifact != nil {
				defer result.StagedArtifact.Close()
			}
			evidence := result.ContainerEvidence
			if result.ConfigurationErrorCode != "" || result.InfrastructureErrorCode != "" || result.BuildTimeoutCode != "" ||
				result.CompilerRejected || result.StagedArtifact == nil || !result.Evidence.ProcessGroupGone ||
				!evidence.TerminationVerified || !evidence.Removed || !evidence.ScratchQuotaEnforced ||
				evidence.ScratchLimitBytes != quotaBytes || evidence.ScratchQgroupID != ws.QgroupIdentity {
				t.Fatalf("quota-backed build failed: config=%q infra=%q timeout=%q rejected=%t stderr=%q evidence=%+v",
					result.ConfigurationErrorCode, result.InfrastructureErrorCode, result.BuildTimeoutCode,
					result.CompilerRejected, result.Output.Stderr, evidence)
			}
			usage, err := provider.ObservedUsage(ctx, ws)
			if err != nil || usage == 0 || usage > quotaBytes {
				t.Fatalf("post-build quota accounting: usage=%d err=%v", usage, err)
			}
			t.Logf("qgroup=%s limit=%d usage=%d cpuMs=%d", ws.QgroupIdentity, quotaBytes, usage, evidence.CPUTimeMs)
		})
	}
}
