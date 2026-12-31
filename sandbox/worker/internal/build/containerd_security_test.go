package build

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestStageLocalArtifactRejectsSymlinkFIFOAndOversizedFiles(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "g++", []string{"main.cpp", "-o", "a.out"}, []string{"a.out"})
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: 0, Duration: time.Millisecond, StdoutTruncated: true}}

	ws := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, "a.out")); err != nil {
		t.Fatal(err)
	}
	res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, ws)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
		t.Fatalf("pre-existing symlink artifact: got infra=%q staged=%v", res.InfrastructureErrorCode, res.StagedArtifact)
	}
	if res.ContainerEvidence.Created {
		t.Fatalf("pre-existing symlink artifact must fail closed before container creation")
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != "secret" {
		t.Fatalf("outside symlink target was modified: data=%q err=%v", string(got), err)
	}
	if staged, err := stageLocalArtifact(ws, input); err == nil || staged != nil {
		t.Fatalf("post-run stageLocalArtifact must still reject symlink artifact: staged=%v err=%v", staged, err)
	}

	wsFIFO := t.TempDir()
	fifoPath := filepath.Join(wsFIFO, "a.out")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}
	res = rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, wsFIFO)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
		t.Fatalf("FIFO artifact: got infra=%q staged=%v", res.InfrastructureErrorCode, res.StagedArtifact)
	}
	if !res.Evidence.StdoutTruncated {
		t.Fatalf("expected StdoutTruncated=true propagated into TerminationEvidence")
	}

	wsEmpty := t.TempDir()
	res = rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, wsEmpty)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_MISSING" {
		t.Fatalf("missing declared artifact: got infra=%q", res.InfrastructureErrorCode)
	}

	wsLarge := t.TempDir()
	if err := os.WriteFile(filepath.Join(wsLarge, "a.out"), make([]byte, int(resources.ArtifactLimitBytes+1)), 0o700); err != nil {
		t.Fatal(err)
	}
	res = rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, wsLarge)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
		t.Fatalf("oversized artifact: got infra=%q staged=%v", res.InfrastructureErrorCode, res.StagedArtifact)
	}

	wsOK := t.TempDir()
	if err := os.WriteFile(filepath.Join(wsOK, "a.out"), []byte("ELF"), 0o755); err != nil {
		t.Fatal(err)
	}
	res = rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, wsOK)
	if res.InfrastructureErrorCode != "" || res.StagedArtifact == nil || res.StagedArtifact.Metadata().SizeBytes != 3 {
		t.Fatalf("valid regular artifact: got infra=%q staged=%+v", res.InfrastructureErrorCode, res.StagedArtifact)
	}
	_ = res.StagedArtifact.Close()
}

func TestContainerdHardeningOOMScoreAdjAndPreRunParentSymlink(t *testing.T) {
	resources := containerdTestResources(256, 32, 1000)
	input, prep := containerdTestInput(resources, "tsc", []string{"main.ts"}, []string{"out/main.js"})
	ws := t.TempDir()
	spec, err := BuildOCISpec(prep, input, containerdTestImage, ws)
	if err != nil {
		t.Fatalf("BuildOCISpec failed: %v", err)
	}
	if spec.OOMScoreAdj != DefaultBuildOOMScoreAdj || spec.OOMScoreAdj <= 0 || spec.OOMScoreAdj > 1000 {
		t.Fatalf("unexpected OOMScoreAdj: got %d want %d", spec.OOMScoreAdj, DefaultBuildOOMScoreAdj)
	}

	outsideDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(ws, "out")); err != nil {
		t.Fatal(err)
	}
	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{SocketPath: "/run/containerd/containerd.sock", Namespace: "kltn-build"})
	if err != nil {
		t.Fatal(err)
	}
	fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: 0, Duration: time.Millisecond}}
	res := rt.RunBuildWithClient(context.Background(), fake, prep, input, containerdTestImage, ws)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
		t.Fatalf("parent symlink out/: got infra=%q staged=%v", res.InfrastructureErrorCode, res.StagedArtifact)
	}
	if res.ContainerEvidence.Created {
		t.Fatalf("parent symlink out/ must be rejected before container creation")
	}
}
