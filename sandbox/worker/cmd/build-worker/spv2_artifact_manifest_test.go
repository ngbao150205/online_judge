package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	workerv1 "kltn-worker/gen/judge/worker/v1"
)

func TestSPV2TypedArtifactManifest(t *testing.T) {
	for _, tc := range []struct {
		language, profile, platform, abi, artifactType, path string
	}{
		{"c", "linux-amd64-c-gcc14", "linux/amd64", "gcc-14-linux-amd64", "elf_binary", "solution"},
		{"cpp", "linux-amd64-cpp-gcc14", "linux/amd64", "gcc-14-linux-amd64", "elf_binary", "solution"},
		{"cpp", "linux-arm64-cpp-gcc14", "linux/arm64", "gcc-14-linux-arm64", "elf_binary", "solution"},
		{"python", "linux-amd64-python312", "linux/amd64", "python-3.12-linux-amd64", "python_bundle", "main.py"},
		{"javascript", "linux-amd64-node24-js", "linux/amd64", "node-24-linux-amd64", "node_bundle", "main.js"},
		{"typescript", "linux-amd64-node24-ts59", "linux/amd64", "node-24-linux-amd64", "node_bundle", "out/main.js"},
		{"java", "linux-amd64-java-openjdk21", "linux/amd64", "openjdk-21-linux-amd64", "jvm_jar", "solution.jar"},
		{"java", "linux-arm64-java-openjdk21", "linux/arm64", "openjdk-21-linux-arm64", "jvm_jar", "solution.jar"},
		{"go", "linux-amd64-go", "linux/amd64", "go-linux-amd64", "elf_binary", "solution"},
		{"go", "linux-arm64-go", "linux/arm64", "go-linux-arm64", "elf_binary", "solution"},
	} {
		t.Run(tc.language+"/"+tc.platform, func(t *testing.T) {
			ws := t.TempDir()
			full := filepath.Join(ws, tc.path)
			payload := []byte("fixture artifact bytes")
			if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(full, payload, 0600); err != nil {
				t.Fatal(err)
			}
			digest := "sha256:" + strings.Repeat("a", 64)
			cfg := immutableBuildConfig{
				ExecutionID: "execution", BuildJobID: "job", BuildAttemptID: "attempt",
				FencingGeneration: "1", Language: tc.language, TargetProfile: tc.profile,
				Artifact: immutableBuildArtifactConfig{
					ArtifactID: "artifact", Version: 1, ObjectKey: "payload", ManifestKey: "manifest",
					Platform: tc.platform, ABIProfile: tc.abi, ToolchainDigest: digest, RuntimeDigest: digest,
				},
			}
			type put struct {
				path string
				body []byte
			}
			uploads := make(chan put, 2)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPut || r.Header.Get("If-None-Match") != "*" {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				body, err := io.ReadAll(r.Body)
				if err != nil {
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				select {
				case uploads <- put{r.URL.Path, body}:
					w.WriteHeader(http.StatusOK)
				default:
					w.WriteHeader(http.StatusConflict)
				}
			}))
			defer server.Close()
			target := &workerv1.ArtifactUploadTarget{
				ObjectKey: "payload", ManifestKey: "manifest", ObjectPutUrl: server.URL + "/payload",
				ManifestPutUrl: server.URL + "/manifest", MaxArtifactBytes: 4096, ConditionalWrite: true,
			}
			got, size, err := uploadArtifactAndManifest(context.Background(), ws, cfg, target, "event")
			if err != nil {
				t.Fatal(err)
			}
			sum := sha256.Sum256(payload)
			if size != uint64(len(payload)) || hex.EncodeToString(got) != hex.EncodeToString(sum[:]) {
				t.Fatal("payload mismatch")
			}
			if len(uploads) != 2 {
				t.Fatalf("expected two PUTs, got %d", len(uploads))
			}
			first, second := <-uploads, <-uploads
			if first.path != "/payload" || string(first.body) != string(payload) || second.path != "/manifest" {
				t.Fatal("payload-before-manifest order not preserved")
			}
			var manifest map[string]any
			if err := json.Unmarshal(second.body, &manifest); err != nil {
				t.Fatal(err)
			}
			if manifest["schemaVersion"] != float64(2) || manifest["artifact_type"] != tc.artifactType ||
				manifest["language"] != tc.language || manifest["platform"] != tc.platform ||
				manifest["abiProfile"] != tc.abi || manifest["checksumSha256"] != hex.EncodeToString(sum[:]) {
				t.Fatalf("unexpected artifact manifest: %v", manifest)
			}
			cfg.Artifact.ABIProfile = "wrong-abi"
			if _, _, err := uploadArtifactAndManifest(context.Background(), ws, cfg, target, "event"); err == nil {
				t.Fatal("wrong ABI accepted")
			}
			if len(uploads) != 0 {
				t.Fatal("wrong ABI caused an upload")
			}
		})
	}
}
