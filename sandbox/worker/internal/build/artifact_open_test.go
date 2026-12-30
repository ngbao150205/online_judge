package build

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestStageLocalArtifactOpenNoFollow(t *testing.T) {
	ws := t.TempDir()
	nestedDir := filepath.Join(ws, "sub", "dir")
	if err := os.MkdirAll(nestedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	nestedFile := filepath.Join(nestedDir, "solution")
	if err := os.WriteFile(nestedFile, []byte("ELF_OK"), 0o600); err != nil {
		t.Fatal(err)
	}

	input := Input{
		Plan: BuildPlan{
			Key:       ToolchainKey{Platform: "linux/amd64"},
			Artifact:  ArtifactOutputSpec{Kind: "EXECUTABLE", Paths: []string{"sub/dir/solution"}},
			Resources: ResourcePolicy{ArtifactLimitBytes: 1024},
		},
	}

	t.Run("nested_regular_file_succeeds", func(t *testing.T) {
		art, err := stageLocalArtifact(ws, input)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		defer art.Close()
		data, err := io.ReadAll(art)
		if err != nil || string(data) != "ELF_OK" {
			t.Fatalf("got data=%q err=%v", string(data), err)
		}
	})

	t.Run("parent_symlink_rejected", func(t *testing.T) {
		outside := t.TempDir()
		if err := os.WriteFile(filepath.Join(outside, "solution"), []byte("EVIL"), 0o600); err != nil {
			t.Fatal(err)
		}
		linkParent := filepath.Join(ws, "linkdir")
		if err := os.Symlink(outside, linkParent); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		bad := input
		bad.Plan.Artifact.Paths = []string{"linkdir/solution"}
		if _, err := stageLocalArtifact(ws, bad); !errors.Is(err, errArtifactUnsafe) {
			t.Fatalf("expected errArtifactUnsafe, got %v", err)
		}
	})

	t.Run("leaf_symlink_rejected", func(t *testing.T) {
		linkLeaf := filepath.Join(nestedDir, "leaf-link")
		if err := os.Symlink(nestedFile, linkLeaf); err != nil {
			t.Skipf("symlink unavailable: %v", err)
		}
		bad := input
		bad.Plan.Artifact.Paths = []string{"sub/dir/leaf-link"}
		if _, err := stageLocalArtifact(ws, bad); !errors.Is(err, errArtifactUnsafe) {
			t.Fatalf("expected errArtifactUnsafe, got %v", err)
		}
	})

	t.Run("missing_file_returns_ErrNotExist", func(t *testing.T) {
		missing := input
		missing.Plan.Artifact.Paths = []string{"sub/dir/missing"}
		if _, err := stageLocalArtifact(ws, missing); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected os.ErrNotExist, got %v", err)
		}
	})
}
