package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"kltn-worker/internal/build"
	"kltn-worker/internal/hostagent"
)

func main() {
	var (
		configPath           = flag.String("config", "/etc/judge/host-agent.json", "Path to root-owned Host Agent config JSON")
		containerdSock       = flag.String("containerd-socket", "/run/containerd/containerd.sock", "containerd Unix socket path")
		namespace            = flag.String("containerd-namespace", "kltn-build", "containerd namespace")
		snapshotter          = flag.String("snapshotter", "overlayfs", "containerd snapshotter")
		runtimeClass         = flag.String("runtime", "", "containerd runtime name (optional)")
		cppImageReference    = flag.String("cpp-image-reference", "", "Pinned GCC 14 OCI image reference ending in @sha256:<digest>")
		pythonImageReference = flag.String("python-image-reference", "", "Pinned Python 3.12 OCI image reference ending in @sha256:<digest>")
		nodeImageReference   = flag.String("node-image-reference", "", "Optional pinned Node 24 / TypeScript 5.9.3 AMD64 toolchain image")
		javaImageReference   = flag.String("java-image-reference", "", "Optional pinned OpenJDK 21 toolchain image")
		goImageReference     = flag.String("go-image-reference", "", "Optional pinned Go static toolchain image")
		workspaceRoot        = flag.String("workspace-root", "/var/lib/judge/workspaces", "Trusted workspace root directory (used when Btrfs flags are unset)")
		workerScratchPrefix  = flag.String("worker-scratch-prefix", "", "Worker-visible workspace prefix returned in AcquireWorkspace")
		workspaceGID         = flag.Int("workspace-gid", 0, "Numeric GID (e.g. judge-build) for chmod 02770 staging access; 0 keeps 0700 (incompatible with Btrfs flags)")
		btrfsWorkerRoot      = flag.String("btrfs-worker-root", "", "Btrfs workspace root visible to Host Agent (enables hard qgroup quotas)")
		btrfsDaemonRoot      = flag.String("btrfs-daemon-root", "", "Btrfs workspace root visible to containerd (defaults to --btrfs-worker-root)")
		btrfsMetadataRoot    = flag.String("btrfs-metadata-root", "", "Root-owned 0700 directory for Btrfs scratch ownership metadata")
		btrfsExecutable      = flag.String("btrfs-executable", "/usr/bin/btrfs", "Path to btrfs CLI binary")
		btrfsCommandTimeout  = flag.Duration("btrfs-command-timeout", 15*time.Second, "Timeout for individual btrfs CLI commands")
		maxWallTime          = flag.Duration("max-wall-time", 2*time.Minute, "Maximum wall time allowed per build run and toolchain profile")
		memoryMiB            = flag.Uint64("memory-mib", 512, "Maximum build memory in MiB (swap is disabled)")
		pidsLimit            = flag.Int64("pids-limit", 128, "Maximum build container PIDs")
		cpuQuotaMilli        = flag.Uint64("cpu-quota-milli", 1000, "Maximum CPU quota in millicores")
		cpuTimeLimitMs       = flag.Uint64("cpu-time-limit-ms", 120000, "Maximum cumulative cgroup CPU time per build in milliseconds")
		diskLimitMiB         = flag.Uint64("disk-limit-mib", 1024, "Maximum Btrfs scratch quota per build in MiB")
		outputLimitBytes     = flag.Uint64("output-limit-bytes", 1<<20, "Maximum combined stdout and stderr bytes per build")
		artifactLimitBytes   = flag.Uint64("artifact-limit-bytes", 16<<20, "Maximum staged artifact size per build")
		requireScratchQuota  = flag.Bool("require-scratch-quota", true, "Fail closed unless every build workspace has a verified Btrfs qgroup quota")
		backendURL           = flag.String("backend-url", "", "Optional Backend Host Agent mTLS HTTPS base URL (enables authorization, launch grants, heartbeat, and command loop)")
		permitV2KeysFile     = flag.String("permit-v2-keys-file", "", "Path to Backend formatVersion=2 JHLP/2 verification key ring JSON (required with --backend-url)")
		resourcePolicyID     = flag.String("resource-policy-id", "", "Registered resourcePolicyId for Backend workspace authorization (required with --backend-url)")
		policyDigest         = flag.String("policy-digest", "", "Registered 64-hex lowercase policyDigest for Backend workspace authorization (required with --backend-url)")
		expectedFencingEpoch = flag.String("expected-fencing-epoch", "0", "Expected Backend fencingEpoch for Activate")
		reconciliationReady  = flag.Bool("reconciliation-ready", true, "Set true only when local reconciliation allows Backend activation")
		backendTimeout       = flag.Duration("backend-timeout", 15*time.Second, "Timeout for Backend Host Agent mTLS requests")
		heartbeatInterval    = flag.Duration("heartbeat-interval", 10*time.Second, "Interval between Backend Host Agent heartbeats")
		commandPollInterval  = flag.Duration("command-poll-interval", 2*time.Second, "Interval between Backend CANCEL_BUILD polls")
		journalPath          = flag.String("journal-path", "", "Path to SQLite journal file in a 0700 directory (required with --backend-url)")
	)
	flag.Parse()

	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancelRun := context.WithCancel(sigCtx)
	defer cancelRun()

	cfg, err := hostagent.LoadConfig(*configPath)
	if err != nil {
		log.Fatalf("load hostagent config: %v", err)
	}

	identity, err := hostagent.NewAgentIdentityFromHost(cfg.StableHostIdentity)
	if err != nil {
		log.Fatalf("init agent identity: %v", err)
	}

	trimmedBtrfsWorker := strings.TrimSpace(*btrfsWorkerRoot)
	trimmedBtrfsMeta := strings.TrimSpace(*btrfsMetadataRoot)
	trimmedBtrfsDaemon := strings.TrimSpace(*btrfsDaemonRoot)
	useBtrfs := trimmedBtrfsWorker != "" || trimmedBtrfsMeta != "" || trimmedBtrfsDaemon != ""

	var (
		cleanWorkspaceRoot string
		scratchPrefix      string
		scratchProvider    build.ScratchWorkspaceProvider
	)
	if useBtrfs {
		if trimmedBtrfsWorker == "" || trimmedBtrfsMeta == "" {
			log.Fatalf("--btrfs-worker-root and --btrfs-metadata-root must both be specified to enable Btrfs quotas")
		}
		if *workspaceGID != 0 {
			log.Fatalf("--workspace-gid cannot be combined with Btrfs flags (Btrfs subvolumes enforce 0700 owned by peer uid:gid)")
		}
		if trimmedBtrfsDaemon == "" {
			trimmedBtrfsDaemon = trimmedBtrfsWorker
		}
		cleanWorkspaceRoot = filepath.Clean(trimmedBtrfsDaemon)
		scratchPrefix = strings.TrimSpace(*workerScratchPrefix)
		scratchProvider = &build.BtrfsScratchWorkspaceProvider{
			Config: build.BtrfsScratchConfig{
				WorkerRoot:      filepath.Clean(trimmedBtrfsWorker),
				DaemonRoot:      cleanWorkspaceRoot,
				MetadataRoot:    filepath.Clean(trimmedBtrfsMeta),
				BtrfsExecutable: strings.TrimSpace(*btrfsExecutable),
				CommandTimeout:  *btrfsCommandTimeout,
			},
		}
	} else {
		cleanWorkspaceRoot = filepath.Clean(*workspaceRoot)
		scratchPrefix = strings.TrimSpace(*workerScratchPrefix)
		if scratchPrefix == "" {
			scratchPrefix = cleanWorkspaceRoot
		}
	}

	if *requireScratchQuota && !useBtrfs {
		log.Fatalf("build execution requires Btrfs scratch quotas; configure --btrfs-worker-root and --btrfs-metadata-root or explicitly disable --require-scratch-quota for development")
	}
	if *maxWallTime <= 0 || maxWallTime.Milliseconds() <= 0 || *memoryMiB == 0 || *pidsLimit <= 0 || *cpuQuotaMilli == 0 ||
		*cpuTimeLimitMs == 0 || *diskLimitMiB == 0 || *outputLimitBytes == 0 || *artifactLimitBytes == 0 {
		log.Fatalf("build resource policy values must all be positive")
	}
	cppImage := strings.TrimSpace(*cppImageReference)
	pythonImage := strings.TrimSpace(*pythonImageReference)
	cppDigest, err := build.PinnedImageDigest(cppImage)
	if err != nil {
		log.Fatalf("invalid --cpp-image-reference: %v", err)
	}
	pythonDigest, err := build.PinnedImageDigest(pythonImage)
	if err != nil {
		log.Fatalf("invalid --python-image-reference: %v", err)
	}
	resourcePolicy := build.ResourcePolicy{
		WallTimeLimitMs: uint64(maxWallTime.Milliseconds()), MemoryLimitMiB: *memoryMiB,
		MemorySwapLimitMiB: *memoryMiB, CPUQuotaMilli: *cpuQuotaMilli,
		CPUTimeLimitMs: *cpuTimeLimitMs, DiskLimitMiB: *diskLimitMiB,
		PIDsLimit: uint64(*pidsLimit), OutputLimitBytes: *outputLimitBytes,
		ArtifactLimitBytes: *artifactLimitBytes,
	}
	profiles := build.BuiltinToolchainProfiles(
		cppImage, cppDigest, pythonImage, pythonDigest, resourcePolicy,
	)
	nodeProfiles, err := configuredNodeProfiles(*nodeImageReference, resourcePolicy)
	if err != nil {
		log.Fatalf("invalid --node-image-reference: %v", err)
	}
	profiles = append(profiles, nodeProfiles...)
	javaProfiles, err := configuredJavaProfiles(*javaImageReference, resourcePolicy)
	if err != nil {
		log.Fatalf("invalid --java-image-reference: %v", err)
	}
	profiles = append(profiles, javaProfiles...)
	goProfiles, err := configuredGoProfiles(*goImageReference, resourcePolicy)
	if err != nil {
		log.Fatalf("invalid --go-image-reference: %v", err)
	}
	profiles = append(profiles, goProfiles...)
	runner, err := hostagent.NewBuildRunner(ctx, hostagent.BuildRunnerConfig{
		SocketPath: *containerdSock, Namespace: *namespace, Snapshotter: *snapshotter,
		RuntimeClass: *runtimeClass, WorkspaceRoot: cleanWorkspaceRoot,
		RequireScratchQuota: *requireScratchQuota, ToolchainProfiles: profiles,
		HostMaxResources: resourcePolicy,
	})
	if err != nil {
		log.Fatalf("init build runner: %v", err)
	}

	sessionCfg := hostagent.BuildSessionConfig{
		WorkspaceRoot:        cleanWorkspaceRoot,
		WorkerScratchPrefix:  scratchPrefix,
		WorkspaceGID:         *workspaceGID,
		Runner:               runner,
		ResolveWithWorkspace: makeWorkspaceInputResolver(),
		ScratchProvider:      scratchProvider,
		MaxWallTime:          *maxWallTime,
	}

	var journal *hostagent.Journal
	trimmedJournalPath := strings.TrimSpace(*journalPath)
	trimmedBackendURL := strings.TrimSpace(*backendURL)
	if trimmedBackendURL != "" && trimmedJournalPath == "" {
		log.Fatalf("--backend-url requires --journal-path for durable journal and fail-closed startup reconciliation")
	}
	if trimmedJournalPath != "" {
		journal, err = hostagent.OpenJournal(ctx, hostagent.JournalConfig{
			Path:               trimmedJournalPath,
			StableHostIdentity: identity.StableHostIdentity(),
		})
		if err != nil {
			log.Fatalf("open hostagent journal: %v", err)
		}
		recCtx, recCancel := context.WithTimeout(ctx, 60*time.Second)
		pending, recErr := hostagent.ReconcileStartup(recCtx, journal, hostagent.ReconcileConfig{
			ContainerCleaner: runner,
			ScratchProvider:  scratchProvider,
		})
		recCancel()
		if recErr != nil {
			log.Printf("startup reconciliation incomplete (ws=%d runs=%d cmds=%d): %v",
				len(pending.Workspaces), len(pending.Runs), len(pending.Commands), recErr)
			if trimmedBackendURL != "" {
				_ = journal.Close()
				log.Fatalf("refusing backend activation while startup reconciliation is pending")
			}
		} else if len(pending.Commands) > 0 {
			log.Printf("startup reconciliation ready for local resources; resuming %d pending command settlement(s)", len(pending.Commands))
		}
		sessionCfg.Journal = journal
	}

	var lifecycle *hostagent.ControlLifecycle
	if trimmedBackendURL != "" {
		if strings.TrimSpace(*permitV2KeysFile) == "" || strings.TrimSpace(*resourcePolicyID) == "" || strings.TrimSpace(*policyDigest) == "" {
			_ = journal.Close()
			log.Fatalf("--backend-url requires --permit-v2-keys-file, --resource-policy-id, and --policy-digest")
		}
		keys, err := hostagent.LoadPermitV2KeysFile(*permitV2KeysFile)
		if err != nil {
			log.Fatalf("load permit-v2 keys: %v", err)
		}
		backendClient, err := hostagent.NewBackendControlClient(trimmedBackendURL, cfg.BackendTLS, identity, *backendTimeout)
		if err != nil {
			log.Fatalf("init backend control client: %v", err)
		}
		if err := backendClient.SetPermitV2VerificationKeys(keys); err != nil {
			log.Fatalf("configure permit-v2 keys: %v", err)
		}
		lifecycle, err = hostagent.NewControlLifecycle(hostagent.ControlLifecycleConfig{
			Client:               backendClient,
			Identity:             identity,
			ExpectedFencingEpoch: *expectedFencingEpoch,
			ReconciliationReady:  *reconciliationReady,
			HeartbeatInterval:    *heartbeatInterval,
			CommandPollInterval:  *commandPollInterval,
			Journal:              journal,
		})
		if err != nil {
			log.Fatalf("init control lifecycle: %v", err)
		}
		sessionCfg.BackendAuth = backendClient
		sessionCfg.FencingEpoch = lifecycle.FencingEpoch
		sessionCfg.ResourcePolicyID = strings.TrimSpace(*resourcePolicyID)
		sessionCfg.PolicyDigest = strings.TrimSpace(*policyDigest)
	}

	store, err := hostagent.NewBuildSessionStore(sessionCfg)
	if err != nil {
		log.Fatalf("init build session store: %v", err)
	}

	var lifecycleDone chan struct{}
	if lifecycle != nil {
		epoch, err := lifecycle.Bootstrap(ctx)
		if err != nil {
			log.Fatalf("bootstrap backend control lifecycle: %v", err)
		}
		log.Printf("host-agent activated with backend (url=%s, instance=%s, epoch=%s)",
			trimmedBackendURL, identity.InstanceIdentity(), epoch)
		lifecycleDone = make(chan struct{})
		cancelHandler := hostagent.NewCancelBuildCommandHandler(store)
		go func() {
			defer close(lifecycleDone)
			_ = lifecycle.Run(
				ctx,
				cancelHandler,
				func(err error) { log.Printf("host-agent control loop error: %v", err) },
				func(err error) {
					log.Printf("host-agent control loop fatal error (shutting down): %v", err)
					cancelRun()
				},
			)
		}()
	}

	handler := hostagent.NewSessionBuildHTTPHandler(store)
	log.Printf("host-agent listening on %s (host=%s, backend=%t, btrfs=%t, workspaceRoot=%s, scratchPrefix=%s, workspaceGID=%d, containerd=%s, ns=%s)",
		cfg.SocketPath, identity.StableHostIdentity(), lifecycle != nil, useBtrfs, cleanWorkspaceRoot, scratchPrefix, *workspaceGID, *containerdSock, *namespace)

	serveErr := hostagent.Serve(ctx, cfg, identity, handler)
	cancelRun()
	if lifecycleDone != nil {
		<-lifecycleDone
	}
	if journal != nil {
		if closeErr := journal.Close(); closeErr != nil {
			log.Printf("close journal error: %v", closeErr)
		}
	}
	if serveErr != nil && !errors.Is(serveErr, context.Canceled) {
		log.Fatalf("host-agent serve failed: %v", serveErr)
	}
}

func makeWorkspaceInputResolver() hostagent.BuildInputWithWorkspaceResolver {
	return func(_ context.Context, _ hostagent.AuthenticatedPeer, _ hostagent.RequestEnvelope, req hostagent.RunBuildRequest, hostWorkspacePath string) (build.Input, error) {
		if req.BuildInputVersion != hostagent.RunBuildInputContractVersion {
			return build.Input{}, fmt.Errorf("%w: unsupported build input contract version", hostagent.ErrProtocolRequest)
		}
		gen, err := strconv.ParseUint(req.Generation, 10, 64)
		if err != nil || gen == 0 {
			return build.Input{}, fmt.Errorf("%w: invalid generation", hostagent.ErrProtocolRequest)
		}
		if req.BuildJobID == "" || req.Language == "" || len(req.ImmutableConfig) == 0 ||
			len(req.ImmutableConfig) > hostagent.MaxImmutableConfigBytes {
			return build.Input{}, fmt.Errorf("%w: incomplete immutable build input", hostagent.ErrProtocolRequest)
		}
		expectedSourcePath, err := sourceRelativePathForLanguage(req.Language)
		if err != nil || req.SourceRelativePath != expectedSourcePath {
			return build.Input{}, fmt.Errorf("%w: source path does not match build language", hostagent.ErrProtocolRequest)
		}
		srcBytes, err := readSourceNoFollowAt(hostWorkspacePath, req.SourceRelativePath, 64<<10)
		if err != nil {
			return build.Input{}, err
		}
		expectedDigest, err := hex.DecodeString(strings.TrimSpace(req.SourceSHA256))
		if err != nil || len(expectedDigest) != sha256.Size {
			return build.Input{}, fmt.Errorf("%w: invalid source SHA-256", hostagent.ErrProtocolRequest)
		}
		validated, err := build.ValidateBuildInput(build.BackendBuildInput{
			Source: srcBytes, ExpectedSHA256: expectedDigest, Language: req.Language,
			ImmutableConfig: append([]byte(nil), req.ImmutableConfig...),
			ClaimedAttempt: build.AttemptIdentity{
				ExecutionID: req.ExecutionID, BuildJobID: req.BuildJobID,
				BuildAttemptID: req.BuildAttemptID, Generation: gen,
			},
			ClaimedProfile: req.ToolchainProfile,
		})
		if err != nil {
			return build.Input{}, fmt.Errorf("%w: immutable build input validation failed: %v", hostagent.ErrProtocolRequest, err)
		}
		if validated.Artifact.Platform != "linux/amd64" {
			return build.Input{}, fmt.Errorf("%w: target platform must be linux/amd64", hostagent.ErrProtocolRequest)
		}
		if !build.ValidateNodeWorkerIdentity(validated.Language, validated.Profile, validated.Artifact.Platform) {
			return build.Input{}, fmt.Errorf("%w: Node language/profile mismatch", hostagent.ErrProtocolRequest)
		}
		requestDeadline, err := time.Parse(time.RFC3339Nano, req.Deadline)
		if err != nil || !requestDeadline.Equal(validated.DeadlineAt) {
			return build.Input{}, fmt.Errorf("%w: request deadline differs from immutable configuration", hostagent.ErrProtocolRequest)
		}
		validated.WorkspaceID = req.WorkspaceID
		return validated, nil
	}
}

func configuredNodeProfiles(image string, resources build.ResourcePolicy) ([]build.ToolchainProfile, error) {
	image = strings.TrimSpace(image)
	if image == "" {
		return nil, nil
	}
	digest, err := build.PinnedImageDigest(image)
	if err != nil {
		return nil, err
	}
	return build.NodeToolchainProfiles(image, digest, resources), nil
}

func configuredJavaProfiles(image string, resources build.ResourcePolicy) ([]build.ToolchainProfile, error) {
	image = strings.TrimSpace(image)
	if image == "" {
		return nil, nil
	}
	digest, err := build.PinnedImageDigest(image)
	if err != nil {
		return nil, err
	}
	return build.JavaToolchainProfiles(image, digest, resources), nil
}

func configuredGoProfiles(image string, resources build.ResourcePolicy) ([]build.ToolchainProfile, error) {
	image = strings.TrimSpace(image)
	if image == "" {
		return nil, nil
	}
	digest, err := build.PinnedImageDigest(image)
	if err != nil {
		return nil, err
	}
	return build.GoToolchainProfiles(image, digest, resources), nil
}

func sourceRelativePathForLanguage(language string) (string, error) {
	if contract, ok := build.NodeContractForLanguage(language); ok {
		return contract.SourcePath, nil
	}
	if contract, ok := build.JavaOrGoContractForLanguage(language); ok {
		return contract.SourcePath, nil
	}
	switch strings.ToLower(strings.TrimSpace(language)) {
	case "c":
		return "main.c", nil
	case "cpp":
		return "main.cpp", nil
	case "python":
		return "main.py", nil
	default:
		return "", fmt.Errorf("unsupported build language %q", language)
	}
}

func readSourceNoFollowAt(wsDir, relPath string, maxBytes int64) ([]byte, error) {
	wsDir = strings.TrimSpace(wsDir)
	if !filepath.IsAbs(wsDir) || filepath.Clean(wsDir) != wsDir {
		return nil, fmt.Errorf("%w: invalid workspace directory", hostagent.ErrProtocolRequest)
	}
	wsInfo, err := os.Lstat(wsDir)
	if err != nil || !wsInfo.IsDir() || wsInfo.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: workspace directory invalid or symlink", hostagent.ErrProtocolRequest)
	}
	if relPath == "" || strings.HasPrefix(relPath, "/") || strings.ContainsAny(relPath, "\\\x00\r\n") {
		return nil, fmt.Errorf("%w: invalid sourceRelativePath", hostagent.ErrProtocolRequest)
	}
	cleanRel := filepath.Clean(filepath.FromSlash(relPath))
	if cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) {
		return nil, fmt.Errorf("%w: invalid sourceRelativePath", hostagent.ErrProtocolRequest)
	}
	cur := wsDir
	parts := strings.Split(cleanRel, string(filepath.Separator))
	for _, seg := range parts[:len(parts)-1] {
		cur = filepath.Join(cur, seg)
		info, err := os.Lstat(cur)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: source parent invalid or symlink", hostagent.ErrProtocolRequest)
		}
	}
	srcPath := filepath.Join(wsDir, cleanRel)
	fd, err := syscall.Open(srcPath, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, fmt.Errorf("open source safely: %w", err)
	}
	f := os.NewFile(uintptr(fd), srcPath)
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat source: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: source path is not a regular file", hostagent.ErrProtocolRequest)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%w: source exceeds maximum allowed size", hostagent.ErrProtocolRequest)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read source: %w", err)
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: source exceeds maximum allowed size", hostagent.ErrProtocolRequest)
	}
	return data, nil
}
