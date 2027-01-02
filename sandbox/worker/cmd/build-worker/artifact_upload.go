package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	workerv1 "kltn-worker/gen/judge/worker/v1"
	"kltn-worker/internal/build"
)

const defaultMaxArtifactBytes int64 = 64 * 1024 * 1024

type immutableBuildArtifactConfig struct {
	ArtifactID      string `json:"artifactId"`
	Version         int    `json:"version"`
	ObjectKey       string `json:"objectKey"`
	ManifestKey     string `json:"manifestKey"`
	Platform        string `json:"platform"`
	ABIProfile      string `json:"abiProfile"`
	ToolchainDigest string `json:"toolchainDigest"`
	RuntimeDigest   string `json:"runtimeDigest"`
}

type immutableBuildConfig struct {
	SchemaVersion     int                          `json:"schemaVersion"`
	ExecutionID       string                       `json:"executionId"`
	BuildJobID        string                       `json:"buildJobId"`
	BuildAttemptID    string                       `json:"buildAttemptId"`
	FencingGeneration string                       `json:"fencingGeneration"`
	Language          string                       `json:"language"`
	TargetProfile     string                       `json:"targetProfile"`
	Artifact          immutableBuildArtifactConfig `json:"artifact"`
}

type artifactManifest struct {
	SchemaVersion     int    `json:"schemaVersion"`
	ArtifactType      string `json:"artifact_type"`
	ExecutionID       string `json:"executionId"`
	BuildJobID        string `json:"buildJobId"`
	BuildAttemptID    string `json:"buildAttemptId"`
	FencingGeneration string `json:"fencingGeneration"`
	ArtifactID        string `json:"artifactId"`
	ArtifactVersion   int    `json:"artifactVersion"`
	ObjectKey         string `json:"objectKey"`
	Language          string `json:"language"`
	Platform          string `json:"platform"`
	ABIProfile        string `json:"abiProfile"`
	ToolchainDigest   string `json:"toolchainDigest"`
	RuntimeDigest     string `json:"runtimeDigest"`
	ChecksumSHA256    string `json:"checksumSha256"`
	SizeBytes         int64  `json:"sizeBytes"`
	CompletionEventID string `json:"completionEventId"`
}

func parseImmutableBuildConfig(raw []byte) (immutableBuildConfig, error) {
	var cfg immutableBuildConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return immutableBuildConfig{}, fmt.Errorf("parse immutable_config: %w", err)
	}
	if cfg.Artifact.ArtifactID == "" || cfg.Artifact.ObjectKey == "" || cfg.Artifact.ManifestKey == "" || cfg.Artifact.Version <= 0 {
		return immutableBuildConfig{}, errors.New("immutable_config omitted required artifact metadata")
	}
	return cfg, nil
}

func expectedArtifactRelPath(language string) (string, error) {
	if contract, ok := build.NodeContractForLanguage(language); ok {
		return contract.ArtifactPath, nil
	}
	if contract, ok := build.JavaOrGoContractForLanguage(language); ok {
		return contract.ArtifactPath, nil
	}
	switch strings.ToLower(strings.TrimSpace(language)) {
	case "cpp", "c":
		return "solution", nil
	case "python":
		return "main.py", nil
	default:
		return "", fmt.Errorf("unsupported build language %q for artifact path", language)
	}
}

// Artifact type comes from the immutable language/profile, not from a file extension.
func expectedArtifactType(cfg immutableBuildConfig) (string, error) {
	if contract, ok := build.NodeContractForLanguage(cfg.Language); ok {
		if cfg.TargetProfile == contract.Profile && cfg.Artifact.Platform == "linux/amd64" && cfg.Artifact.ABIProfile == "node-24-linux-amd64" {
			return "node_bundle", nil
		}
		return "", errors.New("Node artifact identity mismatch")
	}
	if contract, ok := build.JavaOrGoContractForPlatform(cfg.Language, cfg.Artifact.Platform); ok {
		if cfg.TargetProfile == contract.Profile && cfg.Artifact.ABIProfile == contract.ABIProfile {
			return contract.ArtifactType, nil
		}
		return "", fmt.Errorf("%s artifact identity mismatch", contract.Language)
	}
	if _, ok := build.JavaOrGoContractForLanguage(cfg.Language); ok {
		return "", errors.New("unsupported artifact platform")
	}
	arch := strings.TrimPrefix(cfg.Artifact.Platform, "linux/")
	if cfg.Artifact.Platform != "linux/amd64" && cfg.Artifact.Platform != "linux/arm64" {
		return "", errors.New("unsupported artifact platform")
	}
	switch cfg.Language {
	case "c", "cpp":
		if cfg.Language == "c" && arch != "amd64" {
			break
		}
		if cfg.TargetProfile == "linux-"+arch+"-"+cfg.Language+"-gcc14" && cfg.Artifact.ABIProfile == "gcc-14-linux-"+arch {
			return "elf_binary", nil
		}
	case "python":
		if cfg.TargetProfile == "linux-"+arch+"-python312" && cfg.Artifact.ABIProfile == "python-3.12-linux-"+arch {
			return "python_bundle", nil
		}
	}
	return "", errors.New("unsupported artifact language/profile/ABI")
}

func openSafeArtifactFile(workspaceDir, relPath string, maxBytes int64) (*os.File, int64, []byte, error) {
	if !filepath.IsAbs(workspaceDir) || filepath.Clean(workspaceDir) != workspaceDir {
		return nil, 0, nil, errors.New("workspace path from host agent must be absolute and clean")
	}
	if relPath == "" || strings.HasPrefix(relPath, "/") || strings.ContainsAny(relPath, "\\\x00\r\n") {
		return nil, 0, nil, errors.New("invalid artifact relative path")
	}
	cleanRel := filepath.Clean(filepath.FromSlash(relPath))
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		return nil, 0, nil, errors.New("artifact relative path escapes workspace")
	}
	rootInfo, err := os.Lstat(workspaceDir)
	if err != nil || !rootInfo.IsDir() || rootInfo.Mode()&os.ModeSymlink != 0 {
		return nil, 0, nil, fmt.Errorf("workspace directory invalid or symlink: %s", workspaceDir)
	}
	if parentRel := filepath.Dir(cleanRel); parentRel != "." {
		cur := workspaceDir
		for _, seg := range strings.Split(parentRel, string(filepath.Separator)) {
			cur = filepath.Join(cur, seg)
			segInfo, statErr := os.Lstat(cur)
			if statErr != nil || !segInfo.IsDir() || segInfo.Mode()&os.ModeSymlink != 0 {
				return nil, 0, nil, fmt.Errorf("artifact parent directory invalid or symlink: %s", cur)
			}
		}
	}
	fullPath := filepath.Join(workspaceDir, cleanRel)
	relCheck, err := filepath.Rel(workspaceDir, fullPath)
	if err != nil || relCheck != cleanRel {
		return nil, 0, nil, errors.New("artifact path escaped workspace root")
	}
	linkInfo, err := os.Lstat(fullPath)
	if err != nil {
		return nil, 0, nil, fmt.Errorf("stat artifact file: %w", err)
	}
	if linkInfo.Mode()&os.ModeSymlink != 0 || !linkInfo.Mode().IsRegular() {
		return nil, 0, nil, errors.New("artifact path is symlink or not a regular file")
	}
	if maxBytes <= 0 {
		maxBytes = defaultMaxArtifactBytes
	}
	f, err := os.Open(fullPath)
	if err != nil {
		return nil, 0, nil, fmt.Errorf("open artifact file: %w", err)
	}
	ok := false
	defer func() {
		if !ok {
			_ = f.Close()
		}
	}()
	fInfo, err := f.Stat()
	if err != nil || !os.SameFile(linkInfo, fInfo) || !fInfo.Mode().IsRegular() {
		return nil, 0, nil, errors.New("artifact file changed or is not regular")
	}
	size := fInfo.Size()
	if size <= 0 || size > maxBytes {
		return nil, 0, nil, fmt.Errorf("artifact size %d out of bounds (1..%d)", size, maxBytes)
	}
	hasher := sha256.New()
	copied, err := io.Copy(hasher, io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, 0, nil, fmt.Errorf("hash artifact file: %w", err)
	}
	if copied != size || copied > maxBytes {
		return nil, 0, nil, fmt.Errorf("artifact size changed while hashing: got %d, want %d", copied, size)
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, 0, nil, fmt.Errorf("rewind artifact file: %w", err)
	}
	ok = true
	return f, size, hasher.Sum(nil), nil
}

func putPresignedObject(
	ctx context.Context,
	httpClient *http.Client,
	putURL string,
	contentType string,
	conditionalWrite bool,
	body io.Reader,
	contentLength int64,
) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, putURL, body)
	if err != nil {
		return fmt.Errorf("build PUT request: %w", err)
	}
	req.ContentLength = contentLength
	req.Header.Set("Content-Type", contentType)
	if conditionalWrite {
		req.Header.Set("If-None-Match", "*")
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("upload PUT request: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("upload PUT failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snippet)))
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return nil
}

func uploadArtifactAndManifest(
	ctx context.Context,
	workspaceDir string,
	cfg immutableBuildConfig,
	target *workerv1.ArtifactUploadTarget,
	completionEventID string,
) ([]byte, uint64, error) {
	if target == nil || strings.TrimSpace(target.GetObjectPutUrl()) == "" || strings.TrimSpace(target.GetManifestPutUrl()) == "" {
		return nil, 0, errors.New("artifact upload target omitted presigned URLs")
	}
	if target.GetObjectKey() != cfg.Artifact.ObjectKey || target.GetManifestKey() != cfg.Artifact.ManifestKey {
		return nil, 0, errors.New("artifact upload target keys mismatch immutable_config")
	}
	if !build.ValidateNodeWorkerIdentity(cfg.Language, cfg.TargetProfile, cfg.Artifact.Platform) {
		return nil, 0, errors.New("Node artifact identity mismatch")
	}
	artifactType, err := expectedArtifactType(cfg)
	if err != nil {
		return nil, 0, err
	}
	relPath, err := expectedArtifactRelPath(cfg.Language)
	if err != nil {
		return nil, 0, err
	}
	maxBytes := int64(target.GetMaxArtifactBytes())
	if maxBytes <= 0 {
		maxBytes = defaultMaxArtifactBytes
	}
	f, size, shaSum, err := openSafeArtifactFile(workspaceDir, relPath, maxBytes)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()

	manifest := artifactManifest{
		SchemaVersion:     2,
		ArtifactType:      artifactType,
		ExecutionID:       cfg.ExecutionID,
		BuildJobID:        cfg.BuildJobID,
		BuildAttemptID:    cfg.BuildAttemptID,
		FencingGeneration: cfg.FencingGeneration,
		ArtifactID:        cfg.Artifact.ArtifactID,
		ArtifactVersion:   cfg.Artifact.Version,
		ObjectKey:         cfg.Artifact.ObjectKey,
		Language:          cfg.Language,
		Platform:          cfg.Artifact.Platform,
		ABIProfile:        cfg.Artifact.ABIProfile,
		ToolchainDigest:   cfg.Artifact.ToolchainDigest,
		RuntimeDigest:     cfg.Artifact.RuntimeDigest,
		ChecksumSHA256:    hex.EncodeToString(shaSum),
		SizeBytes:         size,
		CompletionEventID: completionEventID,
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		return nil, 0, fmt.Errorf("marshal artifact manifest: %w", err)
	}

	httpClient := &http.Client{Timeout: 60 * time.Second}
	if err := putPresignedObject(
		ctx,
		httpClient,
		target.GetObjectPutUrl(),
		"application/octet-stream",
		target.GetConditionalWrite(),
		f,
		size,
	); err != nil {
		return nil, 0, fmt.Errorf("upload payload object: %w", err)
	}
	if err := putPresignedObject(
		ctx,
		httpClient,
		target.GetManifestPutUrl(),
		"application/json",
		target.GetConditionalWrite(),
		bytes.NewReader(manifestBytes),
		int64(len(manifestBytes)),
	); err != nil {
		return nil, 0, fmt.Errorf("upload manifest object: %w", err)
	}
	return shaSum, uint64(size), nil
}

func mapHostBuildStatus(resStatus, failureCode string) (workerv1.BuildResultStatus, string) {
	s := strings.ToUpper(strings.TrimSpace(resStatus))
	fc := strings.ToUpper(strings.TrimSpace(failureCode))
	switch {
	case s == "SUCCEEDED":
		return workerv1.BuildResultStatus_BUILD_RESULT_SUCCEEDED, ""
	case s == "COMPILE_ERROR" || fc == "COMPILE_ERROR":
		if fc == "" {
			fc = "COMPILE_ERROR"
		}
		return workerv1.BuildResultStatus_BUILD_RESULT_COMPILE_ERROR, fc
	case strings.Contains(s, "TIMEOUT") || strings.Contains(fc, "TIMEOUT"):
		if fc == "" {
			fc = "BUILD_TIMEOUT"
		}
		return workerv1.BuildResultStatus_BUILD_RESULT_TIMEOUT, fc
	case s == "CONFIGURATION_ERROR" || fc == "CONFIGURATION_ERROR":
		if fc == "" {
			fc = "CONFIGURATION_ERROR"
		}
		return workerv1.BuildResultStatus_BUILD_RESULT_CONFIGURATION_ERROR, fc
	default:
		if fc == "" {
			if s != "" {
				fc = s
			} else {
				fc = "SYSTEM_ERROR"
			}
		}
		return workerv1.BuildResultStatus_BUILD_RESULT_SYSTEM_ERROR, fc
	}
}

func truncateDiagnostics(msg string, max int) string {
	if len(msg) <= max {
		return msg
	}
	return msg[:max]
}
