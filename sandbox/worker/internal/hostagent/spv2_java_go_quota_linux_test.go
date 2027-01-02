//go:build linux

package hostagent

import (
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

func TestSPV2JavaGoQuotaBackedBuilds(t *testing.T) {
	if os.Getenv("JUDGE_SPV2_JAVA_GO_QUOTA_INTEGRATION") != "true" {
		t.Skip("requires privileged Linux containerd (arm64) and Btrfs qgroup host")
	}
	root, meta := os.Getenv("KLTN_BTRFS_ROOT"), os.Getenv("KLTN_BTRFS_META")
	if root == "" || meta == "" {
		t.Fatal("KLTN_BTRFS_ROOT and KLTN_BTRFS_META must be set")
	}
	pinnedImage := func(envName string) (string, string) {
		t.Helper()
		ref := strings.TrimSpace(os.Getenv(envName))
		digest, err := build.PinnedImageDigest(ref)
		if err != nil {
			t.Fatalf("%s (%q): %v", envName, ref, err)
		}
		return ref, digest
	}

	javaRef, javaDigest := pinnedImage("JUDGE_SPV2_JAVA_IMAGE")
	goRef, goDigest := pinnedImage("JUDGE_SPV2_GO_IMAGE")

	hostMax := build.ResourcePolicy{
		WallTimeLimitMs:    60000,
		CPUTimeLimitMs:     60000,
		CPUQuotaMilli:      1000,
		MemoryLimitMiB:     1024,
		MemorySwapLimitMiB: 1024,
		PIDsLimit:          96,
		DiskLimitMiB:       build.GoBuildMaxDiskMiB, // 192 MiB ceiling
		OutputLimitBytes:   1 << 20,
		ArtifactLimitBytes: 16 << 20,
	}
	profiles := append(
		build.JavaToolchainProfiles(javaRef, javaDigest, hostMax),
		build.GoToolchainProfiles(goRef, goDigest, hostMax)...,
	)

	findArm64Profile := func(lang string) build.ToolchainProfile {
		t.Helper()
		for _, p := range profiles {
			if p.Key.Language == lang && p.Key.Platform == "linux/arm64" {
				return p
			}
		}
		t.Fatalf("missing linux/arm64 profile for %s", lang)
		return build.ToolchainProfile{}
	}

	javaProfile := findArm64Profile("java")
	goProfile := findArm64Profile("go")

	if javaProfile.Resources.DiskLimitMiB != build.JavaBuildMaxDiskMiB || javaProfile.Resources.PIDsLimit != build.JavaBuildMaxPIDs {
		t.Fatalf("unexpected Java profile limits: disk=%dMiB pids=%d", javaProfile.Resources.DiskLimitMiB, javaProfile.Resources.PIDsLimit)
	}
	if goProfile.Resources.DiskLimitMiB != build.GoBuildMaxDiskMiB || goProfile.Resources.PIDsLimit != build.GoBuildMaxPIDs {
		t.Fatalf("unexpected Go profile limits: disk=%dMiB pids=%d", goProfile.Resources.DiskLimitMiB, goProfile.Resources.PIDsLimit)
	}

	runner, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
		SocketPath:          "/run/containerd/containerd.sock",
		Namespace:           "kltn-build",
		TargetPlatform:      "linux/arm64",
		WorkspaceRoot:       root,
		RequireScratchQuota: true,
		ToolchainProfiles:   profiles,
		HostMaxResources:    hostMax,
	})
	if err != nil {
		t.Fatalf("NewBuildRunner: %v", err)
	}

	provider := &build.BtrfsScratchWorkspaceProvider{Config: build.BtrfsScratchConfig{
		WorkerRoot:      root,
		DaemonRoot:      root,
		MetadataRoot:    meta,
		BtrfsExecutable: "/usr/bin/btrfs",
		CommandTimeout:  30 * time.Second,
	}}

	acquireWS := func(t *testing.T, label string, quotaBytes uint64) build.ScratchWorkspace {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		ws, err := provider.Acquire(ctx, label+"-"+uuid.NewString()[:8], 1000, 1000, quotaBytes)
		if err != nil {
			t.Fatalf("Acquire(%s, %d): %v", label, quotaBytes, err)
		}
		t.Cleanup(func() {
			if err := provider.Release(context.Background(), ws); err != nil {
				t.Errorf("Release(%s): %v", ws.QgroupIdentity, err)
				return
			}
			if _, err := os.Lstat(ws.WorkerPath); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("workspace %s still exists after Release: %v", ws.WorkerPath, err)
			}
		})
		return ws
	}

	stageSource := func(t *testing.T, ws build.ScratchWorkspace, filename string, content []byte) {
		t.Helper()
		p := filepath.Join(ws.WorkerPath, filename)
		if err := os.WriteFile(p, content, 0600); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
		if err := os.Chown(p, 1000, 1000); err != nil {
			t.Fatalf("chown %s: %v", p, err)
		}
	}

	makeInput := func(t *testing.T, ws build.ScratchWorkspace, profile build.ToolchainProfile, src []byte) build.Input {
		t.Helper()
		attempt := build.AttemptIdentity{
			ExecutionID:    uuid.NewString(),
			BuildJobID:     uuid.NewString(),
			BuildAttemptID: uuid.NewString(),
			Generation:     1,
		}
		sum := sha256.Sum256(src)
		immutable, err := json.Marshal(build.ImmutableConfiguration{
			SchemaVersion:     1,
			ExecutionID:       attempt.ExecutionID,
			BuildJobID:        attempt.BuildJobID,
			BuildAttemptID:    attempt.BuildAttemptID,
			FencingGeneration: "1",
			Language:          profile.Key.Language,
			TargetProfile:     profile.Key.Profile,
			PolicyVersion:     "day3-quota-v1",
			DeadlineAt:        time.Now().Add(2 * time.Minute).UTC().Format(time.RFC3339Nano),
			Limits:            build.Limits{TimeLimitMs: 60000, MemoryLimitMiB: 1024, OutputLimitBytes: 1 << 20},
			Artifact: build.ArtifactConfiguration{
				Platform:      "linux/arm64",
				ABIProfile:    profile.ABIProfile,
				ToolchainHash: profile.ImageDigest,
				RuntimeHash:   profile.RuntimeDigest,
			},
		})
		if err != nil {
			t.Fatalf("marshal immutable config: %v", err)
		}
		in, err := build.ValidateBuildInput(build.BackendBuildInput{
			Source:          src,
			ExpectedSHA256:  sum[:],
			Language:        profile.Key.Language,
			ImmutableConfig: immutable,
			ClaimedAttempt:  attempt,
			ClaimedProfile:  profile.Key.Profile,
		})
		if err != nil {
			t.Fatalf("ValidateBuildInput: %v", err)
		}
		in.WorkspaceID, in.WorkspacePath = uuid.NewString(), ws.Path
		in.ProcessUID, in.ProcessGID = ws.AccessUID, ws.AccessGID
		return in
	}

	validJava := []byte("public class Main {\n    public static void main(String[] args) {\n        System.out.println(42);\n    }\n}\n")
	validGo := []byte("package main\n\nimport \"fmt\"\n\nfunc main() {\n\tfmt.Println(42)\n}\n")

	// 1. Valid quota-backed builds + fail-closed proof enforcement (128 MiB Java, 192 MiB Go)
	for _, tc := range []struct {
		name       string
		profile    build.ToolchainProfile
		quotaBytes uint64
		source     []byte
	}{
		{"java_128mib_quota_and_fail_closed", javaProfile, uint64(build.JavaBuildMaxWorkspaceBytes), validJava},
		{"go_192mib_quota_and_fail_closed", goProfile, uint64(build.GoBuildMaxWorkspaceBytes), validGo},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			ws := acquireWS(t, "d3-"+tc.profile.Key.Language, tc.quotaBytes)
			stageSource(t, ws, tc.profile.SourceFilename, tc.source)

			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()

			in := makeInput(t, ws, tc.profile, tc.source)
			unverified := runner.RunBuild(ctx, in)
			if unverified.ConfigurationErrorCode != "BUILD_SCRATCH_QUOTA_UNENFORCED" ||
				unverified.ContainerEvidence.Created || unverified.StagedArtifact != nil {
				t.Fatalf("fail-closed check failed: %+v", unverified)
			}

			in.WorkspaceQuotaEnforced = ws.QuotaEnforced
			in.WorkspaceQuotaLimitBytes = ws.EffectiveLimitBytes
			in.WorkspaceQgroupID = ws.QgroupIdentity
			usageBefore, err := provider.ObservedUsage(ctx, ws)
			if err != nil {
				t.Fatalf("ObservedUsage before: %v", err)
			}
			in.WorkspaceQuotaUsageBytes = usageBefore

			res := runner.RunBuild(ctx, in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			if res.ConfigurationErrorCode != "" || res.InfrastructureErrorCode != "" || res.BuildTimeoutCode != "" ||
				res.CompilerRejected || res.StagedArtifact == nil || !res.Evidence.ProcessGroupGone ||
				!ev.TerminationVerified || !ev.Removed || !ev.ScratchQuotaEnforced ||
				ev.ScratchLimitBytes != tc.quotaBytes || ev.ScratchQgroupID != ws.QgroupIdentity ||
				ev.MemoryPeakBytes == 0 {
				t.Fatalf("quota-backed build failed: config=%q infra=%q timeout=%q rejected=%t stderr=%q ev=%+v",
					res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.BuildTimeoutCode,
					res.CompilerRejected, string(res.Output.Stderr), ev)
			}
			usageAfter, err := provider.ObservedUsage(ctx, ws)
			if err != nil || usageAfter == 0 || usageAfter > tc.quotaBytes {
				t.Fatalf("post-build quota accounting invalid: usage=%d limit=%d err=%v", usageAfter, tc.quotaBytes, err)
			}
			t.Logf("QUOTA_BUILD_OK lang=%s qgroup=%s limitBytes=%d usageBefore=%d usageAfter=%d peakMiB=%.2f cpuMs=%d durMs=%d",
				tc.profile.Key.Language, ws.QgroupIdentity, tc.quotaBytes, usageBefore, usageAfter,
				float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs, res.Evidence.DurationNanos/1e6)
		})
	}

	// 2. Deliberate Btrfs qgroup EDQUOT exhaustion + eBPF classification (128 MiB Java, 192 MiB Go)
	for _, tc := range []struct {
		name          string
		profile       build.ToolchainProfile
		quotaBytes    uint64
		headroomBytes uint64
		source        []byte
	}{
		{"java_128mib_edquot_ebpf", javaProfile, uint64(build.JavaBuildMaxWorkspaceBytes), 12 << 10, buildIncompressibleJavaSource()},
		{"go_192mib_edquot_ebpf", goProfile, uint64(build.GoBuildMaxWorkspaceBytes), 256 << 10, validGo},
	} {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			ws := acquireWS(t, "d3-edquot-"+tc.profile.Key.Language, tc.quotaBytes)
			stageSource(t, ws, tc.profile.SourceFilename, tc.source)

			preUsage := prefillWorkspaceToHeadroom(t, provider, ws, tc.quotaBytes, tc.headroomBytes)

			ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			in := makeInput(t, ws, tc.profile, tc.source)
			in.WorkspaceQuotaEnforced = ws.QuotaEnforced
			in.WorkspaceQuotaLimitBytes = ws.EffectiveLimitBytes
			in.WorkspaceQgroupID = ws.QgroupIdentity
			in.WorkspaceQuotaUsageBytes = preUsage

			res := runner.RunBuild(ctx, in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			ev := res.ContainerEvidence
			postUsage, _ := provider.ObservedUsage(context.Background(), ws)
			exitCode := -1
			if res.Evidence.ExitCode != nil {
				exitCode = *res.Evidence.ExitCode
			}
			t.Logf("EDQUOT_RESULT lang=%s qgroup=%s limit=%d preUsage=%d postUsage=%d exit=%d rejected=%t infra=%q config=%q timeout=%q staged=%t peakMiB=%.2f cpuMs=%d stderr=%q",
				tc.profile.Key.Language, ws.QgroupIdentity, tc.quotaBytes, preUsage, postUsage, exitCode,
				res.CompilerRejected, res.InfrastructureErrorCode, res.ConfigurationErrorCode, res.BuildTimeoutCode,
				res.StagedArtifact != nil, float64(ev.MemoryPeakBytes)/(1024*1024), ev.CPUTimeMs, strings.TrimSpace(string(res.Output.Stderr)))

			if !ev.TerminationVerified || !ev.Removed || !ev.ScratchQuotaEnforced || postUsage > tc.quotaBytes {
				t.Fatalf("cleanup/quota invariant failed for %s: postUsage=%d limit=%d ev=%+v",
					tc.profile.Key.Language, postUsage, tc.quotaBytes, ev)
			}
			if res.StagedArtifact != nil || res.CompilerRejected || res.InfrastructureErrorCode != "BUILD_SCRATCH_QUOTA_EXCEEDED" {
				t.Fatalf("expected BUILD_SCRATCH_QUOTA_EXCEEDED for %s, got infra=%q config=%q timeout=%q rejected=%t staged=%t stderr=%q",
					tc.profile.Key.Language, res.InfrastructureErrorCode, res.ConfigurationErrorCode, res.BuildTimeoutCode,
					res.CompilerRejected, res.StagedArtifact != nil, string(res.Output.Stderr))
			}
		})
	}
}

// buildIncompressibleJavaSource stays under 40 KiB source while producing a ~30 KiB
// ZIP/JAR payload so writing into a workspace with <=12 KiB headroom triggers Btrfs EDQUOT.
func buildIncompressibleJavaSource() []byte {
	const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz+/"
	var b strings.Builder
	b.WriteString("public class Main {\n")
	var state uint64 = 0x9e3779b97f4a7c15
	for i := 0; i < 40; i++ {
		fmt.Fprintf(&b, "    static final String S%d = \"", i)
		for j := 0; j < 900; j++ {
			state = state*6364136223846793005 + 1442695040888963407
			b.WriteByte(alphabet[(state>>58)&63])
		}
		b.WriteString("\";\n")
	}
	b.WriteString("    public static void main(String[] args) {\n")
	b.WriteString("        System.out.println(S0.length() + S39.length());\n")
	b.WriteString("    }\n}\n")
	return []byte(b.String())
}

func prefillWorkspaceToHeadroom(
	t *testing.T,
	provider *build.BtrfsScratchWorkspaceProvider,
	ws build.ScratchWorkspace,
	quotaBytes, headroomBytes uint64,
) uint64 {
	t.Helper()
	path := filepath.Join(ws.WorkerPath, ".quota-prefill.bin")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		t.Fatalf("open prefill file: %v", err)
	}
	defer f.Close()

	// Non-repeating 1 MiB chunk so Btrfs allocates full exclusive data blocks.
	chunk := make([]byte, 1<<20)
	var state uint64 = 0x243f6a8885a308d3
	for i := range chunk {
		state = state*2862933555777941757 + 3037000493
		chunk[i] = byte(state >> 56)
	}

	var written int64
	for iter := 0; iter < 64; iter++ {
		used, err := provider.ObservedUsage(context.Background(), ws)
		if err != nil {
			t.Fatalf("ObservedUsage iter=%d: %v", iter, err)
		}
		if used >= quotaBytes || quotaBytes-used <= headroomBytes {
			break
		}
		remain := int64((quotaBytes - used) - headroomBytes)
		var toWrite int64
		switch {
		case remain > 4<<20:
			toWrite = remain - (2 << 20) // leave 2 MiB margin for Btrfs metadata extents
		case remain > 256<<10:
			toWrite = remain / 2
		case remain > 16<<10:
			toWrite = 16 << 10
		default:
			toWrite = 4 << 10
		}

		hitQuota := false
		for toWrite > 0 {
			n := int64(len(chunk))
			if toWrite < n {
				n = toWrite
			}
			w, werr := f.Write(chunk[:n])
			written += int64(w)
			toWrite -= int64(w)
			if werr != nil {
				if errors.Is(werr, syscall.EDQUOT) || errors.Is(werr, syscall.ENOSPC) {
					hitQuota = true
					break
				}
				t.Fatalf("prefill write: %v", werr)
			}
		}
		if serr := f.Sync(); serr != nil {
			if errors.Is(serr, syscall.EDQUOT) || errors.Is(serr, syscall.ENOSPC) {
				hitQuota = true
			} else {
				t.Fatalf("prefill sync: %v", serr)
			}
		}
		if hitQuota {
			break
		}
	}

	if err := os.Chown(path, 1000, 1000); err != nil {
		t.Fatalf("chown prefill: %v", err)
	}
	used, err := provider.ObservedUsage(context.Background(), ws)
	if err != nil {
		t.Fatalf("ObservedUsage final: %v", err)
	}
	if used >= quotaBytes && written > 64<<10 {
		// Ensure pre-build usage stays strictly below quotaBytes so BuildExecutor launches container.
		if err := f.Truncate(written - (64 << 10)); err != nil {
			t.Fatalf("truncate prefill: %v", err)
		}
		_ = f.Sync()
		used, err = provider.ObservedUsage(context.Background(), ws)
		if err != nil {
			t.Fatalf("ObservedUsage after truncate: %v", err)
		}
	}
	var headroom uint64
	if quotaBytes > used {
		headroom = quotaBytes - used
	}
	t.Logf("PREFILL_READY qgroup=%s written=%d used=%d limit=%d headroom=%d",
		ws.QgroupIdentity, written, used, quotaBytes, headroom)
	return used
}
