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
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestContainerdIntegrationB1(t *testing.T) {
	if os.Getenv("JUDGE_CONTAINERD_INTEGRATION") != "true" {
		t.Skip("set JUDGE_CONTAINERD_INTEGRATION=true on Linux with containerd + a digest-pinned GCC image")
	}

	const (
		sockPath = "/run/containerd/containerd.sock"
		ns       = "kltn-build"
	)
	imageRef := strings.TrimSpace(os.Getenv("JUDGE_CONTAINERD_IMAGE_REF"))
	if imageRef == "" {
		t.Skip("set JUDGE_CONTAINERD_IMAGE_REF to a locally available OCI image pinned by @sha256 digest")
	}
	imageDigest, err := PinnedImageDigest(imageRef)
	if err != nil {
		t.Fatalf("JUDGE_CONTAINERD_IMAGE_REF must be digest-pinned: %v", err)
	}

	client, err := NewNativeContainerdClient(context.Background(), sockPath, ns)
	if err != nil {
		t.Fatalf("NewNativeContainerdClient: %v", err)
	}
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
		SocketPath: sockPath,
		Namespace:  ns,
		Client:     client,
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
			TargetProfile:   "linux-amd64-cpp-gcc14",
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
		resources := ResourcePolicy{
			WallTimeLimitMs: 30000, MemoryLimitMiB: memMiB, MemorySwapLimitMiB: memMiB,
			CPUQuotaMilli: 1000, CPUTimeLimitMs: 30000, DiskLimitMiB: 1024,
			PIDsLimit: uint64(pids), OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 64 << 20,
		}
		in.Plan = BuildPlan{
			Key:            ToolchainKey{Language: "cpp", Profile: in.Profile, Platform: "linux/amd64", ToolchainVersion: "14"},
			ImageReference: imageRef, ImageDigest: imageDigest, RuntimeDigest: imageDigest,
			ToolchainIdentity: "GCC 14", ProfileRevision: "v1", SandboxPolicyRevision: "integration-v1",
			ABIProfile: "gcc-14-linux-amd64", Architecture: "amd64", Executable: exe,
			Arguments:        append([]string(nil), args...),
			Environment:      []string{"PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8"},
			WorkingDirectory: "/workspace", SourceFilename: "main.cpp",
			Artifact:                 ArtifactOutputSpec{Kind: "EXECUTABLE", Paths: append([]string(nil), artifacts...)},
			SourceRejectionExitCodes: []int{1}, Resources: resources,
		}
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

	// Run the historical failure and its signal-handling controls separately
	// from the acceptance suite. A diagnostic failure still fails go test.
	if mode := os.Getenv("JUDGE_B1_CPU_DIAGNOSTIC"); mode != "" {
		scripts := map[string]string{
			"original":     `rc=0; timeout -k 1s 7s bash -c 'while :; do :; done' || rc=$?; test "$rc" -eq 124`,
			"natural":      `rc=0; timeout -k 1s 7s bash -c 'exit 42' || rc=$?; test "$rc" -eq 42`,
			"signal-sleep": `rc=0; timeout -k 1s 7s sleep 30 || rc=$?; test "$rc" -eq 124`,
		}
		script, ok := scripts[mode]
		if !ok {
			t.Fatalf("unknown JUDGE_B1_CPU_DIAGNOSTIC=%q", mode)
		}
		ws := mkWS(t)
		prep, in := makeSpec(t, "cpu-diagnostic", ws, 128, 32, "bash",
			[]string{"-c", "set -eu; " + script + "; echo CPU_WORKLOAD_COMPLETED"}, nil)
		prep.CPUQuotaMicros = 25000
		in.Plan.Resources.CPUQuotaMilli = 250
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		requireB1CPUCompletion(t, res, "CPU_WORKLOAD_COMPLETED")
		return
	}

	t.Run("d1_s1_host_cpu_quota", func(t *testing.T) {
		ws := mkWS(t)
		t.Cleanup(func() {
			if err := os.RemoveAll(ws); err != nil {
				t.Errorf("remove CPU test workspace: %v", err)
			}
			if _, err := os.Lstat(ws); !os.IsNotExist(err) {
				t.Errorf("CPU test workspace still exists or cannot be verified: %v", err)
			}
		})
		if err := os.WriteFile(filepath.Join(ws, "cpu.c"), []byte(b1CPUWorkload), 0644); err != nil {
			t.Fatal(err)
		}

		prep, in := makeSpec(t, "cpu-compile", ws, 128, 32, "gcc",
			[]string{"-O2", "-o", "/workspace/cpu", "/workspace/cpu.c"}, nil)
		compileCtx, cancelCompile := context.WithTimeout(context.Background(), 15*time.Second)
		compiled := rt.RunBuildWithClient(compileCtx, client, prep, in, imageRef, ws)
		cancelCompile()
		requireB1CPUCompletion(t, compiled, "")

		native := client.(*nativeContainerdClient)
		run := func(name string, quota int64) b1CPUSample {
			t.Helper()
			prep, in := makeSpec(t, name, ws, 128, 32, "/workspace/cpu", nil, nil)
			prep.CPUQuotaMicros = quota
			in.Plan.Resources.CPUQuotaMilli = uint64(quota / 100)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			sampleDone := make(chan b1CPUSample, 1)
			id, err := containerIDForAttempt(prep.Attempt)
			if err != nil {
				t.Fatal(err)
			}
			go func() { sampleDone <- sampleB1CPU(ctx, native, id) }()
			res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
			cancel()
			sample := <-sampleDone
			requireB1CPUCompletion(t, res, "CPU_WORKLOAD_COMPLETED")
			t.Logf("%s cpu.max=%q usage_usec=%d nr_throttled=%d throttled_usec=%d",
				name, sample.max, sample.usage, sample.throttled, sample.throttledUS)
			if sample.max != fmt.Sprintf("%d 100000", quota) || sample.usage == 0 ||
				res.ContainerEvidence.CPUTimeMs < 700 || (res.ContainerEvidence.CPUTimeMs+1)*1000 < sample.usage {
				t.Fatalf("%s: incorrect cpu.max or missing/inconsistent CPU accounting", name)
			}
			events, err := os.ReadFile(filepath.Join(sample.dir, "cgroup.events"))
			if !os.IsNotExist(err) && (err != nil || !strings.Contains(string(events), "populated 0\n")) {
				t.Fatalf("%s: task cgroup still populated or cleanup unverified: %q, %v", name, events, err)
			}
			return sample
		}
		control := run("cpu-control", 100000)
		limited := run("cpu-limited", 25000)
		// Compare kernel counters for the same single-threaded workload. Allow
		// control throttling from runtime/emulator overhead and sampling lag.
		if limited.throttled <= control.throttled || limited.throttledUS <= control.throttledUS ||
			limited.throttledUS-control.throttledUS < 250000 {
			t.Fatalf("250m quota did not materially increase kernel throttling: control=%+v limited=%+v", control, limited)
		}
	})

	t.Run("d1_s5_seccomp_apparmor", func(t *testing.T) {
		ws := mkWS(t)

		script := `set -eu; awk '/^Seccomp:/ {print "SECCOMP_MODE=" $2}' /proc/self/status; awk '/^Seccomp_filters:/ {print "SECCOMP_FILTERS=" $2}' /proc/self/status; printf 'APPARMOR='; cat /proc/self/attr/apparmor/current 2>/dev/null || cat /proc/self/attr/current; awk '/^Max core file size/ {print "RLIMIT_CORE=" $5 ":" $6}' /proc/self/limits; awk '/^Max file size/ {print "RLIMIT_FSIZE=" $4 ":" $5}' /proc/self/limits; awk '/^Max open files/ {print "RLIMIT_NOFILE=" $4 ":" $5}' /proc/self/limits; awk '/^Max processes/ {print "RLIMIT_NPROC=" $3 ":" $4}' /proc/self/limits; if command -v unshare >/dev/null 2>&1; then if unshare -U true 2>/tmp/u.err; then echo "USERNS_UNSHARE=ALLOWED"; else echo "USERNS_UNSHARE=BLOCKED ($(head -n1 /tmp/u.err | tr -d '\n'))"; fi; else echo "USERNS_UNSHARE=NO_TOOL"; fi`

		prep, in := makeSpec(
			t, "d1-security", ws, 128, 32,
			"bash", []string{"-c", script}, nil,
		)

		ctx, cancel := context.WithTimeout(
			context.Background(), 15*time.Second,
		)
		defer cancel()

		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)

		out := string(res.Output.Stdout)

		t.Logf("D1_G3_SECURITY_RUNTIME_OBSERVED stdout=%q stderr=%q",
			out, string(res.Output.Stderr),
		)

		if res.InfrastructureErrorCode != "" ||
			res.ConfigurationErrorCode != "" ||
			res.CompilerRejected ||
			!res.ContainerEvidence.Removed {
			t.Fatalf("security runtime probe failed: infra=%q cfg=%q",
				res.InfrastructureErrorCode,
				res.ConfigurationErrorCode,
			)
		}

		if !strings.Contains(out, "SECCOMP_MODE=2\n") {
			t.Error("S5_SECCOMP_FILTER_NOT_VERIFIED")
		}

		if strings.Contains(out, "APPARMOR=unconfined") ||
			!strings.Contains(out, "APPARMOR=judge-build-v1 (enforce)") {
			t.Error("S5_APPARMOR_ENFORCE_NOT_VERIFIED")
		}
		for _, want := range []string{
			"RLIMIT_CORE=0:0",
			"RLIMIT_FSIZE=134217728:134217728",
			"RLIMIT_NOFILE=1024:1024",
			"RLIMIT_NPROC=512:512",
			"USERNS_UNSHARE=BLOCKED",
		} {
			if !strings.Contains(out, want) {
				t.Errorf("S5_HARDENING_ASSERT_FAILED missing=%q", want)
			}
		}

		if !t.Failed() {
			t.Log("D1_G3_S5_SECCOMP_APPARMOR_PASS")
		}
	})

	t.Run("d1_s6_cross_workspace_isolation", func(t *testing.T) {
		wsA := mkWS(t)
		wsB := mkWS(t)

		scriptA := `set -eu; printf 'private-A' > /workspace/d1-marker.txt; printf 'private-A' > /tmp/d1-marker.txt; test "$(cat /workspace/d1-marker.txt)" = private-A; test "$(cat /tmp/d1-marker.txt)" = private-A; echo SANDBOX_A_MARKERS_CREATED`

		prepA, inA := makeSpec(
			t, "d1-iso-a", wsA, 128, 32,
			"bash", []string{"-c", scriptA}, nil,
		)

		ctxA, cancelA := context.WithTimeout(
			context.Background(), 15*time.Second,
		)
		defer cancelA()

		a := rt.RunBuildWithClient(ctxA, client, prepA, inA, imageRef, wsA)

		if a.InfrastructureErrorCode != "" ||
			a.ConfigurationErrorCode != "" ||
			a.CompilerRejected ||
			!a.ContainerEvidence.Removed ||
			!strings.Contains(string(a.Output.Stdout),
				"SANDBOX_A_MARKERS_CREATED") {
			t.Fatalf("first sandbox failed: %q", string(a.Output.Stderr))
		}

		marker, err := os.ReadFile(filepath.Join(wsA, "d1-marker.txt"))
		if err != nil || string(marker) != "private-A" {
			t.Fatalf("first workspace marker not verified: %v", err)
		}

		scriptB := `set -eu; test ! -e /workspace/d1-marker.txt; test ! -e /tmp/d1-marker.txt; echo SANDBOX_B_CLEAN`

		prepB, inB := makeSpec(
			t, "d1-iso-b", wsB, 128, 32,
			"bash", []string{"-c", scriptB}, nil,
		)

		ctxB, cancelB := context.WithTimeout(
			context.Background(), 15*time.Second,
		)
		defer cancelB()

		b := rt.RunBuildWithClient(ctxB, client, prepB, inB, imageRef, wsB)

		if b.InfrastructureErrorCode != "" ||
			b.ConfigurationErrorCode != "" ||
			b.CompilerRejected ||
			!b.ContainerEvidence.Removed ||
			!strings.Contains(string(b.Output.Stdout), "SANDBOX_B_CLEAN") {
			t.Fatalf("second sandbox failed: stdout=%q stderr=%q",
				string(b.Output.Stdout), string(b.Output.Stderr))
		}

		t.Log("D1_G3_S6_CROSS_WORKSPACE_ISOLATION_PASS")
	})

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
		if res.BuildTimeoutCode != "BUILD_WALL_TIMEOUT" || !res.ContainerEvidence.Removed {
			t.Fatalf("expected BUILD_WALL_TIMEOUT and removed=true, got code=%q removed=%v infra=%q", res.BuildTimeoutCode, res.ContainerEvidence.Removed, res.InfrastructureErrorCode)
		}
		if elapsed > 10*time.Second {
			t.Fatalf("timeout took too long: %s", elapsed)
		}
		t.Logf("PASS timeout elapsed=%s", elapsed)
	})

	t.Run("cancel_kills_and_removes", func(t *testing.T) {
		ws := mkWS(t)
		prep, in := makeSpec(t, "cancel", ws, 128, 32, "sleep", []string{"30"}, nil)
		ctx, cancel := context.WithCancel(context.Background())
		timer := time.AfterFunc(1200*time.Millisecond, cancel)
		defer timer.Stop()
		defer cancel()
		start := time.Now()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		elapsed := time.Since(start)
		if res.Evidence.Reason != TerminationCancelled || res.BuildTimeoutCode != "" || res.InfrastructureErrorCode != "" {
			t.Fatalf("expected clean cancellation, got reason=%q timeout=%q infra=%q", res.Evidence.Reason, res.BuildTimeoutCode, res.InfrastructureErrorCode)
		}
		if !res.ContainerEvidence.Removed || !res.Evidence.ProcessGroupGone {
			t.Fatalf("cancelled container not fully cleaned: container=%+v evidence=%+v", res.ContainerEvidence, res.Evidence)
		}
		if elapsed > 10*time.Second {
			t.Fatalf("cancellation took too long: %s", elapsed)
		}
		t.Logf("PASS cancel elapsed=%s started=%v removed=%v", elapsed, res.ContainerEvidence.Started, res.ContainerEvidence.Removed)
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

	t.Run("cpu_time_limit_enforced", func(t *testing.T) {
		ws := mkWS(t)
		prep, in := makeSpec(t, "cpu-time", ws, 128, 32, "bash", []string{"-c", "while :; do :; done"}, nil)
		in.Plan.Resources.CPUTimeLimitMs = 500
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		if res.BuildTimeoutCode != "BUILD_CPU_TIME_LIMIT_EXCEEDED" ||
			res.Evidence.Reason != TerminationBuildTimeout || !res.ContainerEvidence.Removed {
			t.Fatalf("CPU time limit not enforced: timeout=%q reason=%q removed=%v cpuMs=%d",
				res.BuildTimeoutCode, res.Evidence.Reason, res.ContainerEvidence.Removed, res.ContainerEvidence.CPUTimeMs)
		}
		t.Logf("PASS cpu_time_limit cpuMs=%d", res.ContainerEvidence.CPUTimeMs)
	})

	t.Run("output_cap_1mib_both_streams", func(t *testing.T) {
		ws := mkWS(t)
		script := "head -c 2097152 /dev/zero | tr '\\000' 'A'; head -c 2097152 /dev/zero | tr '\\000' 'B' >&2"
		prep, in := makeSpec(t, "outcap", ws, 128, 32, "bash", []string{"-c", script}, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		res := rt.RunBuildWithClient(ctx, client, prep, in, imageRef, ws)
		if res.InfrastructureErrorCode != "BUILD_OUTPUT_LIMIT_EXCEEDED" || res.CompilerRejected {
			t.Fatalf("outcap was not classified as a hard output limit: infra=%q rejected=%v", res.InfrastructureErrorCode, res.CompilerRejected)
		}
		if len(res.Output.Stdout)+len(res.Output.Stderr) != 1<<20 || (!res.Evidence.StdoutTruncated && !res.Evidence.StderrTruncated) {
			t.Fatalf("unexpected combined output cap result: stdout=%d(%v) stderr=%d(%v)", len(res.Output.Stdout), res.Evidence.StdoutTruncated, len(res.Output.Stderr), res.Evidence.StderrTruncated)
		}
		t.Logf("PASS outcap stdout=%d stderr=%d combined_limit=1MiB", len(res.Output.Stdout), len(res.Output.Stderr))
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
		subvolID := m[1]
		qgroup := "0/" + subvolID
		t.Cleanup(func() {
			_ = exec.Command("/usr/bin/btrfs", "subvolume", "delete", "--commit-after", subvol).Run()
			deadline := time.Now().Add(20 * time.Second)
			for {
				_ = exec.Command("/usr/bin/btrfs", "subvolume", "sync", btrfsRoot, subvolID).Run()
				out, err := exec.Command("/usr/bin/btrfs", "qgroup", "show", "--sync", "--raw", "-r", btrfsRoot).CombinedOutput()
				if err != nil {
					t.Errorf("verify qgroup %s cleanup: %v (%s)", qgroup, err, out)
					return
				}
				rfer, excl, present, parseErr := parseBtrfsQgroupRow(string(out), qgroup)
				if parseErr != nil {
					t.Errorf("parse qgroup %s cleanup: %v", qgroup, parseErr)
					return
				}
				if !present {
					return
				}
				if rfer == 0 && excl == 0 {
					if destroyOut, destroyErr := exec.Command("/usr/bin/btrfs", "qgroup", "destroy", qgroup, btrfsRoot).CombinedOutput(); destroyErr != nil {
						t.Logf("retry qgroup destroy %s: %v (%s)", qgroup, destroyErr, destroyOut)
					}
				}
				if time.Now().After(deadline) {
					t.Errorf("qgroup %s cleanup timed out (rfer=%d excl=%d)", qgroup, rfer, excl)
					return
				}
				time.Sleep(50 * time.Millisecond)
			}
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

// The volatile recurrence produces real CPU work. The thread CPU clock keeps
// the work budget independent of scheduler delays and emulation speed.
const b1CPUWorkload = `
#include <stdint.h>
#include <stdio.h>
#include <time.h>

static int64_t cpu_ns(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &ts) != 0) return -1;
    return (int64_t)ts.tv_sec * 1000000000 + ts.tv_nsec;
}

int main(void) {
    volatile uint64_t state = 1;
    const int64_t start = cpu_ns();
    if (start < 0) return 2;
    for (;;) {
        for (unsigned i = 0; i < 4096; i++)
            state = state * UINT64_C(6364136223846793005) + 1;
        const int64_t now = cpu_ns();
        if (now < start) return 2;
        if (now - start >= 750000000) break;
    }
    puts("CPU_WORKLOAD_COMPLETED");
    return 0;
}
`

type b1CPUSample struct {
	dir, max                      string
	usage, throttled, throttledUS uint64
}

func sampleB1CPU(ctx context.Context, client *nativeContainerdClient, id string) b1CPUSample {
	ctx = client.nsCtx(ctx)
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	var latest b1CPUSample
	for {
		select {
		case <-ctx.Done():
			return latest
		case <-ticker.C:
			if latest.dir == "" {
				container, err := client.client.LoadContainer(ctx, id)
				if err != nil {
					continue
				}
				task, err := container.Task(ctx, nil)
				if err != nil {
					continue
				}
				dir := readProcessCgroupV2Path(task.Pid())
				if dir == "" {
					continue
				}
				latest.dir = dir
			}
			max, maxErr := os.ReadFile(filepath.Join(latest.dir, "cpu.max"))
			stats, statErr := os.ReadFile(filepath.Join(latest.dir, "cpu.stat"))
			if maxErr != nil || statErr != nil {
				continue
			}
			values := make(map[string]uint64)
			for _, line := range strings.Split(string(stats), "\n") {
				fields := strings.Fields(line)
				if len(fields) == 2 {
					if value, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
						values[fields[0]] = value
					}
				}
			}
			usage, haveUsage := values["usage_usec"]
			throttled, haveCount := values["nr_throttled"]
			throttledUS, haveDuration := values["throttled_usec"]
			if haveUsage && haveCount && haveDuration {
				latest = b1CPUSample{latest.dir, strings.Join(strings.Fields(string(max)), " "), usage, throttled, throttledUS}
			}
		}
	}
}

func requireB1CPUCompletion(t *testing.T, res SandboxResult, marker string) {
	t.Helper()
	exit := "unobserved"
	if res.Evidence.ExitCode != nil {
		exit = strconv.Itoa(*res.Evidence.ExitCode)
	}
	t.Logf("task duration=%s cpuMs=%d exit=%s stdout=%q stderr=%q", time.Duration(res.Evidence.DurationNanos),
		res.ContainerEvidence.CPUTimeMs, exit, res.Output.Stdout, res.Output.Stderr)
	if res.InfrastructureErrorCode != "" || res.ConfigurationErrorCode != "" || res.BuildTimeoutCode != "" ||
		res.CompilerRejected || res.Evidence.ExitCode == nil || *res.Evidence.ExitCode != 0 ||
		res.Evidence.Signal != "" || !res.ContainerEvidence.TerminationVerified || !res.ContainerEvidence.Removed ||
		!res.Evidence.ProcessGroupGone || !strings.Contains(string(res.Output.Stdout), marker) ||
		strings.Contains(string(res.Output.Stderr), "Segmentation fault") {
		t.Fatalf("CPU workload or cleanup failed: infra=%q config=%q timeout=%q evidence=%+v container=%+v",
			res.InfrastructureErrorCode, res.ConfigurationErrorCode, res.BuildTimeoutCode, res.Evidence, res.ContainerEvidence)
	}
}
