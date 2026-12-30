package build

import (
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestStageLocalArtifactReadsPinnedFDWithoutReopen(t *testing.T) {
	ws := t.TempDir()
	artPath := filepath.Join(ws, "a.out")
	orig := []byte("ORIGINAL_BIN")
	if err := os.WriteFile(artPath, orig, 0o600); err != nil {
		t.Fatal(err)
	}
	const digest = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
	in := Input{
		Plan: BuildPlan{
			Key:           ToolchainKey{Platform: "linux/amd64"},
			ABIProfile:    "gcc-14-linux-amd64",
			ImageDigest:   digest,
			RuntimeDigest: digest,
			Artifact:      ArtifactOutputSpec{Kind: "EXECUTABLE", Paths: []string{"a.out"}},
			Resources:     ResourcePolicy{ArtifactLimitBytes: 1024},
		},
	}

	art, err := stageLocalArtifact(ws, in)
	if err != nil {
		t.Fatalf("stageLocalArtifact: %v", err)
	}
	defer art.Close()

	if err := os.Remove(artPath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(artPath, []byte("SWAPPED_DATA"), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := io.ReadAll(art)
	if err != nil {
		t.Fatalf("ReadAll after swap: %v", err)
	}
	if string(got) != string(orig) {
		t.Fatalf("got %q, want %q", string(got), string(orig))
	}
	if err := art.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := art.Read(make([]byte, 1)); err == nil {
		t.Fatal("expected Read after Close to fail")
	}
}
