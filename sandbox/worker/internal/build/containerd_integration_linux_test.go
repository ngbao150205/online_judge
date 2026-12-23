//go:build linux

package build

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestContainerdIntegrationB1(t *testing.T) {
	if os.Getenv("JUDGE_CONTAINERD_INTEGRATION") != "true" {
		t.Skip("set JUDGE_CONTAINERD_INTEGRATION=true on Linux with containerd + gcc:14-bookworm")
	}

	const (
		sockPath = "/run/containerd/containerd.sock"
		ns       = "kltn-build"
		imageRef = "docker.io/library/gcc:14-bookworm"
	)

	client, err := NewNativeContainerdClient(context.Background(), sockPath, ns)
	if err != nil {
		t.Fatalf("NewNativeContainerdClient: %v", err)
	}
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
		SocketPath:     sockPath,
		Namespace:      ns,
		Client:         client,
		ImageRef:       imageRef,
		MemoryLimitMiB: 256,
		PidsLimit:      64,
	})
	if err != nil {
		t.Fatalf("NewContainerdSandboxRuntime: %v", err)
	}

	runSuffix := fmt.Sprintf("%d", time.Now().UnixNano())
	makeSpec := func(t *testing.T, name, ws string, memMiB uint64, pids int64, exe string, args []string, artifacts []string) (RuntimePrepareSpec, Input) {
		t.Helper()
		id := fmt.Sprintf("b1-%s-%s", name, runSuffix)
		attempt := AttemptIdentity{
			ExecutionID:    id,
			BuildJobID:     id,
			BuildAttemptID: id,
			Generation:     1,
		}
		prep := RuntimePrepareSpec{
			Attempt:         attempt,
			TargetProfile:   "linux-arm64-cpp-gcc14",
			ReadOnlyRootFS:  true,
			DisableNetwork:  true,
			MemoryLimitMiB:  memMiB,
			PidsLimit:       pids,
			CPUQuotaMicros:  100000,
			CPUPeriodMicros: 100000,
		}
		in := Input{
			ExecutionID:    attempt.ExecutionID,
			BuildJobID:     attempt.BuildJobID,
			BuildAttemptID: attempt.BuildAttemptID,
			Generation:     attempt.Generation,
			Profile:        prep.TargetProfile,
			WorkspacePath:  ws,
			ProcessUID:     1000,
			ProcessGID:     1000,
		}
		in.Plan.Executable = exe
		in.Plan.Arguments = args
		in.Plan.WorkingDirectory = "/workspace"
		in.Plan.ImageReference = imageRef
		in.Plan.Artifact.Kind = "executable"
		in.Plan.Artifact.Paths = artifacts
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_ = rt.EnsureContainerAbsent(ctx, fmt.Sprintf("build-%s-g1", attempt.BuildAttemptID))
		})
		return prep, in
	}

	mkWS := func(t *testing.T) string {
		t.Helper()
		dir := t.TempDir()
		if err := os.Chmod(dir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.Chown(dir, 1000, 1000); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	t.Run("compile_ok_and_artifact_digest", func(t *testing.T) {
		ws := mkWS(t)
		src := []byte("#include <iostream>\nint main(){ std::cout << \"ok\" << std::endl; }\n")
		srcPath := filepath.Join(ws, "main.cpp")
		if err := os.WriteFile(srcPath, src, 0o644); err != nil {
			t.Fatal(err)
		}
		_ = os.Chown(srcPath, 1000, 1000)

		prep, in := makeSpec(t, "ok", ws, 256, 64, "g++", []string{"-O2", "-std=c++20", "-o", "/workspace/a.out", "/workspace/main.cpp"}, []string{"a.out"})
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" || res.CompilerRejected {
			t.Fatalf("unexpected failure: infra=%q cfg=%q rejected=%v stderr=%q", res.InfrastructureErrorCode, res.ConfigurationErrorCode, res.CompilerRejected, string(res.Output.Stderr))
		}
		if !res.ContainerEvidence.Removed || res.StagedArtifact == nil {
			t.Fatalf("expected removed container and staged artifact, got removed=%v artifact=%v", res.ContainerEvidence.Removed, res.StagedArtifact)
		}
		bin, err := os.ReadFile(filepath.Join(ws, "a.out"))
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(bin)
		want := "sha256:" + hex.EncodeToString(sum[:])
		if got := res.StagedArtifact.Metadata().SHA256; got != want {
			t.Fatalf("artifact digest mismatch: got %s want %s", got, want)
		}
		t.Logf("PASS compile_ok size=%d cpuMs=%d", len(bin), res.ContainerEvidence.CPUTimeMs)
	})

	t.Run("compile_syntax_error", func(t *testing.T) {
		ws := mkWS(t)
		srcPath := filepath.Join(ws, "main.cpp")
		if err := os.WriteFile(srcPath, []byte("int main( { return 0; }\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		_ = os.Chown(srcPath, 1000, 1000)
		prep, in := makeSpec(t, "err", ws, 256, 64, "g++", []string{"-std=c++20", "-o", "/workspace/a.out", "/workspace/main.cpp"}, []string{"a.out"})
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		if !res.CompilerRejected || !strings.Contains(string(res.Output.Stderr), "error:") {
			t.Fatalf("expected compiler rejection with diagnostic, got rejected=%v infra=%q stderr=%q", res.CompilerRejected, res.InfrastructureErrorCode, string(res.Output.Stderr))
		}
	})

	t.Run("timeout_kills_and_removes", func(t *testing.T) {
		ws := mkWS(t)
		prep, in := makeSpec(t, "timeout", ws, 128, 32, "sleep", []string{"30"}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 1*time.Second)
		defer cancel()
		start := time.Now()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		elapsed := time.Since(start)
		if res.BuildTimeoutCode != "BUILD_TIMEOUT" || !res.ContainerEvidence.Removed {
			t.Fatalf("expected BUILD_TIMEOUT and removed=true, got code=%q removed=%v infra=%q", res.BuildTimeoutCode, res.ContainerEvidence.Removed, res.InfrastructureErrorCode)
		}
		if elapsed > 10*time.Second {
			t.Fatalf("timeout took too long: %s", elapsed)
		}
		t.Logf("PASS timeout elapsed=%s", elapsed)
	})

	t.Run("isolation_user_caps_rofs_noexec_nonet", func(t *testing.T) {
		ws := mkWS(t)
		script := strings.Join([]string{
			"set -e",
			"echo UID=$(id -u) GID=$(id -g)",
			"grep '^CapEff:' /proc/self/status",
			"grep '^NoNewPrivs:' /proc/self/status",
			"if touch /ro-test 2>/dev/null; then echo ROFS_FAIL; exit 11; fi",
			"echo ROFS_OK",
			"cp /bin/true /tmp/t && if /tmp/t 2>/dev/null; then echo NOEXEC_FAIL; exit 12; fi",
			"echo NOEXEC_OK",
			"if timeout 2 bash -c 'exec 3<>/dev/tcp/192.168.64.1/5001' 2>/dev/null; then echo NET_FAIL; exit 13; fi",
			"echo NET_OK",
		}, "; ")
		prep, in := makeSpec(t, "iso", ws, 128, 32, "bash", []string{"-c", script}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		out := string(res.Output.Stdout)
		if res.InfrastructureErrorCode != "" || res.CompilerRejected {
			t.Fatalf("isolation script failed: infra=%q rejected=%v out=%q err=%q", res.InfrastructureErrorCode, res.CompilerRejected, out, string(res.Output.Stderr))
		}
		for _, want := range []string{"UID=1000 GID=1000", "0000000000000000", "NoNewPrivs:	1", "ROFS_OK", "NOEXEC_OK", "NET_OK"} {
			if !strings.Contains(out, want) {
				t.Fatalf("missing %q in stdout: %q", want, out)
			}
		}
		t.Logf("PASS isolation stdout=%q", out)
	})

	t.Run("output_cap_1mib_both_streams", func(t *testing.T) {
		ws := mkWS(t)
		script := "head -c 2097152 /dev/zero | tr '\\000' 'A'; head -c 2097152 /dev/zero | tr '\\000' 'B' >&2"
		prep, in := makeSpec(t, "outcap", ws, 128, 32, "bash", []string{"-c", script}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		if res.InfrastructureErrorCode != "" || res.CompilerRejected {
			t.Fatalf("outcap failed: infra=%q rejected=%v", res.InfrastructureErrorCode, res.CompilerRejected)
		}
		if len(res.Output.Stdout) != 1<<20 || len(res.Output.Stderr) != 1<<20 || !res.Evidence.StdoutTruncated || !res.Evidence.StderrTruncated {
			t.Fatalf("unexpected output cap result: stdout=%d(%v) stderr=%d(%v)", len(res.Output.Stdout), res.Evidence.StdoutTruncated, len(res.Output.Stderr), res.Evidence.StderrTruncated)
		}
		t.Logf("PASS outcap stdout=%d stderr=%d truncated=true/true", len(res.Output.Stdout), len(res.Output.Stderr))
	})

	t.Run("pids_limit_enforced", func(t *testing.T) {
		ws := mkWS(t)
		script := "for i in $(seq 1 40); do (sleep 1) & done; wait"
		prep, in := makeSpec(t, "pids", ws, 128, 12, "bash", []string{"-c", script}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		combined := string(res.Output.Stderr) + string(res.Output.Stdout)
		if !strings.Contains(combined, "Resource temporarily unavailable") && !strings.Contains(combined, "Cannot fork") {
			t.Fatalf("expected fork/pids limit error, got infra=%q rejected=%v out=%q err=%q", res.InfrastructureErrorCode, res.CompilerRejected, string(res.Output.Stdout), string(res.Output.Stderr))
		}
		t.Logf("PASS pids_limit stderr=%q", strings.TrimSpace(string(res.Output.Stderr)))
	})

	t.Run("oom_kill_classified_correctly", func(t *testing.T) {
		ws := mkWS(t)
		src := []byte("#include <cstring>\nint main(){ const size_t n = 128UL*1024*1024; char* p = new char[n]; std::memset(p, 1, n); return p[0] == 1 ? 0 : 2; }\n")
		srcPath := filepath.Join(ws, "oom.cpp")
		if err := os.WriteFile(srcPath, src, 0o644); err != nil {
			t.Fatal(err)
		}
		_ = os.Chown(srcPath, 1000, 1000)

		prepBuild, inBuild := makeSpec(t, "oom-build", ws, 512, 64, "g++", []string{"-O0", "-o", "/workspace/oom", "/workspace/oom.cpp"}, []string{"oom"})
		ctxBuild, cancelBuild := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancelBuild()
		if res := rt.RunBuildWithClient(ctxBuild, client, prepBuild, inBuild, imageRef, ws); res.InfrastructureErrorCode != "" || res.CompilerRejected {
			t.Fatalf("failed to compile oom helper: infra=%q rejected=%v stderr=%q", res.InfrastructureErrorCode, res.CompilerRejected, string(res.Output.Stderr))
		}

		prepRun, inRun := makeSpec(t, "oom-run", ws, 64, 32, "/workspace/oom", nil, nil)
		ctxRun, cancelRun := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancelRun()
		res := rt.RunBuildWithClient(ctxRun, client, prepRun, inRun, imageRef, ws)
		if res.InfrastructureErrorCode != "BUILD_OOM_KILLED" || res.CompilerRejected {
			t.Fatalf("expected BUILD_OOM_KILLED (not CompilerRejected), got infra=%q rejected=%v exit=%v", res.InfrastructureErrorCode, res.CompilerRejected, res.Evidence.ExitCode)
		}
		t.Logf("PASS oom_kill infra=%s cpuMs=%d", res.InfrastructureErrorCode, res.ContainerEvidence.CPUTimeMs)
	})

	t.Run("symlink_artifact_rejected", func(t *testing.T) {
		ws := mkWS(t)
		prep, in := makeSpec(t, "symlink", ws, 128, 32, "bash", []string{"-c", "ln -s /etc/hostname /workspace/a.out"}, []string{"a.out"})
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
			t.Fatalf("expected BUILD_ARTIFACT_INVALID/nil, got infra=%q staged=%v", res.InfrastructureErrorCode, res.StagedArtifact)
		}
	})

	t.Run("btrfs_qgroup_64mib_enforced", func(t *testing.T) {
		const btrfsRoot = "/mnt/btrfs-lab"
		const wsParent = "/mnt/btrfs-lab/workspaces"
		if _, err := os.Stat(wsParent); err != nil {
			t.Skipf("btrfs lab not present: %v", err)
		}
		subvol := filepath.Join(wsParent, "b1-qgroup-"+runSuffix)
		if out, err := exec.Command("/usr/bin/btrfs", "subvolume", "create", subvol).CombinedOutput(); err != nil {
			t.Fatalf("create subvolume: %v (%s)", err, out)
		}
		showOut, err := exec.Command("/usr/bin/btrfs", "subvolume", "show", subvol).CombinedOutput()
		if err != nil {
			_ = exec.Command("/usr/bin/btrfs", "subvolume", "delete", "--commit-after", subvol).Run()
			t.Fatalf("show subvolume: %v (%s)", err, showOut)
		}
		m := regexp.MustCompile(`Subvolume ID:\s+(\d+)`).FindStringSubmatch(string(showOut))
		if len(m) != 2 {
			_ = exec.Command("/usr/bin/btrfs", "subvolume", "delete", "--commit-after", subvol).Run()
			t.Fatalf("parse subvolume id failed: %s", showOut)
		}
		qgroup := "0/" + m[1]
		t.Cleanup(func() {
			_ = exec.Command("/usr/bin/btrfs", "subvolume", "delete", "--commit-after", subvol).Run()
			time.Sleep(1 * time.Second)
			_ = exec.Command("/usr/bin/btrfs", "qgroup", "destroy", qgroup, btrfsRoot).Run()
		})
		if out, err := exec.Command("/usr/bin/btrfs", "qgroup", "limit", "67108864", qgroup, subvol).CombinedOutput(); err != nil {
			t.Fatalf("qgroup limit: %v (%s)", err, out)
		}
		if err := os.Chown(subvol, 1000, 1000); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(subvol, 0o750); err != nil {
			t.Fatal(err)
		}
		prep, in := makeSpec(t, "qgroup", subvol, 128, 32, "dd", []string{"if=/dev/zero", "of=/workspace/big.bin", "bs=1M", "count=72", "conv=fsync"}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, subvol)
		if !res.CompilerRejected || !strings.Contains(string(res.Output.Stderr), "Disk quota exceeded") {
			t.Fatalf("expected quota exceeded inside container, got rejected=%v infra=%q stderr=%q", res.CompilerRejected, res.InfrastructureErrorCode, string(res.Output.Stderr))
		}
		t.Logf("PASS btrfs_qgroup qgroup=%s stderr=%q", qgroup, strings.TrimSpace(string(res.Output.Stderr)))
	})
}
