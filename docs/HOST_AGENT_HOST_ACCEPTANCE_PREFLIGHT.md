Host Agent — Host Acceptance Preflight Report
STEP 62.1 | Evidence compilation | Status: UTM PARTIAL PASS / LINUX AMD64 NOT VERIFIED
1. Scope and evidence provenance
This report consolidates the UTM/Linux terminal transcripts supplied by the project owner in the conversation. The review environment used to inspect the repository is not the user's UTM host and did not independently execute Docker or Btrfs commands against that host. Results below are therefore classified as owner-supplied terminal evidence, not independently reproduced test results.

The supplied host evidence identifies a Btrfs loop filesystem mounted at /mnt/build-sandbox-lab, device /dev/loop12, filesystem UUID c730d810-185c-4512-bdde-31c6b8e71c40, and a 1 GiB backing image. The project documents this as the UTM Ubuntu 24.04 ARM64 development environment. The exact uname -m, kernel release, Docker Engine server version, systemd version and btrfs --version output are not present in the terminal excerpts reviewed here.
2. Observed acceptance evidence
Area	Owner-supplied observation	Result	Limitation
Btrfs mount	/mnt/build-sandbox-lab mounted from /dev/loop12 as btrfs, rw,noatime,discard=async,space_cache=v2,subvolid=5	PASS	Loop-backed development filesystem only
Filesystem identity	FSID c730d810-185c-4512-bdde-31c6b8e71c40; 1 GiB device size	PASS	Exact kernel/architecture fields not captured in the excerpts
Quota enablement	/sys/fs/btrfs/<FSID>/qgroups/enabled=1, mode=qgroup, inconsistent=0	PASS	Rescan completion/status field was not shown
256 MiB hard quota	A 200 MiB write succeeded; a subsequent 100 MiB write failed with Disk quota exceeded; qgroup usage reached 255.97MiB	PASS	This proves the 256 MiB test workspace only; not 64/32 MiB limits
64 MiB workspace	Subvolume 0/257 created with 64.00MiB referenced limit; 8.02 MiB payload persisted through container removal	PARTIAL	Limit readback and ordinary write passed; over-limit write was not tested at 64 MiB
Generation isolation	Generation 1 (0/258) and generation 2 (0/259) created; Gen 1 deleted; Gen 2 marker and qgroup preserved	PASS	Two-generation functional scenario only
Exact stale-qgroup cleanup	Deleted Gen 1 produced exact stale qgroup 0/258; exact qgroup destroy removed it; Gen 2 remained; inconsistent=0	PASS	Owner-supplied UTM evidence; no parent/child relationship fixture was tested
Remount persistence	Unmount/remount of /dev/loop12; Gen 2 subvolume UUID 9e478779-43fd-bd48-87ed-1a9b71d6a8a2, ID 259, marker and 32 MiB qgroup limit remained	PASS	Does not prove power-loss durability
Docker bind mount	Container saw /workspace as Btrfs; non-root UID/GID 10001 wrote files; host saw matching UID/GID and bytes	PASS	Single-host bind mount; separate Worker/daemon mount-namespace mapping not yet proven
Container hardening	network=none, read-only rootfs, UID/GID 10001, CapDrop=ALL, no-new-privileges, seccomp mode 2, AppArmor docker-default (enforce), PID/memory/CPU limits	PASS	Default AppArmor profile observed; custom profile policy not tested
Network isolation	Only loopback interface; no IPv4 default route; external TCP attempt failed Network is unreachable	PASS	One container/network profile
CPU cgroup v2	Exact Docker cgroup path resolved from host PID; cpu.max=100000 100000; controlled 12-second busy loop increased usage_usec to about 11.85 seconds; throttling counters observed	PASS	One cgroup driver/path example; no CPU budget kill threshold test
Memory limit	Container with 128 MiB memory and 128 MiB memory+swap limit attempted to fill 384 MiB tmpfs; exited 137 with OOMKilled=true	PASS	One OOM scenario
PID limit	pids.max=32, pids.current=32, pids.events max 4; Bash fork failed with resource unavailable	PASS	One PID exhaustion scenario
Init/process cleanup	Without --init, docker stop --timeout 10 waited the full timeout and exited 137; with --init, stop completed quickly and exited 143	PASS	Keep --init in the fixed sandbox policy; add process-tree integration test
Docker reference cleanup	Probe container stopped and removed; exact cgroup directory disappeared; container inspect no longer found it	PASS	The Host Agent independent reference guard does not exist yet
Workspace persistence	Workspace data survived container removal and lifecycle probe cleanup	PASS	Expected scratch persistence; not a Host Agent recovery test


3. Btrfs quota adapter compatibility status
The architecture target records btrfs-progs 6.6.3 for UTM and explicitly avoids relying on btrfs quota status, which is documented as a newer command. The supplied excerpts demonstrate sysfs reads for enabled, mode, and inconsistent, and demonstrate qgroup hard-limit behavior. They do not include the exact output of btrfs --version, the complete 6.6.3 sysfs status representation including rescan state, or a parser test against a captured fixture.

Therefore the 6.6.3 compatibility adapter remains NOT VERIFIED. The existing Btrfs provider in the repository still needs to be moved behind Host Agent and replaced with an explicit versioned adapter. Unknown/missing status fields, active/incomplete rescan, unsupported mode and inconsistent accounting must fail closed. A missing qgroup row must never be inferred from a <stale> row.
4. Blocking gaps before Linux amd64 acceptance
1. No dedicated Linux amd64 host report is supplied. UTM ARM64 is development evidence only.
2. Exact uname -a, architecture, kernel release, Docker Engine/API server version, Docker context/endpoint, systemd version and btrfs-progs version are not captured in the excerpts.
3. The quota overflow test was performed at 256 MiB, not at the configured 64 MiB and 32 MiB workspace limits.
4. The 6.6.3 sysfs adapter and completed-rescan parser are not implemented or fixture-tested.
5. Worker-visible path and Docker-daemon-visible path have not been demonstrated as two distinct namespace views resolving to the same device/inode/FSID/subvolume UUID.
6. There is no Host Agent yet; therefore real SO_PEERCRED authorization, mTLS Backend authorization, SQLite WAL durability, attempt locking, durable command replay, cancellation recovery and Agent restart reconciliation are NOT VERIFIED.
7. Create-vs-Release, Stop-vs-launch, Worker disconnect/reconnect, output replay and WorkspaceUseLease race tests are NOT VERIFIED.
8. No Linux amd64 security/concurrency/soak suite has run.
5. Preflight disposition
- UTM Btrfs/Docker sandbox primitives: PARTIAL_PASS based on owner-supplied terminal evidence.
- UTM btrfs-progs 6.6.3 compatibility adapter: NOT_VERIFIED.
- Worker ↔ Docker daemon physical path mapping: PARTIAL / NOT_VERIFIED.
- Host Agent security and recovery: NOT_IMPLEMENTED.
- Dedicated Linux amd64 acceptance: NOT_VERIFIED and remains a production rollout blocker.
STEP 62 source implementation may proceed in an isolated development branch/snapshot, but no production deployment, Build pool admission or claim of Linux security acceptance is authorized by this report. All unverified acceptance rows remain open until reproducible evidence is attached.