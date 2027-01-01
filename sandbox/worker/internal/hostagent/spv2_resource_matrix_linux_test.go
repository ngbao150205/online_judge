//go:build linux

package hostagent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"

	"kltn-worker/internal/build"
)

func mustPinnedResourceImage(t *testing.T, envName string) (string, string) {
	t.Helper()
	ref := os.Getenv(envName)
	digest, err := build.PinnedImageDigest(ref)
	if err != nil {
		t.Fatalf("%s: %v", envName, err)
	}
	return ref, digest
}

func acquireQuotaWorkspace(t *testing.T, provider *build.BtrfsScratchWorkspaceProvider, label string, quotaBytes uint64) build.ScratchWorkspace {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ws, err := provider.Acquire(ctx, fmt.Sprintf("spv2-res-%s-%s", label, uuid.NewString()), 1000, 1000, quotaBytes)
	if err != nil {
		t.Fatalf("acquire workspace %s: %v", label, err)
	}
	t.Cleanup(func() {
		if err := provider.Release(context.Background(), ws); err != nil {
			t.Errorf("release %s (%s): %v", label, ws.QgroupIdentity, err)
			return
		}
		if _, err := os.Lstat(ws.WorkerPath); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("workspace %s remains or cannot be verified: %v", ws.WorkerPath, err)
		}
	})
	return ws
}

func stageWorkspaceSource(t *testing.T, ws build.ScratchWorkspace, filename string, source []byte) {
	t.Helper()
	p := filepath.Join(ws.WorkerPath, filename)
	f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		t.Fatalf("open source %s: %v", p, err)
	}
	if _, err := f.Write(source); err != nil {
		_ = f.Close()
		t.Fatalf("write source %s: %v", p, err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		t.Fatalf("sync source %s: %v", p, err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("close source %s: %v", p, err)
	}
	if err := os.Chown(p, 1000, 1000); err != nil {
		t.Fatalf("chown source %s: %v", p, err)
	}
}

func fillIncompressibleBytes(dst []byte, seed uint32) uint32 {
	x := seed
	for i := range dst {
		x ^= x << 13
		x ^= x >> 17
		x ^= x << 5
		dst[i] = byte(x)
	}
	return x
}

func prefillQuotaHeadroom(t *testing.T, provider *build.BtrfsScratchWorkspaceProvider, ws build.ScratchWorkspace, quotaBytes, targetHeadroom uint64) uint64 {
	t.Helper()
	ctx := context.Background()
	fillerPath := filepath.Join(ws.WorkerPath, ".quota_filler")
	f, err := os.OpenFile(fillerPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		t.Fatalf("open filler: %v", err)
	}
	defer func() {
		_ = f.Sync()
		_ = f.Close()
		_ = os.Chown(fillerPath, 1000, 1000)
	}()
	const maxStep = 1 << 20
	buf := make([]byte, maxStep)
	seed := uint32(0x9e3779b9)
	seed = fillIncompressibleBytes(buf, seed)

	for i := 0; i < 256; i++ {
		usage, err := provider.ObservedUsage(ctx, ws)
		if err != nil {
			t.Fatalf("observed usage during prefill: %v", err)
		}
		if usage >= quotaBytes || quotaBytes-usage <= targetHeadroom {
			return usage
		}
		need := (quotaBytes - usage) - targetHeadroom
		writeLen := maxStep
		switch {
		case need <= 4<<10:
			writeLen = int(need)
		case need <= 16<<10:
			writeLen = 4 << 10
		case need <= 64<<10:
			writeLen = 16 << 10
		case need <= 256<<10:
			writeLen = 64 << 10
		case need <= 1<<20:
			writeLen = 256 << 10
		}
		buf[0] ^= byte(i)
		buf[writeLen-1] ^= byte(i >> 8)
		if _, err := f.Write(buf[:writeLen]); err != nil {
			if errors.Is(err, syscall.EDQUOT) {
				break
			}
			t.Fatalf("prefill write failed: %v", err)
		}
		if err := f.Sync(); err != nil {
			if errors.Is(err, syscall.EDQUOT) {
				break
			}
			t.Fatalf("prefill sync failed: %v", err)
		}
	}
	if err := f.Sync(); err != nil && !errors.Is(err, syscall.EDQUOT) {
		t.Fatalf("prefill final sync failed: %v", err)
	}
	usage, err := provider.ObservedUsage(ctx, ws)
	if err != nil {
		t.Fatalf("observed usage after prefill: %v", err)
	}
	return usage
}

func makeValidatedBuildInput(t *testing.T, provider *build.BtrfsScratchWorkspaceProvider, ws build.ScratchWorkspace, profile build.ToolchainProfile, source []byte, wallMs, memMiB uint64) build.Input {
	t.Helper()
	attempt := build.AttemptIdentity{
		ExecutionID: uuid.NewString(), BuildJobID: uuid.NewString(),
		BuildAttemptID: uuid.NewString(), Generation: 1,
	}
	sum := sha256.Sum256(source)
	immutable, err := json.Marshal(build.ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: attempt.ExecutionID, BuildJobID: attempt.BuildJobID, BuildAttemptID: attempt.BuildAttemptID,
		FencingGeneration: "1", Language: profile.Key.Language, TargetProfile: profile.Key.Profile, PolicyVersion: "resource-matrix-v1",
		DeadlineAt: time.Now().Add(2 * time.Minute).UTC().Format(time.RFC3339Nano),
		Limits:     build.Limits{TimeLimitMs: wallMs, MemoryLimitMiB: memMiB, OutputLimitBytes: 1 << 20},
		Artifact: build.ArtifactConfiguration{
			Platform: "linux/amd64", ABIProfile: profile.ABIProfile,
			ToolchainHash: profile.ImageDigest, RuntimeHash: profile.RuntimeDigest,
		},
	})
	if err != nil {
		t.Fatalf("marshal immutable config: %v", err)
	}
	input, err := build.ValidateBuildInput(build.BackendBuildInput{
		Source: source, ExpectedSHA256: sum[:], Language: profile.Key.Language, ImmutableConfig: immutable,
		ClaimedAttempt: attempt, ClaimedProfile: profile.Key.Profile,
	})
	if err != nil {
		t.Fatalf("validate build input: %v", err)
	}
	input.WorkspaceID, input.WorkspacePath = uuid.NewString(), ws.Path
	input.ProcessUID, input.ProcessGID = ws.AccessUID, ws.AccessGID
	input.WorkspaceQuotaEnforced, input.WorkspaceQuotaLimitBytes = ws.QuotaEnforced, ws.EffectiveLimitBytes
	input.WorkspaceQgroupID = ws.QgroupIdentity
	usage, err := provider.ObservedUsage(context.Background(), ws)
	if err != nil {
		t.Fatalf("observed usage: %v", err)
	}
	input.WorkspaceQuotaUsageBytes = usage
	return input
}

func makeValidatedBuildInputWithOutput(t *testing.T, provider *build.BtrfsScratchWorkspaceProvider, ws build.ScratchWorkspace, profile build.ToolchainProfile, source []byte, wallMs, memMiB, outputBytes uint64) build.Input {
	t.Helper()
	attempt := build.AttemptIdentity{
		ExecutionID: uuid.NewString(), BuildJobID: uuid.NewString(),
		BuildAttemptID: uuid.NewString(), Generation: 1,
	}
	sum := sha256.Sum256(source)
	immutable, err := json.Marshal(build.ImmutableConfiguration{
		SchemaVersion: 1, ExecutionID: attempt.ExecutionID, BuildJobID: attempt.BuildJobID, BuildAttemptID: attempt.BuildAttemptID,
		FencingGeneration: "1", Language: profile.Key.Language, TargetProfile: profile.Key.Profile, PolicyVersion: "resource-matrix-v1",
		DeadlineAt: time.Now().Add(2 * time.Minute).UTC().Format(time.RFC3339Nano),
		Limits:     build.Limits{TimeLimitMs: wallMs, MemoryLimitMiB: memMiB, OutputLimitBytes: outputBytes},
		Artifact: build.ArtifactConfiguration{
			Platform: "linux/amd64", ABIProfile: profile.ABIProfile,
			ToolchainHash: profile.ImageDigest, RuntimeHash: profile.RuntimeDigest,
		},
	})
	if err != nil {
		t.Fatalf("marshal immutable config: %v", err)
	}
	input, err := build.ValidateBuildInput(build.BackendBuildInput{
		Source: source, ExpectedSHA256: sum[:], Language: profile.Key.Language, ImmutableConfig: immutable,
		ClaimedAttempt: attempt, ClaimedProfile: profile.Key.Profile,
	})
	if err != nil {
		t.Fatalf("validate build input: %v", err)
	}
	input.WorkspaceID, input.WorkspacePath = uuid.NewString(), ws.Path
	input.ProcessUID, input.ProcessGID = ws.AccessUID, ws.AccessGID
	input.WorkspaceQuotaEnforced, input.WorkspaceQuotaLimitBytes = ws.QuotaEnforced, ws.EffectiveLimitBytes
	input.WorkspaceQgroupID = ws.QgroupIdentity
	usage, err := provider.ObservedUsage(context.Background(), ws)
	if err != nil {
		t.Fatalf("observed usage: %v", err)
	}
	input.WorkspaceQuotaUsageBytes = usage
	return input
}

func makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest string, policy build.ResourcePolicy) []build.ToolchainProfile {
	return append(build.BuiltinToolchainProfiles(gcc, gccDigest, python, pythonDigest, policy),
		build.NodeToolchainProfiles(node, nodeDigest, policy)...)
}

func findProfile(t *testing.T, profiles []build.ToolchainProfile, lang string) build.ToolchainProfile {
	t.Helper()
	for _, p := range profiles {
		if p.Key.Language == lang {
			return p
		}
	}
	t.Fatalf("profile not found for language %s", lang)
	return build.ToolchainProfile{}
}

func buildPythonBigPycSource() []byte {
	var b bytes.Buffer
	b.WriteString("DATA = (\n")
	for i := 0; i < 220; i++ {
		fmt.Fprintf(&b, "    'spv2-py-const-%04d-%s',\n", i, strings.Repeat(fmt.Sprintf("%x", i%16), 96))
	}
	b.WriteString(")\nprint(len(DATA))\n")
	return b.Bytes()
}

func buildTypeScriptRealisticSource() []byte {
	return []byte(`import * as crypto from 'crypto';
import * as path from 'path';

export interface DigestRecord {
  readonly file: string;
  readonly sha256: string;
  readonly tags: ReadonlyArray<string>;
}

export function summarize<T extends { id: string }>(items: ReadonlyArray<T>): Record<string, DigestRecord> {
  const out: Record<string, DigestRecord> = {};
  for (const item of items) {
    const file = path.posix.join('artifacts', item.id + '.bin');
    const sha256 = crypto.createHash('sha256').update(file).digest('hex');
    out[item.id] = { file, sha256, tags: ['linux', 'amd64', 'strict'] };
  }
  return out;
}

export const sample = summarize([{ id: 'main' }, { id: 'helper' }]);
`)
}

func buildTypeScriptBigEmitSource() []byte {
	return []byte("export const payload: string = \"" + strings.Repeat("A", 28*1024) + "\";\n")
}

func hasQuotaMessage(s string) bool {
	low := strings.ToLower(s)
	return strings.Contains(low, "disk quota exceeded") || strings.Contains(low, "edquot") || strings.Contains(low, "quota")
}

func hasNoSpaceMessage(s string) bool {
	return strings.Contains(strings.ToLower(s), "no space left on device")
}

func hasQuotaOrSpaceMessage(s string) bool {
	return hasQuotaMessage(s) || hasNoSpaceMessage(s)
}

func hasTSQuotaErrno122(s string) bool {
	low := strings.ToLower(s)
	return strings.Contains(low, "ts5033") && strings.Contains(low, "error -122")
}

func TestSPV2PerLanguageResourceMatrix(t *testing.T) {
	if os.Getenv("JUDGE_SPV2_RESOURCE_MATRIX") != "true" {
		t.Skip("requires privileged Linux containerd and Btrfs qgroup host")
	}
	root, meta := os.Getenv("KLTN_BTRFS_ROOT"), os.Getenv("KLTN_BTRFS_META")
	if root == "" || meta == "" {
		t.Fatal("KLTN_BTRFS_ROOT and KLTN_BTRFS_META must be set")
	}
	gcc, gccDigest := mustPinnedResourceImage(t, "JUDGE_SPV2_GCC_IMAGE")
	python, pythonDigest := mustPinnedResourceImage(t, "JUDGE_SPV2_PYTHON_IMAGE")
	node, nodeDigest := mustPinnedResourceImage(t, "JUDGE_SPV2_NODE_IMAGE")

	provider := &build.BtrfsScratchWorkspaceProvider{Config: build.BtrfsScratchConfig{
		WorkerRoot: root, DaemonRoot: root, MetadataRoot: meta,
		BtrfsExecutable: "/usr/bin/btrfs", CommandTimeout: 30 * time.Second,
	}}
	const quotaBytes uint64 = 32 << 20
	basePolicy := build.ResourcePolicy{
		WallTimeLimitMs: 45000, CPUTimeLimitMs: 45000, CPUQuotaMilli: 1000,
		MemoryLimitMiB: 1024, MemorySwapLimitMiB: 1024, PIDsLimit: 64,
		DiskLimitMiB: 32, OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
	}
	profiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, basePolicy)
	baseRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: profiles, HostMaxResources: basePolicy,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Group A: baseline memory.peak + cpuMs + realistic TS imports
	t.Run("memory_peak_baseline", func(t *testing.T) {
		cases := []struct {
			name   string
			lang   string
			source []byte
		}{
			{"cpp", "cpp", []byte("int main() { return 0; }\n")},
			{"c", "c", []byte("int main(void) { return 0; }\n")},
			{"python", "python", []byte("print(1)\n")},
			{"javascript", "javascript", []byte("console.log(1);\n")},
			{"typescript_minimal", "typescript", []byte("export const answer: number = 42;\n")},
			{"typescript_realistic_imports", "typescript", buildTypeScriptRealisticSource()},
		}
		for _, tc := range cases {
			tc := tc
			t.Run(tc.name, func(t *testing.T) {
				profile := findProfile(t, profiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "mem-"+tc.name, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInput(t, provider, ws, profile, tc.source, 45000, 1024)
				ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
				defer cancel()
				res := baseRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				if res.ConfigurationErrorCode != "" || res.InfrastructureErrorCode != "" || res.BuildTimeoutCode != "" ||
					res.CompilerRejected || res.StagedArtifact == nil || !ev.TerminationVerified || !ev.Removed ||
					!ev.ScratchQuotaEnforced || ev.MemoryPeakBytes == 0 {
					t.Fatalf("baseline %s failed: config=%q infra=%q timeout=%q rejected=%t stderr=%q ev=%+v",
						tc.name, res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.BuildTimeoutCode,
						res.CompilerRejected, res.Output.Stderr, ev)
				}
				usage, err := provider.ObservedUsage(context.Background(), ws)
				if err != nil {
					t.Fatalf("usage check: %v", err)
				}
				t.Logf("MEM_PEAK case=%s lang=%s peakBytes=%d peakMiB=%.2f cpuMs=%d durMs=%d usageBytes=%d qgroup=%s",
					tc.name, tc.lang, ev.MemoryPeakBytes, float64(ev.MemoryPeakBytes)/(1024*1024),
					ev.CPUTimeMs, res.Evidence.DurationNanos/1e6, usage, ws.QgroupIdentity)
			})
		}
	})

	// Group B: per-language 32 MiB Btrfs EDQUOT exhaustion
	t.Run("edquot_32mib", func(t *testing.T) {
		// B1: C++ natural 36 MiB ELF .data output exceeds 32 MiB qgroup
		for _, tc := range []struct {
			lang   string
			source string
		}{
			{"cpp", "unsigned char big_data[36 * 1024 * 1024] = {1};\nint main() { return big_data[0] == 0; }\n"},
			{"c", "unsigned char big_data[36 * 1024 * 1024] = {1};\nint main(void) { return big_data[0] == 0; }\n"},
		} {
			tc := tc
			t.Run(tc.lang, func(t *testing.T) {
				profile := findProfile(t, profiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "edquot-"+tc.lang, quotaBytes)
				src := []byte(tc.source)
				stageWorkspaceSource(t, ws, profile.SourceFilename, src)
				input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
				ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
				defer cancel()
				res := baseRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				usage, _ := provider.ObservedUsage(context.Background(), ws)
				exit := -1
				if res.Evidence.ExitCode != nil {
					exit = *res.Evidence.ExitCode
				}
				stderrStr := string(res.Output.Stderr)
				t.Logf("EDQUOT_RESULT lang=%s mode=compiler_data_output exit=%d rejected=%t infra=%q timeout=%q staged=%t quotaMsg=%t spaceMsg=%t usageBytes=%d limit=%d peakMiB=%.2f cpuMs=%d stderr=%q",
					tc.lang, exit, res.CompilerRejected, res.InfrastructureErrorCode, res.BuildTimeoutCode,
					res.StagedArtifact != nil, hasQuotaMessage(stderrStr), hasNoSpaceMessage(stderrStr), usage, quotaBytes,
					float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs, strings.TrimSpace(stderrStr))
				if !ev.TerminationVerified || !ev.Removed || !ev.ScratchQuotaEnforced || usage > quotaBytes {
					t.Fatalf("cleanup/quota invariant failed for %s: usage=%d limit=%d ev=%+v", tc.lang, usage, quotaBytes, ev)
				}
				if res.StagedArtifact != nil || res.CompilerRejected ||
					res.InfrastructureErrorCode != "BUILD_SCRATCH_QUOTA_EXCEEDED" || !hasQuotaOrSpaceMessage(stderrStr) {
					t.Fatalf("expected BUILD_SCRATCH_QUOTA_EXCEEDED for %s, got rejected=%t infra=%q staged=%t stderr=%q",
						tc.lang, res.CompilerRejected, res.InfrastructureErrorCode, res.StagedArtifact != nil, stderrStr)
				}
			})
		}

		// B2: Python py_compile writing ~256 KiB .pyc into workspace with <= 48 KiB headroom
		t.Run("python", func(t *testing.T) {
			profile := findProfile(t, profiles, "python")
			ws := acquireQuotaWorkspace(t, provider, "edquot-python", quotaBytes)
			src := buildPythonBigPycSource()
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			preUsage := prefillQuotaHeadroom(t, provider, ws, quotaBytes, 12<<10)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
			defer cancel()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			postUsage, _ := provider.ObservedUsage(context.Background(), ws)
			exit := -1
			if res.Evidence.ExitCode != nil {
				exit = *res.Evidence.ExitCode
			}
			combined := string(res.Output.Stderr) + string(res.Output.Stdout)
			t.Logf("EDQUOT_RESULT lang=python mode=prefilled_pyc srcBytes=%d preUsage=%d headroom=%d postUsage=%d limit=%d exit=%d rejected=%t infra=%q timeout=%q staged=%t quotaMsg=%t spaceMsg=%t peakMiB=%.2f cpuMs=%d stderr=%q stdout=%q",
				len(src), preUsage, int64(quotaBytes)-int64(preUsage), postUsage, quotaBytes, exit, res.CompilerRejected, res.InfrastructureErrorCode,
				res.BuildTimeoutCode, res.StagedArtifact != nil, hasQuotaMessage(combined), hasNoSpaceMessage(combined),
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs, strings.TrimSpace(string(res.Output.Stderr)), strings.TrimSpace(string(res.Output.Stdout)))
			if !ev.TerminationVerified || !ev.Removed || !ev.ScratchQuotaEnforced || postUsage > quotaBytes {
				t.Fatalf("cleanup/quota invariant failed for python: postUsage=%d limit=%d ev=%+v", postUsage, quotaBytes, ev)
			}
			if res.StagedArtifact != nil || res.CompilerRejected ||
				res.InfrastructureErrorCode != "BUILD_SCRATCH_QUOTA_EXCEEDED" || !hasQuotaOrSpaceMessage(combined) {
				t.Fatalf("PYTHON_EDQUOT_OBSERVATION_UNEXPECTED: py_compile exited=%d rejected=%t infra=%q staged=%t stdout=%q stderr=%q",
					exit, res.CompilerRejected, res.InfrastructureErrorCode, res.StagedArtifact != nil, res.Output.Stdout, res.Output.Stderr)
			}
		})

		// B3: TypeScript tsc writing ~140 KiB out/main.js into workspace with <= 48 KiB headroom
		t.Run("typescript", func(t *testing.T) {
			profile := findProfile(t, profiles, "typescript")
			ws := acquireQuotaWorkspace(t, provider, "edquot-ts", quotaBytes)
			src := buildTypeScriptBigEmitSource()
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			preUsage := prefillQuotaHeadroom(t, provider, ws, quotaBytes, 12<<10)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			postUsage, _ := provider.ObservedUsage(context.Background(), ws)
			exit := -1
			if res.Evidence.ExitCode != nil {
				exit = *res.Evidence.ExitCode
			}
			combined := string(res.Output.Stderr) + string(res.Output.Stdout)
			t.Logf("EDQUOT_RESULT lang=typescript mode=prefilled_emit srcBytes=%d preUsage=%d headroom=%d postUsage=%d limit=%d exit=%d rejected=%t infra=%q timeout=%q staged=%t quotaMsg=%t spaceMsg=%t peakMiB=%.2f cpuMs=%d stderr=%q stdout=%q",
				len(src), preUsage, int64(quotaBytes)-int64(preUsage), postUsage, quotaBytes, exit, res.CompilerRejected, res.InfrastructureErrorCode,
				res.BuildTimeoutCode, res.StagedArtifact != nil, hasQuotaMessage(combined), hasNoSpaceMessage(combined),
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs,
				strings.TrimSpace(string(res.Output.Stderr)), strings.TrimSpace(string(res.Output.Stdout)))
			if !ev.TerminationVerified || !ev.Removed || !ev.ScratchQuotaEnforced || postUsage > quotaBytes {
				t.Fatalf("cleanup/quota invariant failed for ts: postUsage=%d limit=%d ev=%+v", postUsage, quotaBytes, ev)
			}
			if res.StagedArtifact != nil || exit != 2 || res.CompilerRejected ||
				res.InfrastructureErrorCode != "BUILD_SCRATCH_QUOTA_EXCEEDED" || !hasTSQuotaErrno122(combined) {
				t.Fatalf("TS_EDQUOT_OBSERVATION_UNEXPECTED: exit=%d rejected=%t infra=%q staged=%t stdout=%q stderr=%q",
					exit, res.CompilerRejected, res.InfrastructureErrorCode, res.StagedArtifact != nil, res.Output.Stdout, res.Output.Stderr)
			}
		})

		// B4: JavaScript node --check is read-only (emits no output file); test staging-time EDQUOT + near-full read-only pass
		t.Run("javascript_staging_and_readonly", func(t *testing.T) {
			ws := acquireQuotaWorkspace(t, provider, "edquot-js", quotaBytes)
			// Stage oversized main.js (> 32 MiB incompressible) directly into workspace to confirm kernel EDQUOT
			jsPath := filepath.Join(ws.WorkerPath, "main.js")
			f, err := os.OpenFile(jsPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
			if err != nil {
				t.Fatal(err)
			}
			header := []byte("export const blob = \"")
			if _, err := f.Write(header); err != nil {
				_ = f.Close()
				t.Fatal(err)
			}
			chunk := make([]byte, 256<<10)
			seed := uint32(0x13579bdf)
			var written uint64 = uint64(len(header))
			var writeErr, syncErr error
			for written < 36<<20 {
				seed = fillIncompressibleBytes(chunk, seed)
				for i := range chunk {
					chunk[i] = 'a' + (chunk[i] % 26)
				}
				n, err := f.Write(chunk)
				written += uint64(n)
				if err != nil {
					writeErr = err
					break
				}
			}
			syncErr = f.Sync()
			closeErr := f.Close()
			if !errors.Is(writeErr, syscall.EDQUOT) && !errors.Is(syncErr, syscall.EDQUOT) && !errors.Is(closeErr, syscall.EDQUOT) {
				t.Fatalf("expected staging EDQUOT for oversized JS source; written=%d write=%v sync=%v close=%v", written, writeErr, syncErr, closeErr)
			}
			overUsage, err := provider.ObservedUsage(context.Background(), ws)
			if err != nil || overUsage > quotaBytes {
				t.Fatalf("JS staging EDQUOT accounting failed: usage=%d limit=%d err=%v", overUsage, quotaBytes, err)
			}
			t.Logf("EDQUOT_RESULT lang=javascript mode=staging_write written=%d usageBytes=%d limit=%d writeErr=%v syncErr=%v closeErr=%v",
				written, overUsage, quotaBytes, writeErr, syncErr, closeErr)

			// Verify node --check still succeeds on a valid JS file in a near-full workspace (read-only checker)
			ws2 := acquireQuotaWorkspace(t, provider, "edquot-js-ro", quotaBytes)
			profile := findProfile(t, profiles, "javascript")
			src := []byte("console.log('readonly-ok');\n")
			stageWorkspaceSource(t, ws2, profile.SourceFilename, src)
			preUsage := prefillQuotaHeadroom(t, provider, ws2, quotaBytes, 48<<10)
			input := makeValidatedBuildInput(t, provider, ws2, profile, src, 45000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			postUsage, _ := provider.ObservedUsage(context.Background(), ws2)
			if res.StagedArtifact == nil || res.InfrastructureErrorCode != "" || res.CompilerRejected ||
				!res.ContainerEvidence.Removed || !res.ContainerEvidence.TerminationVerified {
				t.Fatalf("JS near-full readonly check failed: infra=%q rejected=%t stderr=%q ev=%+v",
					res.InfrastructureErrorCode, res.CompilerRejected, res.Output.Stderr, res.ContainerEvidence)
			}
			t.Logf("JS_READONLY_NEARFULL preUsage=%d postUsage=%d limit=%d peakMiB=%.2f cpuMs=%d",
				preUsage, postUsage, quotaBytes, float64(res.ContainerEvidence.MemoryPeakBytes)/(1024*1024), res.ContainerEvidence.CPUTimeMs)
		})
		// B5: spoofed stderr inside a real quota-backed workspace must remain CompilerRejected
		t.Run("spoofed_stderr_live", func(t *testing.T) {
			profile := findProfile(t, profiles, "cpp")
			ws := acquireQuotaWorkspace(t, provider, "edquot-spoof", quotaBytes)
			src := []byte("#error -122: Disk quota exceeded\nint main() { return 0; }\n")
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			if !res.CompilerRejected || res.InfrastructureErrorCode != "" || res.StagedArtifact != nil ||
				!res.ContainerEvidence.TerminationVerified || !res.ContainerEvidence.Removed {
				t.Fatalf("spoofed stderr misclassified: rejected=%t infra=%q staged=%t stderr=%q ev=%+v",
					res.CompilerRejected, res.InfrastructureErrorCode, res.StagedArtifact != nil, string(res.Output.Stderr), res.ContainerEvidence)
			}
		})
		// B6: /tmp tmpfs ENOSPC (-28) must never be misclassified as BUILD_SCRATCH_QUOTA_EXCEEDED
		t.Run("tmpfs_enospc_negative", func(t *testing.T) {
			profile := findProfile(t, profiles, "cpp")
			ws := acquireQuotaWorkspace(t, provider, "tmpfs-enospc", quotaBytes)
			src := []byte("unsigned char big_tmpfs[70 * 1024 * 1024] = {1};\nint main() { return big_tmpfs[0] == 0; }\n")
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 75*time.Second)
			defer cancel()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			usage, _ := provider.ObservedUsage(context.Background(), ws)
			exit := -1
			if res.Evidence.ExitCode != nil {
				exit = *res.Evidence.ExitCode
			}
			stderrStr := string(res.Output.Stderr)
			t.Logf("TMPFS_ENOSPC_RESULT exit=%d rejected=%t infra=%q timeout=%q staged=%t quotaMsg=%t spaceMsg=%t usageBytes=%d limit=%d peakMiB=%.2f cpuMs=%d stderr=%q",
				exit, res.CompilerRejected, res.InfrastructureErrorCode, res.BuildTimeoutCode,
				res.StagedArtifact != nil, hasQuotaMessage(stderrStr), hasNoSpaceMessage(stderrStr), usage, quotaBytes,
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs, strings.TrimSpace(stderrStr))
			if !ev.TerminationVerified || !ev.Removed || !ev.ScratchQuotaEnforced || usage > quotaBytes {
				t.Fatalf("cleanup/quota invariant failed for tmpfs_enospc_negative: usage=%d limit=%d ev=%+v", usage, quotaBytes, ev)
			}
			if res.StagedArtifact != nil || exit == 0 || res.InfrastructureErrorCode == "BUILD_SCRATCH_QUOTA_EXCEEDED" ||
				!res.CompilerRejected || res.InfrastructureErrorCode != "" || !hasNoSpaceMessage(stderrStr) {
				t.Fatalf("tmpfs ENOSPC misclassified: exit=%d rejected=%t infra=%q timeout=%q staged=%t stderr=%q",
					exit, res.CompilerRejected, res.InfrastructureErrorCode, res.BuildTimeoutCode, res.StagedArtifact != nil, stderrStr)
			}
		})
	})

	// Group C: reduced CPU quota + wall timeout + cumulative CPU + cancel beyond C++ B1
	t.Run("timeout_cancel_limits", func(t *testing.T) {
		throttledPolicy := basePolicy
		throttledPolicy.CPUQuotaMilli = 100 // cpu.max = 10000 100000 (0.1 CPU)
		throttledPolicy.WallTimeLimitMs = 300
		throttledProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, throttledPolicy)
		throttledRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
			WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: throttledProfiles, HostMaxResources: basePolicy,
		})
		if err != nil {
			t.Fatal(err)
		}

		for _, tc := range []struct {
			lang   string
			source []byte
		}{
			{"c", []byte("int main(void) { return 0; }\n")},
			{"python", []byte("print(1)\n")},
			{"javascript", []byte("console.log(1);\n")},
		} {
			tc := tc
			t.Run(tc.lang+"_wall_timeout_throttled", func(t *testing.T) {
				profile := findProfile(t, throttledProfiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "wt-"+tc.lang, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInput(t, provider, ws, profile, tc.source, 300, 1024)
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				res := throttledRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				if !ev.Removed || !ev.TerminationVerified {
					t.Fatalf("%s cleanup failed: %+v", tc.lang, ev)
				}
				t.Logf("WALL_THROTTLED lang=%s timeoutCode=%q reason=%q infra=%q cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
					tc.lang, res.BuildTimeoutCode, res.Evidence.Reason, res.InfrastructureErrorCode,
					ev.CPUTimeMs, res.Evidence.DurationNanos/1e6, float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
				if res.BuildTimeoutCode != "BUILD_WALL_TIMEOUT" || res.StagedArtifact != nil {
					t.Fatalf("expected BUILD_WALL_TIMEOUT for throttled %s, got timeout=%q infra=%q staged=%t",
						tc.lang, res.BuildTimeoutCode, res.InfrastructureErrorCode, res.StagedArtifact != nil)
				}
			})
		}

		t.Run("typescript_wall_timeout", func(t *testing.T) {
			profile := findProfile(t, profiles, "typescript")
			ws := acquireQuotaWorkspace(t, provider, "wt-ts", quotaBytes)
			src := []byte("export const answer: number = 42;\n")
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 2000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			t.Logf("TS_WALL_TIMEOUT timeoutCode=%q reason=%q cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
				res.BuildTimeoutCode, res.Evidence.Reason, ev.CPUTimeMs, res.Evidence.DurationNanos/1e6,
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
			if res.BuildTimeoutCode != "BUILD_WALL_TIMEOUT" || !ev.Removed || !ev.TerminationVerified || res.StagedArtifact != nil {
				t.Fatalf("ts wall timeout failed: timeout=%q ev=%+v", res.BuildTimeoutCode, ev)
			}
		})

		t.Run("typescript_cpu_limit", func(t *testing.T) {
			cpuPolicy := basePolicy
			cpuPolicy.CPUTimeLimitMs = 2000
			cpuProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, cpuPolicy)
			cpuRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
				WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: cpuProfiles, HostMaxResources: basePolicy,
			})
			if err != nil {
				t.Fatal(err)
			}
			profile := findProfile(t, cpuProfiles, "typescript")
			ws := acquireQuotaWorkspace(t, provider, "cpu-ts", quotaBytes)
			src := []byte("export const answer: number = 42;\n")
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			res := cpuRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			t.Logf("TS_CPU_LIMIT timeoutCode=%q reason=%q cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
				res.BuildTimeoutCode, res.Evidence.Reason, ev.CPUTimeMs, res.Evidence.DurationNanos/1e6,
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
			if res.BuildTimeoutCode != "BUILD_CPU_TIME_LIMIT_EXCEEDED" || !ev.Removed || !ev.TerminationVerified || res.StagedArtifact != nil {
				t.Fatalf("ts cpu limit failed: timeout=%q ev=%+v", res.BuildTimeoutCode, ev)
			}
		})

		t.Run("typescript_cancel", func(t *testing.T) {
			profile := findProfile(t, profiles, "typescript")
			ws := acquireQuotaWorkspace(t, provider, "cancel-ts", quotaBytes)
			src := []byte("export const answer: number = 42;\n")
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 45000, 1024)
			ctx, cancel := context.WithCancel(context.Background())
			go func() {
				time.Sleep(1500 * time.Millisecond)
				cancel()
			}()
			res := baseRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			t.Logf("TS_CANCEL reason=%q timeoutCode=%q infra=%q cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
				res.Evidence.Reason, res.BuildTimeoutCode, res.InfrastructureErrorCode, ev.CPUTimeMs,
				res.Evidence.DurationNanos/1e6, float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
			if res.Evidence.Reason != build.TerminationCancelled || !ev.Removed || !ev.TerminationVerified || res.StagedArtifact != nil {
				t.Fatalf("ts cancel failed: reason=%q infra=%q ev=%+v", res.Evidence.Reason, res.InfrastructureErrorCode, ev)
			}
		})
	})

	// Group D (D2-E.4): per-language cumulative CPU, cancel, TS CPU quota throttle, and OOM kill
	t.Run("per_language_cpu_cancel_oom", func(t *testing.T) {
		for _, tc := range []struct {
			lang     string
			cpuLimMs uint64
			source   []byte
		}{
			{"c", 100, []byte("int main(void) { return 0; }\n")},
			{"python", 200, buildPythonBigPycSource()},
			{"javascript", 100, []byte("console.log(1);\n")},
		} {
			tc := tc
			t.Run(tc.lang+"_cpu_limit", func(t *testing.T) {
				cpuPolicy := basePolicy
				cpuPolicy.CPUTimeLimitMs = tc.cpuLimMs
				cpuProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, cpuPolicy)
				cpuRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
					WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: cpuProfiles, HostMaxResources: basePolicy,
				})
				if err != nil {
					t.Fatal(err)
				}
				profile := findProfile(t, cpuProfiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "cpu-"+tc.lang, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInput(t, provider, ws, profile, tc.source, 45000, 1024)
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				res := cpuRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				t.Logf("CPU_LIMIT lang=%s limitMs=%d timeoutCode=%q reason=%q infra=%q cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
					tc.lang, tc.cpuLimMs, res.BuildTimeoutCode, res.Evidence.Reason, res.InfrastructureErrorCode,
					ev.CPUTimeMs, res.Evidence.DurationNanos/1e6, float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
				if res.BuildTimeoutCode != "BUILD_CPU_TIME_LIMIT_EXCEEDED" || !ev.Removed || !ev.TerminationVerified || res.StagedArtifact != nil {
					t.Fatalf("%s cpu limit failed: timeout=%q reason=%q infra=%q cpuMs=%d ev=%+v",
						tc.lang, res.BuildTimeoutCode, res.Evidence.Reason, res.InfrastructureErrorCode, ev.CPUTimeMs, ev)
				}
			})
		}

		cancelPolicy := basePolicy
		cancelPolicy.CPUQuotaMilli = 100 // cpu.max = 10000 100000 (0.1 CPU)
		cancelProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, cancelPolicy)
		cancelRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
			WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: cancelProfiles, HostMaxResources: basePolicy,
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			lang   string
			source []byte
		}{
			{"c", []byte("int main(void) { return 0; }\n")},
			{"python", buildPythonBigPycSource()},
			{"javascript", []byte("console.log(1);\n")},
		} {
			tc := tc
			t.Run(tc.lang+"_cancel", func(t *testing.T) {
				profile := findProfile(t, cancelProfiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "cancel-"+tc.lang, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInput(t, provider, ws, profile, tc.source, 45000, 1024)
				ctx, cancel := context.WithCancel(context.Background())
				go func() {
					time.Sleep(800 * time.Millisecond)
					cancel()
				}()
				res := cancelRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				t.Logf("CANCEL lang=%s reason=%q timeoutCode=%q infra=%q started=%t cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
					tc.lang, res.Evidence.Reason, res.BuildTimeoutCode, res.InfrastructureErrorCode, ev.Started,
					ev.CPUTimeMs, res.Evidence.DurationNanos/1e6, float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
				if res.Evidence.Reason != build.TerminationCancelled || !ev.Started || !ev.Removed || !ev.TerminationVerified || res.StagedArtifact != nil {
					t.Fatalf("%s cancel failed: reason=%q infra=%q started=%t ev=%+v",
						tc.lang, res.Evidence.Reason, res.InfrastructureErrorCode, ev.Started, ev)
				}
			})
		}

		t.Run("typescript_cpu_quota_throttled", func(t *testing.T) {
			tsThrottlePolicy := basePolicy
			tsThrottlePolicy.CPUQuotaMilli = 100
			tsThrottlePolicy.WallTimeLimitMs = 3000
			tsThrottleProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, tsThrottlePolicy)
			tsThrottleRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
				WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: tsThrottleProfiles, HostMaxResources: basePolicy,
			})
			if err != nil {
				t.Fatal(err)
			}
			profile := findProfile(t, tsThrottleProfiles, "typescript")
			ws := acquireQuotaWorkspace(t, provider, "quota-ts", quotaBytes)
			src := []byte("export const answer: number = 42;\n")
			stageWorkspaceSource(t, ws, profile.SourceFilename, src)
			input := makeValidatedBuildInput(t, provider, ws, profile, src, 3000, 1024)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			res := tsThrottleRunner.RunBuild(ctx, input)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			durMs := res.Evidence.DurationNanos / 1e6
			t.Logf("TS_CPU_QUOTA timeoutCode=%q reason=%q infra=%q cpuMs=%d durMs=%d peakMiB=%.2f removed=%t",
				res.BuildTimeoutCode, res.Evidence.Reason, res.InfrastructureErrorCode, ev.CPUTimeMs, durMs,
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed)
			if res.BuildTimeoutCode != "BUILD_WALL_TIMEOUT" || !ev.Removed || !ev.TerminationVerified || res.StagedArtifact != nil ||
				durMs == 0 || ev.CPUTimeMs > uint64(durMs)/2+200 {
				t.Fatalf("ts cpu quota throttle failed: timeout=%q cpuMs=%d durMs=%d ev=%+v",
					res.BuildTimeoutCode, ev.CPUTimeMs, durMs, ev)
			}
		})

		for _, tc := range []struct {
			lang   string
			memMiB uint64
			source []byte
		}{
			{"c", 16, []byte("int main(void) { return 0; }\n")},
			{"python", 16, buildPythonBigPycSource()},
			{"javascript", 24, []byte("console.log(1);\n")},
			{"typescript", 256, buildTypeScriptRealisticSource()},
		} {
			tc := tc
			t.Run(tc.lang+"_oom_kill", func(t *testing.T) {
				oomPolicy := basePolicy
				oomPolicy.MemoryLimitMiB = tc.memMiB
				oomPolicy.MemorySwapLimitMiB = tc.memMiB
				oomProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, oomPolicy)
				oomRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
					WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: oomProfiles, HostMaxResources: basePolicy,
				})
				if err != nil {
					t.Fatal(err)
				}
				profile := findProfile(t, oomProfiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "oom-"+tc.lang, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInput(t, provider, ws, profile, tc.source, 45000, tc.memMiB)
				ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
				defer cancel()
				res := oomRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				exit := -1
				if res.Evidence.ExitCode != nil {
					exit = *res.Evidence.ExitCode
				}
				t.Logf("OOM_KILL lang=%s memMiB=%d exit=%d rejected=%t infra=%q timeout=%q reason=%q peakMiB=%.2f cpuMs=%d removed=%t stderr=%q",
					tc.lang, tc.memMiB, exit, res.CompilerRejected, res.InfrastructureErrorCode, res.BuildTimeoutCode, res.Evidence.Reason,
					float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs, ev.Removed, strings.TrimSpace(string(res.Output.Stderr)))
				if res.InfrastructureErrorCode != "BUILD_OOM_KILLED" || res.CompilerRejected || res.StagedArtifact != nil ||
					!ev.Removed || !ev.TerminationVerified {
					t.Fatalf("%s oom kill misclassified: exit=%d rejected=%t infra=%q timeout=%q peakMiB=%.2f ev=%+v",
						tc.lang, exit, res.CompilerRejected, res.InfrastructureErrorCode, res.BuildTimeoutCode,
						float64(ev.MemoryPeakBytes)/(1024*1024), ev)
				}
			})
		}
	})

	// Group E (D2-E.4 completion): per-language output cap (4 KiB) and PIDs limit
	t.Run("per_language_output_and_pids", func(t *testing.T) {
		const outputLimit uint64 = 4096

		cOutputSrc := []byte(
			"#define P0 _Pragma(\"message \\\"" + strings.Repeat("A", 64) + "\\\"\")\n" +
				"#define P1 P0 P0\n#define P2 P1 P1\n#define P3 P2 P2\n#define P4 P3 P3\n" +
				"#define P5 P4 P4\n#define P6 P5 P5\n#define P7 P6 P6\n" +
				"int main(void) { P7 return 0; }\n",
		)
		var pyBuf strings.Builder
		for i := 0; i < 120; i++ {
			pyBuf.WriteString(fmt.Sprintf("v_%03d = (1 is 1); u_%03d = \"\\z\"\n", i, i))
		}
		pyOutputSrc := []byte(pyBuf.String())
		jsOutputSrc := []byte("const x = \"" + strings.Repeat("A", 16384) + "\n")
		var tsBuf strings.Builder
		for i := 0; i < 200; i++ {
			tsBuf.WriteString(fmt.Sprintf("export const v%03d: number = \"not_a_number_0123456789abcdef\";\n", i))
		}
		tsOutputSrc := []byte(tsBuf.String())

		outPolicy := basePolicy
		outPolicy.OutputLimitBytes = outputLimit
		outProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, outPolicy)
		outRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
			WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: outProfiles, HostMaxResources: basePolicy,
		})
		if err != nil {
			t.Fatal(err)
		}

		for _, tc := range []struct {
			lang   string
			source []byte
		}{
			{"c", cOutputSrc},
			{"python", pyOutputSrc},
			{"javascript", jsOutputSrc},
			{"typescript", tsOutputSrc},
		} {
			tc := tc
			t.Run(tc.lang+"_output_limit", func(t *testing.T) {
				profile := findProfile(t, outProfiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "outcap-"+tc.lang, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInputWithOutput(t, provider, ws, profile, tc.source, 45000, 1024, outputLimit)
				ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
				defer cancel()
				res := outRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				exit := -1
				if res.Evidence.ExitCode != nil {
					exit = *res.Evidence.ExitCode
				}
				preview := strings.TrimSpace(string(res.Output.Stderr) + " " + string(res.Output.Stdout))
				if len(preview) > 160 {
					preview = preview[:160]
				}
				totalOut := len(res.Output.Stdout) + len(res.Output.Stderr)
				t.Logf("OUTPUT_LIMIT lang=%s srcBytes=%d limit=%d stdout=%d(%t) stderr=%d(%t) total=%d infra=%q rejected=%t exit=%d durMs=%d cpuMs=%d peakMiB=%.2f removed=%t preview=%q",
					tc.lang, len(tc.source), outputLimit, len(res.Output.Stdout), res.Evidence.StdoutTruncated,
					len(res.Output.Stderr), res.Evidence.StderrTruncated, totalOut, res.InfrastructureErrorCode,
					res.CompilerRejected, exit, res.Evidence.DurationNanos/1e6, ev.CPUTimeMs,
					float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed, preview)
				if res.InfrastructureErrorCode != "BUILD_OUTPUT_LIMIT_EXCEEDED" || res.CompilerRejected || res.StagedArtifact != nil ||
					totalOut != int(outputLimit) || (!res.Evidence.StdoutTruncated && !res.Evidence.StderrTruncated) ||
					!ev.Removed || !ev.TerminationVerified {
					t.Fatalf("%s output limit failed: infra=%q rejected=%t total=%d limit=%d stdoutTrunc=%t stderrTrunc=%t exit=%d preview=%q",
						tc.lang, res.InfrastructureErrorCode, res.CompilerRejected, totalOut, outputLimit,
						res.Evidence.StdoutTruncated, res.Evidence.StderrTruncated, exit, preview)
				}
			})
		}

		for _, tc := range []struct {
			lang      string
			pidsLimit uint64
			source    []byte
			mustBlock bool
		}{
			{"c", 1, []byte("int main(void) { return 0; }\n"), true},
			{"python", 1, []byte("x = 1 + 2\n"), false}, // py_compile runs single-process without forking unless runtime/QEMU spawns threads
			{"javascript", 2, []byte("console.log(1);\n"), true},
			{"typescript", 2, []byte("export const answer: number = 42;\n"), true},
		} {
			tc := tc
			t.Run(tc.lang+"_pids_limit", func(t *testing.T) {
				pidsPolicy := basePolicy
				pidsPolicy.PIDsLimit = tc.pidsLimit
				pidsProfiles := makeProfiles(gcc, gccDigest, python, pythonDigest, node, nodeDigest, pidsPolicy)
				pidsRunner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
					WorkspaceRoot: root, RequireScratchQuota: true, ToolchainProfiles: pidsProfiles, HostMaxResources: basePolicy,
				})
				if err != nil {
					t.Fatal(err)
				}
				profile := findProfile(t, pidsProfiles, tc.lang)
				ws := acquireQuotaWorkspace(t, provider, "pids-"+tc.lang, quotaBytes)
				stageWorkspaceSource(t, ws, profile.SourceFilename, tc.source)
				input := makeValidatedBuildInput(t, provider, ws, profile, tc.source, 45000, 1024)
				ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
				defer cancel()
				res := pidsRunner.RunBuild(ctx, input)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
				}
				ev := res.ContainerEvidence
				exit := -1
				if res.Evidence.ExitCode != nil {
					exit = *res.Evidence.ExitCode
				}
				combined := strings.TrimSpace(string(res.Output.Stderr) + "\n" + string(res.Output.Stdout))
				lower := strings.ToLower(combined)
				hasSignal := strings.Contains(lower, "resource temporarily unavailable") ||
					strings.Contains(lower, "cannot fork") ||
					strings.Contains(lower, "qemu_thread_create") ||
					strings.Contains(lower, "thread") ||
					strings.Contains(lower, "fork") ||
					strings.Contains(lower, "eagain") ||
					strings.Contains(lower, "clone")
				t.Logf("PIDS_LIMIT lang=%s pidsLimit=%d mustBlock=%t hasSignal=%t exit=%d rejected=%t infra=%q timeout=%q durMs=%d cpuMs=%d peakMiB=%.2f removed=%t output=%q",
					tc.lang, tc.pidsLimit, tc.mustBlock, hasSignal, exit, res.CompilerRejected,
					res.InfrastructureErrorCode, res.BuildTimeoutCode, res.Evidence.DurationNanos/1e6,
					ev.CPUTimeMs, float64(ev.MemoryPeakBytes)/(1024*1024), ev.Removed, combined)
				if !ev.Removed || !ev.TerminationVerified {
					t.Fatalf("%s pids limit cleanup failed: ev=%+v", tc.lang, ev)
				}
				if tc.mustBlock && (res.StagedArtifact != nil || (exit == 0 && res.InfrastructureErrorCode == "" && !res.CompilerRejected) || !hasSignal) {
					t.Fatalf("%s pids limit did not block as expected: exit=%d infra=%q rejected=%t hasSignal=%t output=%q",
						tc.lang, exit, res.InfrastructureErrorCode, res.CompilerRejected, hasSignal, combined)
				}
			})
		}
	})
}
