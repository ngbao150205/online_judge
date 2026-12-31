//go:build linux

package hostagent

import (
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

func TestSPV2NodeContainerdEndToEnd(t *testing.T) {
	if os.Getenv("JUDGE_CONTAINERD_INTEGRATION") != "true" {
		t.Skip("real containerd integration is opt-in")
	}

	image := strings.TrimSpace(os.Getenv("JUDGE_CONTAINERD_IMAGE_REF"))
	digest, err := build.PinnedImageDigest(image)
	if err != nil {
		t.Fatal(err)
	}

	policy := build.ResourcePolicy{
		WallTimeLimitMs: 30000,
		// 1024 MiB accommodates ~516-518 MiB tsc peak under QEMU 8.2.3; native AMD64 peak checked in D2-E.
		MemoryLimitMiB:     1024,
		MemorySwapLimitMiB: 1024,
		CPUQuotaMilli:      1000,
		CPUTimeLimitMs:     30000,
		DiskLimitMiB:       96,
		PIDsLimit:          64,
		OutputLimitBytes:   1 << 20,
		ArtifactLimitBytes: 16 << 20,
	}

	profiles := build.NodeToolchainProfiles(image, digest, policy)
	if len(profiles) != 2 {
		t.Fatalf("expected 2 node profiles, got %d", len(profiles))
	}

	makeImmutable := func(
		attempt, lang, profile, tcDigest string,
	) build.ImmutableConfiguration {
		return build.ImmutableConfiguration{
			SchemaVersion:     1,
			ExecutionID:       "11111111-1111-4111-8111-111111111111",
			BuildJobID:        "22222222-2222-4222-8222-222222222222",
			BuildAttemptID:    attempt,
			FencingGeneration: "2",
			Language:          lang,
			TargetProfile:     profile,
			PolicyVersion:     "policy-v2",
			DeadlineAt: time.Now().UTC().
				Add(45 * time.Second).Format(time.RFC3339Nano),
			Limits: build.Limits{
				TimeLimitMs:      30000,
				MemoryLimitMiB:   1024,
				OutputLimitBytes: 1 << 20,
			},
			Artifact: build.ArtifactConfiguration{
				Platform:      "linux/amd64",
				ABIProfile:    "node-24-linux-amd64",
				ToolchainHash: tcDigest,
				RuntimeHash:   tcDigest,
			},
		}
	}

	newRunner := func(t *testing.T, ws string) *BuildRunner {
		t.Helper()
		r, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
			SocketPath:          "/run/containerd/containerd.sock",
			Namespace:           "kltn-build",
			WorkspaceRoot:       ws,
			RequireScratchQuota: false,
			ToolchainProfiles:   profiles,
			HostMaxResources:    policy,
		})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}

	setupWS := func(t *testing.T, filename string, src []byte) (string, string) {
		t.Helper()
		ws := t.TempDir()
		p := filepath.Join(ws, filename)
		if err := os.WriteFile(p, src, 0600); err != nil {
			t.Fatal(err)
		}
		if os.Geteuid() == 0 {
			if err := os.Chown(ws, 1000, 1000); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(p, 1000, 1000); err != nil {
				t.Fatal(err)
			}
		}
		return ws, p
	}

	assertCleanup := func(t *testing.T, res build.SandboxResult) {
		t.Helper()
		if !res.Evidence.ProcessExited ||
			!res.Evidence.TerminationObserved ||
			!res.Evidence.ProcessGroupGone ||
			!res.ContainerEvidence.Created ||
			!res.ContainerEvidence.Started ||
			!res.ContainerEvidence.Removed {
			t.Fatalf("incomplete cleanup evidence: %+v %+v",
				res.Evidence, res.ContainerEvidence)
		}
	}

	buildInput := func(
		t *testing.T, ws, wsID, attempt, lang, srcName string,
		src []byte, sum []byte, claimedProfile string,
		imm build.ImmutableConfiguration,
	) (build.Input, error) {
		t.Helper()
		encoded, err := json.Marshal(imm)
		if err != nil {
			t.Fatal(err)
		}
		in, err := build.ValidateBuildInput(build.BackendBuildInput{
			Source:          src,
			ExpectedSHA256:  sum,
			Language:        lang,
			ImmutableConfig: encoded,
			ClaimedAttempt: build.AttemptIdentity{
				ExecutionID:    imm.ExecutionID,
				BuildJobID:     imm.BuildJobID,
				BuildAttemptID: attempt,
				Generation:     2,
			},
			ClaimedProfile: claimedProfile,
		})
		if err != nil {
			return build.Input{}, err
		}
		in.WorkspaceID = wsID
		in.WorkspacePath = ws
		in.ProcessUID = 1000
		in.ProcessGID = 1000
		_ = srcName
		return in, nil
	}

	validJS := "const x = 42;\nconsole.log(x);\n"
	validTS := "const greet = (n: string): string => `hi ${n}`;\nexport default greet;\n"

	runCases := []struct {
		name      string
		lang      string
		profile   string
		filename  string
		source    string
		attempt   string
		wsID      string
		rejected  bool
		tsContain string
	}{
		{
			name:     "js_valid_node_bundle",
			lang:     "javascript",
			profile:  "linux-amd64-node24-js",
			filename: "main.js",
			source:   validJS,
			attempt:  "55555555-5555-4555-8555-555555555501",
			wsID:     "66666666-6666-4666-8666-666666666601",
		},
		{
			name:     "js_invalid_syntax",
			lang:     "javascript",
			profile:  "linux-amd64-node24-js",
			filename: "main.js",
			source:   "const x = ;\n",
			attempt:  "55555555-5555-4555-8555-555555555502",
			wsID:     "66666666-6666-4666-8666-666666666602",
			rejected: true,
		},
		{
			name:      "ts_valid_node_bundle",
			lang:      "typescript",
			profile:   "linux-amd64-node24-ts59",
			filename:  "main.ts",
			source:    validTS,
			attempt:   "55555555-5555-4555-8555-555555555503",
			wsID:      "66666666-6666-4666-8666-666666666603",
			tsContain: "exports.default = greet",
		},
		{
			name:     "ts_invalid_syntax",
			lang:     "typescript",
			profile:  "linux-amd64-node24-ts59",
			filename: "main.ts",
			source:   "const x = ;\n",
			attempt:  "55555555-5555-4555-8555-555555555504",
			wsID:     "66666666-6666-4666-8666-666666666604",
			rejected: true,
		},
		{
			name:     "ts_invalid_type",
			lang:     "typescript",
			profile:  "linux-amd64-node24-ts59",
			filename: "main.ts",
			source:   "const n: number = \"oops\";\n",
			attempt:  "55555555-5555-4555-8555-555555555505",
			wsID:     "66666666-6666-4666-8666-666666666605",
			rejected: true,
		},
	}

	for _, tc := range runCases {
		t.Run(tc.name, func(t *testing.T) {
			src := []byte(tc.source)
			ws, _ := setupWS(t, tc.filename, src)
			sum := sha256.Sum256(src)
			imm := makeImmutable(tc.attempt, tc.lang, tc.profile, digest)
			in, err := buildInput(
				t, ws, tc.wsID, tc.attempt, tc.lang, tc.filename,
				src, sum[:], tc.profile, imm,
			)
			if err != nil {
				t.Fatal(err)
			}
			res := newRunner(t, ws).RunBuild(context.Background(), in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			if res.ConfigurationErrorCode != "" ||
				res.InfrastructureErrorCode != "" ||
				res.BuildTimeoutCode != "" {
				t.Fatalf("config=%q infra=%q timeout=%q stdout=%q",
					res.ConfigurationErrorCode,
					res.InfrastructureErrorCode,
					res.BuildTimeoutCode,
					string(res.Output.Stdout))
			}
			assertCleanup(t, res)

			if res.CompilerRejected != tc.rejected {
				t.Fatalf("CompilerRejected=%v want=%v stdout=%q",
					res.CompilerRejected, tc.rejected, string(res.Output.Stdout))
			}
			if tc.rejected {
				if res.StagedArtifact != nil {
					t.Fatal("rejected source produced an artifact")
				}
				t.Logf("%s_REJECTION_VERIFIED", strings.ToUpper(tc.lang))
				return
			}
			if res.StagedArtifact == nil {
				t.Fatal("missing NODE_BUNDLE artifact")
			}
			meta := res.StagedArtifact.Metadata()
			if meta.Kind != "NODE_BUNDLE" ||
				meta.Platform != "linux/amd64" ||
				meta.ABIProfile != "node-24-linux-amd64" ||
				meta.SizeBytes == 0 ||
				meta.ToolchainDigest != digest ||
				meta.RuntimeDigest != digest {
				t.Fatalf("unexpected artifact metadata: %+v", meta)
			}
			actual, err := io.ReadAll(res.StagedArtifact)
			if err != nil {
				t.Fatal(err)
			}
			if uint64(len(actual)) != meta.SizeBytes {
				t.Fatalf("size mismatch: got=%d meta=%d", len(actual), meta.SizeBytes)
			}
			if tc.tsContain != "" {
				if !strings.Contains(string(actual), tc.tsContain) {
					t.Fatalf("unexpected emitted JS: %q", string(actual))
				}
			} else if string(actual) != tc.source {
				t.Fatalf("JS artifact bytes mismatch: got=%q", string(actual))
			}
			ad := sha256.Sum256(actual)
			if strings.TrimPrefix(meta.SHA256, "sha256:") != hex.EncodeToString(ad[:]) {
				t.Fatal("artifact digest mismatch")
			}
			t.Logf("%s_NODE_BUNDLE_VERIFIED size=%d sha256=%s",
				strings.ToUpper(tc.lang), meta.SizeBytes, meta.SHA256)
		})
	}

	t.Run("wrong_profile_rejected", func(t *testing.T) {
		src := []byte(validJS)
		ws, _ := setupWS(t, "main.js", src)
		sum := sha256.Sum256(src)
		att := "55555555-5555-4555-8555-555555555506"
		imm := makeImmutable(att, "javascript", "linux-amd64-node24-ts59", digest)
		in, err := buildInput(
			t, ws, "66666666-6666-4666-8666-666666666606", att,
			"javascript", "main.js", src, sum[:], "linux-amd64-node24-ts59", imm,
		)
		if err != nil {
			t.Logf("WRONG_PROFILE_INPUT_REJECTED=%v", err)
			return
		}
		res := newRunner(t, ws).RunBuild(context.Background(), in)
		if res.StagedArtifact != nil {
			defer res.StagedArtifact.Close()
			t.Fatal("wrong profile produced artifact")
		}
		if res.ConfigurationErrorCode == "" || res.ContainerEvidence.Created {
			t.Fatalf("expected fail-closed config rejection: config=%q created=%v",
				res.ConfigurationErrorCode, res.ContainerEvidence.Created)
		}
		t.Logf("WRONG_PROFILE_RUNNER_REJECTED=%s", res.ConfigurationErrorCode)
	})

	t.Run("wrong_digest_rejected", func(t *testing.T) {
		src := []byte(validJS)
		ws, _ := setupWS(t, "main.js", src)
		sum := sha256.Sum256(src)
		att := "55555555-5555-4555-8555-555555555507"
		badDigest := "sha256:" + strings.Repeat("b", 64)
		imm := makeImmutable(att, "javascript", "linux-amd64-node24-js", badDigest)
		in, err := buildInput(
			t, ws, "66666666-6666-4666-8666-666666666607", att,
			"javascript", "main.js", src, sum[:], "linux-amd64-node24-js", imm,
		)
		if err != nil {
			t.Logf("WRONG_DIGEST_INPUT_REJECTED=%v", err)
			return
		}
		res := newRunner(t, ws).RunBuild(context.Background(), in)
		if res.StagedArtifact != nil {
			defer res.StagedArtifact.Close()
			t.Fatal("wrong digest produced artifact")
		}
		if res.ConfigurationErrorCode == "" || res.ContainerEvidence.Created {
			t.Fatalf("expected fail-closed digest rejection: config=%q created=%v",
				res.ConfigurationErrorCode, res.ContainerEvidence.Created)
		}
		t.Logf("WRONG_DIGEST_RUNNER_REJECTED=%s", res.ConfigurationErrorCode)
	})

	t.Run("source_checksum_mismatch_rejected", func(t *testing.T) {
		src := []byte(validJS)
		ws, _ := setupWS(t, "main.js", src)
		sum := sha256.Sum256(src)
		sum[0] ^= 0xff
		att := "55555555-5555-4555-8555-555555555508"
		imm := makeImmutable(att, "javascript", "linux-amd64-node24-js", digest)
		if _, err := buildInput(
			t, ws, "66666666-6666-4666-8666-666666666608", att,
			"javascript", "main.js", src, sum[:], "linux-amd64-node24-js", imm,
		); err == nil {
			t.Fatal("accepted mismatched source checksum")
		}
		t.Log("SOURCE_CHECKSUM_MISMATCH_REJECTED")
	})

	t.Run("path_traversal_profile_rejected", func(t *testing.T) {
		src := []byte(validTS)
		ws, _ := setupWS(t, "main.ts", src)
		sum := sha256.Sum256(src)
		att := "55555555-5555-4555-8555-555555555509"
		imm := makeImmutable(att, "typescript", "linux-amd64-node24-ts59", digest)
		in, err := buildInput(
			t, ws, "66666666-6666-4666-8666-666666666609", att,
			"typescript", "main.ts", src, sum[:], "linux-amd64-node24-ts59", imm,
		)
		if err != nil {
			t.Fatal(err)
		}
		bad := profiles[1]
		bad.Artifact = build.ArtifactOutputSpec{
			Kind:  "NODE_BUNDLE",
			Paths: []string{"../escape.js"},
		}
		if _, err := (build.TypeScript59Strategy{}).CreatePlan(bad, in); err == nil {
			t.Fatal("accepted path traversal output path")
		}
		t.Log("PATH_TRAVERSAL_PROFILE_REJECTED")
	})

	t.Run("ts_symlink_out_rejected", func(t *testing.T) {
		src := []byte(validTS)
		ws, _ := setupWS(t, "main.ts", src)
		target := filepath.Join(ws, "secret.txt")
		if err := os.WriteFile(target, []byte("DO_NOT_LEAK\n"), 0600); err != nil {
			t.Fatal(err)
		}
		outDir := filepath.Join(ws, "out")
		if err := os.Mkdir(outDir, 0700); err != nil {
			t.Fatal(err)
		}
		if os.Geteuid() == 0 {
			_ = os.Chown(target, 1000, 1000)
			_ = os.Chown(outDir, 1000, 1000)
		}
		if err := os.Symlink("../secret.txt", filepath.Join(outDir, "main.js")); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(src)
		att := "55555555-5555-4555-8555-555555555510"
		imm := makeImmutable(att, "typescript", "linux-amd64-node24-ts59", digest)
		in, err := buildInput(
			t, ws, "66666666-6666-4666-8666-666666666610", att,
			"typescript", "main.ts", src, sum[:], "linux-amd64-node24-ts59", imm,
		)
		if err != nil {
			t.Fatal(err)
		}
		res := newRunner(t, ws).RunBuild(context.Background(), in)
		if res.StagedArtifact != nil {
			defer res.StagedArtifact.Close()
			t.Fatal("symlinked TS output was staged as artifact")
		}
		if res.ContainerEvidence.Created {
			assertCleanup(t, res)
		}
		secretAfter, _ := os.ReadFile(target)
		secretOverwritten := string(secretAfter) != "DO_NOT_LEAK\n"
		if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" {
			t.Fatalf("expected BUILD_ARTIFACT_INVALID for relative symlinked TS output, got config=%q infra=%q rejected=%v secret_overwritten=%v stdout=%q",
				res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.CompilerRejected, secretOverwritten, string(res.Output.Stdout))
		}
		t.Logf("TS_SYMLINK_REJECTED config=%q infra=%q rejected=%v secret_overwritten=%v",
			res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.CompilerRejected, secretOverwritten)
	})
}
