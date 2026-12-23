package build

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestStageLocalArtifactRejectsSymlinkAndFIFO(t *testing.T) {
	ws := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ws, "a.out")); err != nil {
		t.Fatal(err)
	}
	in := Input{
		ExecutionID:    "11111111-1111-4111-8111-111111111111",
		BuildJobID:     "22222222-2222-4222-8222-222222222222",
		BuildAttemptID: "33333333-3333-4333-8333-333333333333",
		Generation:     1,
	}
	in.Plan.Artifact.Paths = []string{"a.out"}

	rt, err := NewContainerdSandboxRuntime(ContainerdConfig{
		SocketPath: "/run/containerd/containerd.sock",
		Namespace:  "kltn-build",
	})
	if err != nil {
		t.Fatal(err)
	}
	prep := RuntimePrepareSpec{
		Attempt:        AttemptIdentity{ExecutionID: in.ExecutionID, BuildJobID: in.BuildJobID, BuildAttemptID: in.BuildAttemptID, Generation: 1},
		ReadOnlyRootFS: true,
		DisableNetwork: true,
		MemoryLimitMiB: 256,
		PidsLimit:      32,
	}
	fake := &fakeContainerdClient{result: ContainerdTaskResult{ExitCode: 0, Duration: time.Millisecond, StdoutTruncated: true}}

	res := rt.RunBuildWithClient(context.Background(), fake, prep, in, "docker.io/library/gcc:14-bookworm", ws)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
		t.Fatalf("symlink artifact: got infra=%q staged=%v, want BUILD_ARTIFACT_INVALID/nil", res.InfrastructureErrorCode, res.StagedArtifact)
	}
	if !res.Evidence.StdoutTruncated {
		t.Fatalf("expected StdoutTruncated=true propagated into TerminationEvidence")
	}

	wsFIFO := t.TempDir()
	fifoPath := filepath.Join(wsFIFO, "a.out")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}
	res = rt.RunBuildWithClient(context.Background(), fake, prep, in, "docker.io/library/gcc:14-bookworm", wsFIFO)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_INVALID" || res.StagedArtifact != nil {
		t.Fatalf("FIFO artifact: got infra=%q staged=%v, want BUILD_ARTIFACT_INVALID/nil", res.InfrastructureErrorCode, res.StagedArtifact)
	}

	wsEmpty := t.TempDir()
	res = rt.RunBuildWithClient(context.Background(), fake, prep, in, "docker.io/library/gcc:14-bookworm", wsEmpty)
	if res.InfrastructureErrorCode != "BUILD_ARTIFACT_MISSING" {
		t.Fatalf("missing declared artifact: got infra=%q, want BUILD_ARTIFACT_MISSING", res.InfrastructureErrorCode)
	}

	wsOK := t.TempDir()
	if err := os.WriteFile(filepath.Join(wsOK, "a.out"), []byte("ELF"), 0o755); err != nil {
		t.Fatal(err)
	}
	res = rt.RunBuildWithClient(context.Background(), fake, prep, in, "docker.io/library/gcc:14-bookworm", wsOK)
	if res.InfrastructureErrorCode != "" || res.StagedArtifact == nil || res.StagedArtifact.Metadata().SizeBytes != 3 {
		t.Fatalf("valid regular artifact: got infra=%q staged=%+v", res.InfrastructureErrorCode, res.StagedArtifact)
	}
}
