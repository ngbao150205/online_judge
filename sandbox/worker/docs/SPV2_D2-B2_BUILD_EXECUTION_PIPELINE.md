# SPV2 D2-B2 — Trusted Build Execution Pipeline

## Scope

D2-B2 connects the D2-B1 Host Agent input resolver to the existing `BuildExecutor`, `StrategyRegistry`, `ToolchainRegistry`, and containerd runtime. It does not change the durable claim, attempt identity, generation, UDS authentication, or journal settlement contracts introduced by earlier stages.

## Execution path

1. The Host Agent resolves and validates the immutable source/configuration and attaches Host Agent-owned workspace, peer UID/GID, and Btrfs qgroup evidence.
2. `BuildRunner.RunBuild` calls `BuildExecutor.ExecuteInput`; it no longer calls `ContainerdSandboxRuntime.RunBuild` directly.
3. `ExecuteInput` reconstructs and revalidates the immutable input. It deliberately discards any pre-populated `Input.Plan`.
4. `StrategyRegistry` resolves the language/profile strategy.
5. `ToolchainRegistry` resolves a trusted profile by language, profile, platform, and strategy-owned toolchain version. It binds the image and runtime digests to the immutable Backend artifact metadata and checks the host resource ceiling.
6. The strategy creates a `BuildPlan`; `ValidatePlan` verifies the executable, argv, environment, image digest, artifact paths, and resource policy before the sandbox is called.
7. `ContainerdSandboxRuntime` creates an OCI process directly from the plan. It does not synthesize a shell command or fall back to `/bin/sh -c true`.
8. Containerd execution enforces the plan's memory, swap, CPU quota, PID, wall-time, cumulative CPU-time, and combined stdout/stderr limits. Artifact staging enforces the artifact-size ceiling and rejects symlinks, non-regular files, path traversal, and size changes during staging.
9. The container is deleted before `ProcessGroupGone` is reported. Failure to prove termination/removal remains an unresolved execution outcome.

## Trusted deployment configuration

The Host Agent now requires two digest-pinned image references:

- `--cpp-image-reference=registry.example/judge/cpp@sha256:<64-hex-digest>`
- `--python-image-reference=registry.example/judge/python@sha256:<64-hex-digest>`

Mutable tags such as `:latest` are rejected. The digest must identify a single-platform OCI/Docker image manifest, not a multi-platform index; containerd reads the image config and rejects anything other than `linux/amd64`. The OCI process spec is explicitly bound to `linux/amd64`, even when the Host Agent kernel is ARM64. The built-in profile factory currently binds each profile's `RuntimeDigest` to that same pinned image digest. Backend immutable metadata must therefore send matching `toolchainDigest` and `runtimeDigest` values. If deployment policy later separates the runtime digest from the toolchain image digest, the profile configuration contract must be extended explicitly; no implicit digest is substituted.

Resource ceilings are trusted process configuration, not Backend command fields:

| Flag | Default | Enforcement |
|---|---:|---|
| `--max-wall-time` | `2m` | Per-build wall-time ceiling |
| `--memory-mib` | `512` | Memory ceiling; swap is set equal to memory |
| `--pids-limit` | `128` | Container PID ceiling |
| `--cpu-quota-milli` | `1000` | Cgroup CPU quota in millicores |
| `--cpu-time-limit-ms` | `120000` | Cumulative cgroup CPU-time ceiling |
| `--disk-limit-mib` | `1024` | Maximum workspace qgroup size |
| `--output-limit-bytes` | `1048576` | Combined stdout + stderr ceiling |
| `--artifact-limit-bytes` | `16777216` | Maximum staged artifact size |

The request's time, memory, and output limits may reduce these ceilings; they cannot increase them. CPU, disk, PID, and artifact limits are taken from the trusted profile/host policy.

`--require-scratch-quota` defaults to `true`. In this mode the Host Agent must be configured with Btrfs scratch roots and a root-owned metadata directory. A build is rejected before image/container creation unless the workspace carries verified qgroup evidence and its effective quota does not exceed the trusted profile's `DiskLimitMiB`. Disabling this flag is for development only and removes the hard disk-quota guarantee.

Example configuration fragment (replace all image references and filesystem paths with deployment values):

```sh
--cpp-image-reference='registry.example/judge/cpp@sha256:<cpp-digest>' \
--python-image-reference='registry.example/judge/python@sha256:<python-digest>' \
--btrfs-worker-root='/mnt/judge-btrfs/workspaces' \
--btrfs-daemon-root='/mnt/judge-btrfs/workspaces' \
--btrfs-metadata-root='/var/lib/judge/btrfs-metadata' \
--max-wall-time=2m \
--memory-mib=512 \
--pids-limit=128 \
--cpu-quota-milli=1000 \
--cpu-time-limit-ms=120000 \
--disk-limit-mib=1024 \
--output-limit-bytes=1048576 \
--artifact-limit-bytes=16777216
```

## Validation

On the Linux ARM64 UTM host with the repository's supported Go toolchain:

```sh
cd "$HOME/m3-a1-lab.TyOtL0/worker"
gofmt -l cmd/host-agent internal/build internal/hostagent
git diff --check
go test ./internal/build ./internal/hostagent ./cmd/host-agent -count=1
go test ./... -count=1
```

The real containerd integration test requires a Linux host with containerd, cgroup v2, and a locally available digest-pinned image:

```sh
JUDGE_CONTAINERD_INTEGRATION=true \
JUDGE_CONTAINERD_IMAGE_REF='registry.example/judge/cpp@sha256:<cpp-digest>' \
go test -v ./internal/build -run '^TestContainerdIntegrationB1$' -count=1
```

The integration tests skip unless the environment variables are set. The `internal/build` test exercises the containerd sandbox limits; the `internal/hostagent` test exercises the full Host Agent -> BuildExecutor -> strategy/toolchain registries -> containerd path and proves that a caller-supplied shell command is discarded.

Run the full D2-B2 Host Agent integration as well:

```sh
JUDGE_CONTAINERD_INTEGRATION=true \
JUDGE_CONTAINERD_IMAGE_REF='registry.example/judge/cpp@sha256:<cpp-manifest-digest>' \
go test -v ./internal/hostagent -run '^TestBuildRunnerContainerdEndToEndD2B2$' -count=1
```

## Acceptance conditions

- No direct `BuildRunner -> ContainerdSandboxRuntime` execution path remains.
- No plan, executable, argv, environment, image reference, or resource value is accepted from mutable Backend configuration.
- Missing registry/profile/digest, malformed plan, absent qgroup evidence, or over-policy quota fails before container creation.
- The OCI process uses the registry-generated executable and argv, with no shell-success fallback; its pinned manifest and image config are verified as `linux/amd64`.
- Containerd applies memory/swap, CPU quota, PID, CPU-time, wall-time, and combined output limits.
- Artifact staging verifies regular-file type, safe path, maximum size, stable size during hashing, and digest.
- Success is not reported until task termination is observed and the container has been removed.
