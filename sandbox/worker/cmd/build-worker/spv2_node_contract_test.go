package main

import (
	"os"
	"path/filepath"
	"testing"

	"kltn-worker/internal/build"
)

func TestSPV2NodeWorkerContract(t *testing.T) {
	for _, tc := range []struct {
		language, profile, capability, source, artifact string
	}{
		{"javascript", "linux-amd64-node24-js", "javascript.node24", "main.js", "main.js"},
		{"typescript", "linux-amd64-node24-ts59", "typescript.tsc59", "main.ts", "out/main.js"},
	} {
		t.Run(tc.language, func(t *testing.T) {
			source, err := sourceRelativePathForLanguage(tc.language)
			if err != nil || source != tc.source {
				t.Fatalf("source=%q err=%v", source, err)
			}
			artifact, err := expectedArtifactRelPath(tc.language)
			if err != nil || artifact != tc.artifact {
				t.Fatalf("artifact=%q err=%v", artifact, err)
			}
			row := validEnvelopeMap()
			row["language"], row["toolchainProfile"], row["targetPlatform"] = tc.language, tc.profile, "linux/amd64"
			attrs := validAttrs(row["eventId"].(string))
			if _, err := parseAndValidateBuildCommand(mustJSON(t, row), attrs); err != nil {
				t.Fatal(err)
			}
			for _, bad := range []struct{ key, value string }{
				{"targetPlatform", "linux/arm64"},
				{"toolchainProfile", "linux-amd64-cpp-gcc14"},
				{"toolchainProfile", "linux-amd64-node24"},
				{"language", "cpp"},
				{"language", "js"},
				{"language", "ts"},
				{"language", "JavaScript"},
			} {
				previous := row[bad.key]
				row[bad.key] = bad.value
				if _, err := parseAndValidateBuildCommand(mustJSON(t, row), attrs); err == nil {
					t.Fatalf("accepted %s=%s", bad.key, bad.value)
				}
				row[bad.key] = previous
			}
			cfg := validTestConfig()
			cfg.profile, cfg.capability, cfg.workspaceQuotaBytes = tc.profile, tc.capability, build.NodeBuildMaxWorkspaceBytes
			if err := validateConfig(cfg); err != nil {
				t.Fatal(err)
			}
			cfg.workspaceQuotaBytes++
			if err := validateConfig(cfg); err == nil {
				t.Fatal("oversized Node quota accepted")
			}
			cfg.workspaceQuotaBytes--
			cfg.capability = "cpp.gcc14"
			if err := validateConfig(cfg); err == nil {
				t.Fatal("wrong Node capability accepted")
			}
			cfg.capability, cfg.profile = tc.capability, "cpp20"
			if err := validateConfig(cfg); err == nil {
				t.Fatal("Node capability accepted with unrelated profile")
			}
		})
	}
	for _, language := range []string{"js", "ts", "JavaScript", "TypeScript", " javascript "} {
		if _, err := sourceRelativePathForLanguage(language); err == nil {
			t.Fatalf("source alias accepted: %q", language)
		}
		if _, err := expectedArtifactRelPath(language); err == nil {
			t.Fatalf("artifact alias accepted: %q", language)
		}
	}
}

func TestSPV2NodeArtifactPaths(t *testing.T) {
	ws := t.TempDir()
	payload := []byte("console.log(42);\n")
	for _, language := range []string{"javascript", "typescript"} {
		path, err := expectedArtifactRelPath(language)
		if err != nil {
			t.Fatal(err)
		}
		full := filepath.Join(ws, path)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, payload, 0600); err != nil {
			t.Fatal(err)
		}
		f, size, digest, err := openSafeArtifactFile(ws, path, 1024)
		if err != nil {
			t.Fatal(err)
		}
		_ = f.Close()
		if size != int64(len(payload)) || len(digest) != 32 {
			t.Fatal("artifact size or digest invalid")
		}
		if err := os.Remove(full); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(t.TempDir(), "external.js"), full); err != nil {
			t.Fatal(err)
		}
		if f, _, _, err := openSafeArtifactFile(ws, path, 1024); err == nil {
			_ = f.Close()
			t.Fatal("symlink accepted")
		}
		if err := os.Remove(full); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Remove(filepath.Join(ws, "out")); err != nil {
		t.Fatal(err)
	}
	external := t.TempDir()
	if err := os.WriteFile(filepath.Join(external, "main.js"), payload, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(external, filepath.Join(ws, "out")); err != nil {
		t.Fatal(err)
	}
	if f, _, _, err := openSafeArtifactFile(ws, "out/main.js", 1024); err == nil {
		_ = f.Close()
		t.Fatal("symlink parent accepted")
	}
}
