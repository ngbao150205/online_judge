package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"kltn-worker/internal/build"
	"kltn-worker/internal/hostagent"
)

func main() {
	var (
		configPath     = flag.String("config", "/etc/judge/host-agent.json", "Path to root-owned Host Agent config JSON")
		containerdSock = flag.String("containerd-socket", "/run/containerd/containerd.sock", "containerd Unix socket path")
		namespace      = flag.String("containerd-namespace", "kltn-build", "containerd namespace")
		snapshotter    = flag.String("snapshotter", "overlayfs", "containerd snapshotter")
		runtimeClass   = flag.String("runtime", "", "containerd runtime name (optional)")
		imageRef       = flag.String("image", "", "Build toolchain OCI image reference")
		workspaceRoot  = flag.String("workspace-root", "/var/lib/judge/workspaces", "Trusted workspace root directory")
		memoryMiB      = flag.Uint64("memory-mib", 512, "Default container memory limit in MiB")
		pidsLimit      = flag.Int64("pids-limit", 128, "Default container PIDs limit")
	)
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	cfg, err := hostagent.LoadConfig(*configPath)
	if err != nil {
		log.Fatalf("load hostagent config: %v", err)
	}

	identity, err := hostagent.NewAgentIdentityFromHost(cfg.StableHostIdentity)
	if err != nil {
		log.Fatalf("init agent identity: %v", err)
	}

	runner, err := hostagent.NewBuildRunner(ctx, hostagent.BuildRunnerConfig{
		SocketPath:     *containerdSock,
		Namespace:      *namespace,
		Snapshotter:    *snapshotter,
		RuntimeClass:   *runtimeClass,
		ImageRef:       *imageRef,
		WorkspaceRoot:  *workspaceRoot,
		MemoryLimitMiB: *memoryMiB,
		PidsLimit:      *pidsLimit,
	})
	if err != nil {
		log.Fatalf("init build runner: %v", err)
	}

	resolve := makeWorkspaceInputResolver(*workspaceRoot)
	handler := hostagent.NewDefaultBuildHTTPHandler(runner, resolve)

	log.Printf("host-agent listening on %s (host=%s, containerd=%s, ns=%s)",
		cfg.SocketPath, identity.StableHostIdentity(), *containerdSock, *namespace)

	if err := hostagent.Serve(ctx, cfg, identity, handler); err != nil && !errors.Is(err, context.Canceled) {
		log.Fatalf("host-agent serve failed: %v", err)
	}
}

func makeWorkspaceInputResolver(workspaceRoot string) hostagent.BuildInputResolver {
	cleanRoot := filepath.Clean(workspaceRoot)
	return func(_ context.Context, _ hostagent.AuthenticatedPeer, _ hostagent.RequestEnvelope, req hostagent.RunBuildRequest) (build.Input, error) {
		gen, err := strconv.ParseUint(req.Generation, 10, 64)
		if err != nil {
			return build.Input{}, fmt.Errorf("%w: invalid generation", hostagent.ErrProtocolRequest)
		}

		wsDir := filepath.Join(cleanRoot, filepath.Clean(req.WorkspaceID))
		if !strings.HasPrefix(wsDir, cleanRoot+string(filepath.Separator)) {
			return build.Input{}, fmt.Errorf("%w: invalid workspaceId", hostagent.ErrProtocolRequest)
		}

		srcPath := filepath.Join(wsDir, filepath.Clean(req.SourceRelativePath))
		if !strings.HasPrefix(srcPath, wsDir+string(filepath.Separator)) {
			return build.Input{}, fmt.Errorf("%w: invalid sourceRelativePath", hostagent.ErrProtocolRequest)
		}

		srcBytes, err := os.ReadFile(srcPath)
		if err != nil {
			return build.Input{}, fmt.Errorf("read source: %w", err)
		}

		expectedHex := strings.ToLower(strings.TrimSpace(req.SourceSHA256))
		sum := sha256.Sum256(srcBytes)
		if hex.EncodeToString(sum[:]) != expectedHex {
			return build.Input{}, fmt.Errorf("%w: source SHA-256 mismatch", hostagent.ErrProtocolRequest)
		}

		return build.Input{
			ExecutionID:    req.ExecutionID,
			BuildAttemptID: req.BuildAttemptID,
			Generation:     gen,
			Profile:        req.ToolchainProfile,
			PolicyVersion:  req.ResourcePolicyID,
			Source:         srcBytes,
			SourceSHA256:   sum,
		}, nil
	}
}
