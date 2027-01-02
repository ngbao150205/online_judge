//go:build linux

package hostagent

import (
	"archive/zip"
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

func TestSPV2JavaGoContainerdEndToEnd(t *testing.T) {
	if os.Getenv("JUDGE_CONTAINERD_INTEGRATION") != "true" {
		t.Skip("real containerd integration is opt-in")
	}
	javaImage := strings.TrimSpace(os.Getenv("JUDGE_JAVA_IMAGE_REF"))
	goImage := strings.TrimSpace(os.Getenv("JUDGE_GO_IMAGE_REF"))
	if javaImage == "" && goImage == "" {
		t.Fatal("set JUDGE_JAVA_IMAGE_REF and/or JUDGE_GO_IMAGE_REF")
	}
	saveDir := strings.TrimSpace(os.Getenv("JUDGE_SAVE_ARTIFACTS_DIR"))

	setupWS := func(t *testing.T, filename string, src []byte) string {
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
		return ws
	}
	assertCleanup := func(t *testing.T, res build.SandboxResult) {
		t.Helper()
		if !res.Evidence.ProcessExited || !res.Evidence.TerminationObserved ||
			!res.Evidence.ProcessGroupGone || !res.ContainerEvidence.Created ||
			!res.ContainerEvidence.Started || !res.ContainerEvidence.Removed {
			t.Fatalf("incomplete cleanup evidence: %+v %+v", res.Evidence, res.ContainerEvidence)
		}
	}
	makeImm := func(attempt, lang, profile, abi, tcDigest string) build.ImmutableConfiguration {
		return build.ImmutableConfiguration{
			SchemaVersion: 1, ExecutionID: "11111111-1111-4111-8111-111111111111",
			BuildJobID: "22222222-2222-4222-8222-222222222222", BuildAttemptID: attempt,
			FencingGeneration: "2", Language: lang, TargetProfile: profile, PolicyVersion: "policy-v2",
			DeadlineAt: time.Now().UTC().Add(45 * time.Second).Format(time.RFC3339Nano),
			Limits:     build.Limits{TimeLimitMs: 30000, MemoryLimitMiB: 512, OutputLimitBytes: 1 << 20},
			Artifact: build.ArtifactConfiguration{
				Platform: "linux/arm64", ABIProfile: abi, ToolchainHash: tcDigest, RuntimeHash: tcDigest,
			},
		}
	}
	buildIn := func(t *testing.T, ws, wsID, attempt, lang string, src, sum []byte, imm build.ImmutableConfiguration) (build.Input, error) {
		t.Helper()
		encoded, err := json.Marshal(imm)
		if err != nil {
			t.Fatal(err)
		}
		in, err := build.ValidateBuildInput(build.BackendBuildInput{
			Source: src, ExpectedSHA256: sum, Language: lang, ImmutableConfig: encoded,
			ClaimedAttempt: build.AttemptIdentity{
				ExecutionID: imm.ExecutionID, BuildJobID: imm.BuildJobID, BuildAttemptID: attempt, Generation: 2,
			},
			ClaimedProfile: imm.TargetProfile,
		})
		if err != nil {
			return build.Input{}, err
		}
		in.WorkspaceID, in.WorkspacePath, in.ProcessUID, in.ProcessGID = wsID, ws, 1000, 1000
		return in, nil
	}
	newRunner := func(t *testing.T, ws string, profiles []build.ToolchainProfile, policy build.ResourcePolicy) *BuildRunner {
		t.Helper()
		r, err := NewBuildRunner(context.Background(), BuildRunnerConfig{
			SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build", TargetPlatform: "linux/arm64",
			WorkspaceRoot: ws, RequireScratchQuota: false, ToolchainProfiles: profiles, HostMaxResources: policy,
		})
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	saveArtifact := func(t *testing.T, name string, data []byte, mode os.FileMode) {
		t.Helper()
		if saveDir == "" {
			return
		}
		if err := os.MkdirAll(saveDir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(saveDir, name), data, mode); err != nil {
			t.Fatal(err)
		}
	}
	verifyJar := func(t *testing.T, data []byte) {
		t.Helper()
		zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		if err != nil {
			t.Fatalf("invalid jar zip: %v", err)
		}
		var hasMain, hasManifest bool
		for _, f := range zr.File {
			if f.Name == "Main.class" {
				hasMain = true
			}
			if f.Name == "META-INF/MANIFEST.MF" {
				rc, err := f.Open()
				if err != nil {
					t.Fatal(err)
				}
				mf, err := io.ReadAll(rc)
				_ = rc.Close()
				if err != nil {
					t.Fatal(err)
				}
				if strings.Contains(string(mf), "Main-Class: Main") {
					hasManifest = true
				}
			}
		}
		if !hasMain || !hasManifest {
			t.Fatalf("jar missing required entries: hasMain=%v hasManifest=%v", hasMain, hasManifest)
		}
	}
	verifyStaticARM64ELF := func(t *testing.T, data []byte) {
		t.Helper()
		f, err := elf.NewFile(bytes.NewReader(data))
		if err != nil {
			t.Fatalf("invalid ELF: %v", err)
		}
		defer f.Close()
		if f.Class != elf.ELFCLASS64 || f.Machine != elf.EM_AARCH64 {
			t.Fatalf("unexpected ELF class/machine: class=%v machine=%v", f.Class, f.Machine)
		}
		for _, p := range f.Progs {
			if p.Type == elf.PT_INTERP {
				t.Fatalf("expected static ELF (CGO_ENABLED=0), found PT_INTERP")
			}
		}
	}
	assertValidArtifact := func(t *testing.T, res build.SandboxResult, wantKind, wantABI, wantDigest string) []byte {
		t.Helper()
		if res.ConfigurationErrorCode != "" || res.InfrastructureErrorCode != "" || res.BuildTimeoutCode != "" || res.CompilerRejected {
			t.Fatalf("config=%q infra=%q timeout=%q rejected=%v stdout=%q",
				res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.BuildTimeoutCode, res.CompilerRejected, string(res.Output.Stdout))
		}
		assertCleanup(t, res)
		if res.StagedArtifact == nil {
			t.Fatalf("missing %s artifact", wantKind)
		}
		meta := res.StagedArtifact.Metadata()
		if meta.Kind != wantKind || meta.Platform != "linux/arm64" || meta.ABIProfile != wantABI ||
			meta.SizeBytes == 0 || meta.ToolchainDigest != wantDigest || meta.RuntimeDigest != wantDigest {
			t.Fatalf("unexpected metadata: %+v", meta)
		}
		actual, err := io.ReadAll(res.StagedArtifact)
		if err != nil {
			t.Fatal(err)
		}
		if uint64(len(actual)) != meta.SizeBytes {
			t.Fatalf("size mismatch: got=%d meta=%d", len(actual), meta.SizeBytes)
		}
		ad := sha256.Sum256(actual)
		if strings.TrimPrefix(meta.SHA256, "sha256:") != hex.EncodeToString(ad[:]) {
			t.Fatal("artifact digest mismatch")
		}
		t.Logf("%s_VERIFIED size=%d sha256=%s", wantKind, meta.SizeBytes, meta.SHA256)
		return actual
	}

	if javaImage != "" {
		jd, err := build.PinnedImageDigest(javaImage)
		if err != nil {
			t.Fatalf("invalid JUDGE_JAVA_IMAGE_REF: %v", err)
		}
		jp := build.ResourcePolicy{
			WallTimeLimitMs: 30000, MemoryLimitMiB: 512, MemorySwapLimitMiB: 512,
			CPUQuotaMilli: 1000, CPUTimeLimitMs: 30000,
			DiskLimitMiB: build.JavaBuildMaxDiskMiB, PIDsLimit: build.JavaBuildMaxPIDs,
			OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
		}
		jProfs := build.JavaToolchainProfiles(javaImage, jd, jp)
		validJava := "import java.io.*;\nimport java.util.*;\npublic class Main {\n" +
			"  public static void main(String[] args) throws Exception {\n" +
			"    BufferedReader br = new BufferedReader(new InputStreamReader(System.in));\n" +
			"    String line = br.readLine();\n" +
			"    int n = line == null ? 0 : Integer.parseInt(line.trim());\n" +
			"    int[] arr = new int[n];\n" +
			"    for (int i = 0; i < n; i++) arr[i] = n - i;\n" +
			"    long sum = 0;\n" +
			"    for (int iter = 0; iter < 2000; iter++) {\n" +
			"      int[] copy = Arrays.copyOf(arr, arr.length);\n" +
			"      Arrays.sort(copy);\n" +
			"      for (int v : copy) sum += v;\n" +
			"    }\n" +
			"    System.out.println(\"JAVA_OK n=\" + n + \" sum=\" + sum);\n" +
			"  }\n}\n"

		t.Run("java_valid_jvm_jar", func(t *testing.T) {
			src := []byte(validJava)
			sum := sha256.Sum256(src)
			ws := setupWS(t, "Main.java", src)
			imm := makeImm("77777777-7777-4777-8777-777777777701", "java", "linux-arm64-java-openjdk21", "openjdk-21-linux-arm64", jd)
			in, err := buildIn(t, ws, "88888888-8888-4888-8888-888888888801", imm.BuildAttemptID, "java", src, sum[:], imm)
			if err != nil {
				t.Fatal(err)
			}
			res := newRunner(t, ws, jProfs, jp).RunBuild(context.Background(), in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			actual := assertValidArtifact(t, res, "JVM_JAR", "openjdk-21-linux-arm64", jd)
			verifyJar(t, actual)
			saveArtifact(t, "solution.jar", actual, 0644)
		})
		for _, tc := range []struct{ name, att, wsID, src string }{
			{"java_syntax_error_rejected", "77777777-7777-4777-8777-777777777702", "88888888-8888-4888-8888-888888888802", "public class Main { public static void main(String[] a){ if } }\n"},
			{"java_missing_main_class_rejected", "77777777-7777-4777-8777-777777777703", "88888888-8888-4888-8888-888888888803", "class Helper { static int x = 1; }\n"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				src := []byte(tc.src)
				sum := sha256.Sum256(src)
				ws := setupWS(t, "Main.java", src)
				imm := makeImm(tc.att, "java", "linux-arm64-java-openjdk21", "openjdk-21-linux-arm64", jd)
				in, err := buildIn(t, ws, tc.wsID, tc.att, "java", src, sum[:], imm)
				if err != nil {
					t.Fatal(err)
				}
				res := newRunner(t, ws, jProfs, jp).RunBuild(context.Background(), in)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
					t.Fatal("rejected Java produced artifact")
				}
				if res.ConfigurationErrorCode != "" || res.InfrastructureErrorCode != "" || res.BuildTimeoutCode != "" {
					t.Fatalf("config=%q infra=%q timeout=%q stdout=%q", res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.BuildTimeoutCode, string(res.Output.Stdout))
				}
				assertCleanup(t, res)
				if !res.CompilerRejected {
					t.Fatalf("expected CompilerRejected=true stdout=%q", string(res.Output.Stdout))
				}
			})
		}
		t.Run("java_wrong_profile_rejected", func(t *testing.T) {
			src := []byte(validJava)
			sum := sha256.Sum256(src)
			ws := setupWS(t, "Main.java", src)
			imm := makeImm("77777777-7777-4777-8777-777777777704", "java", "linux-amd64-java-openjdk21", "openjdk-21-linux-arm64", jd)
			in, err := buildIn(t, ws, "88888888-8888-4888-8888-888888888804", imm.BuildAttemptID, "java", src, sum[:], imm)
			if err != nil {
				return
			}
			res := newRunner(t, ws, jProfs, jp).RunBuild(context.Background(), in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
				t.Fatal("wrong profile produced artifact")
			}
			if res.ConfigurationErrorCode == "" || res.ConfigurationErrorCode == "BUILD_TOOLCHAIN_ABI_MISMATCH" || res.ContainerEvidence.Created {
				t.Fatalf("expected specific fail-closed config rejection (not ABI mismatch): %+v", res)
			}
			t.Logf("REJECTED_CODE=%s", res.ConfigurationErrorCode)
		})
		t.Run("java_wrong_digest_rejected", func(t *testing.T) {
			src := []byte(validJava)
			sum := sha256.Sum256(src)
			ws := setupWS(t, "Main.java", src)
			imm := makeImm("77777777-7777-4777-8777-777777777705", "java", "linux-arm64-java-openjdk21", "openjdk-21-linux-arm64", "sha256:"+strings.Repeat("a", 64))
			in, err := buildIn(t, ws, "88888888-8888-4888-8888-888888888805", imm.BuildAttemptID, "java", src, sum[:], imm)
			if err != nil {
				return
			}
			res := newRunner(t, ws, jProfs, jp).RunBuild(context.Background(), in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
				t.Fatal("wrong digest produced artifact")
			}
			if res.ConfigurationErrorCode == "" || res.ContainerEvidence.Created {
				t.Fatalf("expected fail-closed digest rejection: %+v", res)
			}
		})
		t.Run("java_checksum_and_traversal_rejected", func(t *testing.T) {
			src := []byte(validJava)
			sum := sha256.Sum256(src)
			badSum := sum
			badSum[0] ^= 0xff
			imm := makeImm("77777777-7777-4777-8777-777777777706", "java", "linux-arm64-java-openjdk21", "openjdk-21-linux-arm64", jd)
			if _, err := buildIn(t, "", "88888888-8888-4888-8888-888888888806", imm.BuildAttemptID, "java", src, badSum[:], imm); err == nil {
				t.Fatal("accepted mismatched Java checksum")
			}
			in, err := buildIn(t, "", "88888888-8888-4888-8888-888888888807", imm.BuildAttemptID, "java", src, sum[:], imm)
			if err != nil {
				t.Fatal(err)
			}
			bad := jProfs[1]
			bad.Artifact = build.ArtifactOutputSpec{Kind: "JVM_JAR", Paths: []string{"../escape.jar"}}
			if _, err := (build.JavaOpenJDK21Arm64Strategy{}).CreatePlan(bad, in); err == nil {
				t.Fatal("accepted Java traversal path")
			}
		})
		t.Run("java_symlinks_rejected", func(t *testing.T) {
			src := []byte(validJava)
			sum := sha256.Sum256(src)
			wsOut := setupWS(t, "Main.java", src)
			sec := filepath.Join(wsOut, "secret.txt")
			if err := os.WriteFile(sec, []byte("DO_NOT_LEAK\n"), 0600); err != nil {
				t.Fatal(err)
			}
			if os.Geteuid() == 0 {
				_ = os.Chown(sec, 1000, 1000)
			}
			if err := os.Symlink("secret.txt", filepath.Join(wsOut, "solution.jar")); err != nil {
				t.Fatal(err)
			}
			imm := makeImm("77777777-7777-4777-8777-777777777708", "java", "linux-arm64-java-openjdk21", "openjdk-21-linux-arm64", jd)
			in, err := buildIn(t, wsOut, "88888888-8888-4888-8888-888888888808", imm.BuildAttemptID, "java", src, sum[:], imm)
			if err != nil {
				t.Fatal(err)
			}
			res := newRunner(t, wsOut, jProfs, jp).RunBuild(context.Background(), in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
				t.Fatal("symlinked Java output staged")
			}
			if res.ContainerEvidence.Created {
				assertCleanup(t, res)
			}
			if after, _ := os.ReadFile(sec); string(after) != "DO_NOT_LEAK\n" {
				t.Fatal("secret modified through Java output symlink")
			}
			if !res.CompilerRejected && res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" {
				t.Fatalf("unexpected Java symlink out: config=%q infra=%q rejected=%v", res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.CompilerRejected)
			}

			wsSrc := t.TempDir()
			secSrc := filepath.Join(wsSrc, "secret.txt")
			if err := os.WriteFile(secSrc, []byte("DO_NOT_READ\n"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink("secret.txt", filepath.Join(wsSrc, "Main.java")); err != nil {
				t.Fatal(err)
			}
			if os.Geteuid() == 0 {
				_ = os.Chown(wsSrc, 1000, 1000)
				_ = os.Chown(secSrc, 1000, 1000)
			}
			imm2 := makeImm("77777777-7777-4777-8777-777777777709", "java", "linux-arm64-java-openjdk21", "openjdk-21-linux-arm64", jd)
			in2, err := buildIn(t, wsSrc, "88888888-8888-4888-8888-888888888809", imm2.BuildAttemptID, "java", src, sum[:], imm2)
			if err != nil {
				t.Fatal(err)
			}
			res2 := newRunner(t, wsSrc, jProfs, jp).RunBuild(context.Background(), in2)
			if res2.StagedArtifact != nil {
				defer res2.StagedArtifact.Close()
				t.Fatal("symlinked Java source produced artifact")
			}
			if res2.ContainerEvidence.Created {
				assertCleanup(t, res2)
			}
			if !res2.CompilerRejected && res2.InfrastructureErrorCode == "" && res2.ConfigurationErrorCode == "" {
				t.Fatalf("symlinked Java source not rejected: stdout=%q", string(res2.Output.Stdout))
			}
		})
	}

	if goImage != "" {
		gd, err := build.PinnedImageDigest(goImage)
		if err != nil {
			t.Fatalf("invalid JUDGE_GO_IMAGE_REF: %v", err)
		}
		gp := build.ResourcePolicy{
			WallTimeLimitMs: 30000, MemoryLimitMiB: 512, MemorySwapLimitMiB: 512,
			CPUQuotaMilli: 1000, CPUTimeLimitMs: 30000,
			DiskLimitMiB: build.GoBuildMaxDiskMiB, PIDsLimit: build.GoBuildMaxPIDs,
			OutputLimitBytes: 1 << 20, ArtifactLimitBytes: 16 << 20,
		}
		gProfs := build.GoToolchainProfiles(goImage, gd, gp)
		validGo := "package main\nimport (\"bufio\"; \"fmt\"; \"os\"; \"sort\"; \"strconv\"; \"strings\")\n" +
			"func main() {\n" +
			"  line, _ := bufio.NewReader(os.Stdin).ReadString('\\n')\n" +
			"  n, err := strconv.Atoi(strings.TrimSpace(line))\n" +
			"  if err != nil { n = 0 }\n" +
			"  arr := make([]int, n)\n" +
			"  for i := 0; i < n; i++ { arr[i] = n - i }\n" +
			"  sort.Ints(arr)\n" +
			"  sum := 0\n" +
			"  for _, v := range arr { sum += v }\n" +
			"  fmt.Printf(\"GO_OK n=%d sum=%d\\n\", n, sum)\n" +
			"}\n"

		t.Run("go_valid_elf_binary", func(t *testing.T) {
			src := []byte(validGo)
			sum := sha256.Sum256(src)
			ws := setupWS(t, "main.go", src)
			imm := makeImm("99999999-9999-4999-8999-999999999901", "go", "linux-arm64-go", "go-linux-arm64", gd)
			in, err := buildIn(t, ws, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01", imm.BuildAttemptID, "go", src, sum[:], imm)
			if err != nil {
				t.Fatal(err)
			}
			res := newRunner(t, ws, gProfs, gp).RunBuild(context.Background(), in)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
			}
			actual := assertValidArtifact(t, res, "ELF_BINARY", "go-linux-arm64", gd)
			verifyStaticARM64ELF(t, actual)
			saveArtifact(t, "solution-go", actual, 0755)
		})
		for _, tc := range []struct{ name, att, wsID, src string }{
			{"go_syntax_error_rejected", "99999999-9999-4999-8999-999999999902", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa02", "package main\nfunc main(){ if }\n"},
			{"go_cgo_rejected", "99999999-9999-4999-8999-999999999903", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa03", "package main\nimport \"C\"\nfunc main(){}\n"},
			{"go_network_module_rejected", "99999999-9999-4999-8999-999999999904", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa04", "package main\nimport \"example.com/nope\"\nfunc main(){}\n"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				src := []byte(tc.src)
				sum := sha256.Sum256(src)
				ws := setupWS(t, "main.go", src)
				imm := makeImm(tc.att, "go", "linux-arm64-go", "go-linux-arm64", gd)
				in, err := buildIn(t, ws, tc.wsID, tc.att, "go", src, sum[:], imm)
				if err != nil {
					t.Fatal(err)
				}
				res := newRunner(t, ws, gProfs, gp).RunBuild(context.Background(), in)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
					t.Fatal("rejected Go produced artifact")
				}
				if res.ConfigurationErrorCode != "" || res.InfrastructureErrorCode != "" || res.BuildTimeoutCode != "" {
					t.Fatalf("config=%q infra=%q timeout=%q stdout=%q", res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.BuildTimeoutCode, string(res.Output.Stdout))
				}
				assertCleanup(t, res)
				if !res.CompilerRejected {
					t.Fatalf("expected CompilerRejected=true stdout=%q", string(res.Output.Stdout))
				}
			})
		}
		t.Run("go_wrong_profile_and_digest_rejected", func(t *testing.T) {
			src := []byte(validGo)
			sum := sha256.Sum256(src)
			ws := setupWS(t, "main.go", src)
			for _, imm := range []build.ImmutableConfiguration{
				makeImm("99999999-9999-4999-8999-999999999905", "go", "linux-amd64-go", "go-linux-arm64", gd),
				makeImm("99999999-9999-4999-8999-999999999906", "go", "linux-arm64-go", "go-linux-arm64", "sha256:"+strings.Repeat("c", 64)),
			} {
				in, err := buildIn(t, ws, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa05", imm.BuildAttemptID, "go", src, sum[:], imm)
				if err != nil {
					continue
				}
				res := newRunner(t, ws, gProfs, gp).RunBuild(context.Background(), in)
				if res.StagedArtifact != nil {
					defer res.StagedArtifact.Close()
					t.Fatal("invalid Go config produced artifact")
				}
				if res.ConfigurationErrorCode == "" || res.ContainerEvidence.Created {
					t.Fatalf("expected fail-closed config rejection: %+v", res)
				}
			}
		})
		t.Run("go_checksum_traversal_symlink_rejected", func(t *testing.T) {
			src := []byte(validGo)
			sum := sha256.Sum256(src)
			badSum := sum
			badSum[0] ^= 0xff
			imm := makeImm("99999999-9999-4999-8999-999999999907", "go", "linux-arm64-go", "go-linux-arm64", gd)
			if _, err := buildIn(t, "", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa07", imm.BuildAttemptID, "go", src, badSum[:], imm); err == nil {
				t.Fatal("accepted mismatched Go checksum")
			}
			inBad, err := buildIn(t, "", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa08", imm.BuildAttemptID, "go", src, sum[:], imm)
			if err != nil {
				t.Fatal(err)
			}
			bad := gProfs[1]
			bad.Artifact = build.ArtifactOutputSpec{Kind: "ELF_BINARY", Paths: []string{"../escape"}}
			if _, err := (build.GoStaticArm64Strategy{}).CreatePlan(bad, inBad); err == nil {
				t.Fatal("accepted Go traversal path")
			}
			ws := setupWS(t, "main.go", src)
			sec := filepath.Join(ws, "secret.txt")
			if err := os.WriteFile(sec, []byte("DO_NOT_LEAK\n"), 0600); err != nil {
				t.Fatal(err)
			}
			if os.Geteuid() == 0 {
				_ = os.Chown(sec, 1000, 1000)
			}
			if err := os.Symlink("secret.txt", filepath.Join(ws, "solution")); err != nil {
				t.Fatal(err)
			}
			imm2 := makeImm("99999999-9999-4999-8999-999999999909", "go", "linux-arm64-go", "go-linux-arm64", gd)
			in2, err := buildIn(t, ws, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa09", imm2.BuildAttemptID, "go", src, sum[:], imm2)
			if err != nil {
				t.Fatal(err)
			}
			res := newRunner(t, ws, gProfs, gp).RunBuild(context.Background(), in2)
			if res.StagedArtifact != nil {
				defer res.StagedArtifact.Close()
				t.Fatal("symlinked Go output staged")
			}
			if res.ContainerEvidence.Created {
				assertCleanup(t, res)
			}
			if after, _ := os.ReadFile(sec); string(after) != "DO_NOT_LEAK\n" {
				t.Fatal("secret modified through Go output symlink")
			}
			if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" && !res.CompilerRejected {
				t.Fatalf("unexpected Go symlink out: config=%q infra=%q rejected=%v", res.ConfigurationErrorCode, res.InfrastructureErrorCode, res.CompilerRejected)
			}
		})
	}
}
