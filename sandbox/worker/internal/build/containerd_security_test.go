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
		t.Fatalf("symlink artifact: got infra=%q staged=%v", res.InfrastructureErrorCode, res.StagedArtifact)
	}
	if !res.Evidence.StdoutTruncated {
		t.Fatalf("expected StdoutTruncated=true propagated into TerminationEvidence")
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
