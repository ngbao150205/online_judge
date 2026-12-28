# Báo cáo nghiệm thu Day 1 — Live Stack, Btrfs Qgroup, Runtime Hardening & CANCEL_BUILD

- **Ngày nghiệm thu:** 2026-12-28 (hoàn tất kiểm chứng cuối lúc `2026-12-28T19:04Z` / `2026-12-29 02:04 +07`)
- **Nhánh / Commit nền:** `backend-dev` (nền trước bản vá Day 1: `efbcfc0`)
- **Trạng thái Day 1:** **PASS 100%** (toàn bộ 10/10 hạng mục Day 1 đạt bằng chứng trực tiếp; nợ kỹ thuật của Bước 2 / phase sau được tách rõ ở Mục 7)

---

## 1. Kiến trúc & môi trường kiểm chứng

| Thành phần | Vị trí / Cấu hình thực tế |
| --- | --- |
| **Backend (Node.js)** | macOS host (`192.168.64.1`), cổng `:5011` (HTTP), `:5443` (host-agent mTLS), `:5002` (worker gRPC mTLS); `outboxPublisher=true`, `dispatcher=false` |
| **Hạ tầng phụ trợ** | PostgreSQL (`judge_postgres` `:5433`), Redis (`judge-system-monorepo-redis-1`), MinIO (`judge_minio` `:9000/:9001`, bucket `judge-artifacts`), ElasticMQ (`judge-elasticmq-day1` `:9324`, `judge-build-commands` + `judge-build-commands-dlq`) |
| **Build Host VM** | Ubuntu ARM64, `containerd v2.2.1` (namespace `kltn-build`, image `gcc:14-bookworm`), `go1.24.4`, Btrfs `/mnt/btrfs-lab` (UUID `0b37854b-6290-4a49-b534-4fafbabae2cf`, qgroup enabled) |
| **`host-agent`** | `judge-host-agent.service` active (PID `4299`, epoch `24`, UDS `/run/judge/build-host-agent.sock`), binary `/usr/local/bin/host-agent` (SHA-256 `77b2047e...`) |
| **`build-worker`** | `/usr/local/bin/build-worker` (đã đồng bộ từ bản vá, SHA-256 `3273ba021236611211851dd627ade2504b69395524038588f2235403b7ba738f`), chạy dưới `uid=1000, gid=1000, groups=1001` khớp `SO_PEERCRED` |

---

## 2. Bảng tổng hợp kết quả nghiệm thu Day 1

| Hạng mục | Kết quả | Bằng chứng cốt lõi |
| --- | --- | --- |
| **1A / 1B & đối chiếu `s1`–`s6` trên `containerd v2.2.1`** | **PASS** | Đối chiếu 1A (`m3-a1`: `containerd 2.2.1`, qgroup `0/5`), 1B (`m3-a2`: 9/9 PASS `8.13s`), `d1-g5` (11/11 PASS `4.89s`); chạy mới `TestContainerdIntegrationB1` **12/12 PASS (`14.68s`)**; MacBook `go test -race -count=1 ./...` **6/6 package PASS** |
| **1C Live Stack (Backend + Worker + Host-Agent + MinIO + SQS)** | **PASS** | 2 ca C++ live đạt chuẩn (`SUCCEEDED/READY/STAGED` và `COMPILE_ERROR/FAILED/NOT_REQUIRED`), mTLS + UDS thông suốt |
| **RCA & vá lỗi Btrfs `inconsistent=1`** | **PASS** | Xác định gốc lỗi tại `scratch_btrfs.go` (xóa qgroup khi subvolume còn `<stale>`), vá bằng `btrfs subvolume sync` + chờ `rfer==0 && excl==0`; `TestBtrfsReleaseHeavyWriteAndCancelRegression` **6/6 PASS (`0.83s`)** |
| **Runtime Hardening (`s5`: Seccomp, AppArmor, Rlimits, UserNS)** | **PASS** | Nạp profile `judge-build-v1` (enforce, chặn `userns`), bật Seccomp + Rlimits trong `containerd_linux.go`; `d1_s5_seccomp_apparmor` **PASS (`0.09s`)**, `0` AppArmor DENIES |
| **Luồng hủy `CANCEL_BUILD` live end-to-end tới auto-settle** | **PASS** | Xác minh 3 lượt liên tiếp trên binary đã vá (`f47bf9fe`, `2aa624a5`, `029ea149`): grant & command `SETTLED`, `build_jobs` `FAILED/CANCELLED`, `MINIO_CHECK.matchedKeys=[]`, `inconsistent=0` |
| **Bằng chứng Watcher VM trực tiếp trên compiler live** | **PASS** | Lượt `029ea149-...` trên `/usr/local/bin/build-worker` bắt trực tiếp `PID=202988 (g++)` và `PID=203013 (cc1plus)` mang `Seccomp:2`, `Seccomp_filters:1`, `NoNewPrivs:1`, `CapEff:0`, `AA=judge-build-v1 (enforce)` |
| **Hậu kiểm & dọn dẹp môi trường** | **PASS** | `SQS_MAIN=0/0`, `SQS_DLQ=0/0`, `LIVE_RESERVATIONS=0`, VM qgroup chỉ còn `0/5`, `inconsistent=0`, `ctr c ls` rỗng, `NO_NEW_DENIES`, dọn sạch file tạm |

---

## 3. Điều tra gốc rễ & bản vá Btrfs `inconsistent=1`

### Nguyên nhân gốc rễ
- Tái hiện bằng `repro2-q32-58818` (`0/290`): quota 32 MiB chặn đúng `Disk quota exceeded` tại `31.89 MiB`, nhưng `BtrfsScratchWorkspaceProvider.Release` gọi `btrfs qgroup destroy` ngay khi subvolume mới xóa còn ở trạng thái `<stale>` (`rfer`/`excl` chưa về `0`), làm kernel bật cờ `qgroups/inconsistent=1` (kernel log ghi nhận 5 sự cố trước vá: `0/268`, `0/274`, `0/282`, `0/285`, `0/290`).
- Thử nghiệm đối chứng `repro3-sync-58818` (`0/291`): chạy `btrfs subvolume sync` (`0.003s`) rồi mới `qgroup destroy` giữ nguyên `inconsistent=0` và không sinh cảnh báo kernel.

### Bản vá & kiểm chứng hồi quy
- **`sandbox/worker/internal/build/scratch_btrfs.go`**: gọi `btrfs subvolume sync` và polling qua `parseBtrfsQgroupRow` chờ `rfer == 0 && excl == 0` trước khi `btrfs qgroup destroy`.
- **`sandbox/worker/internal/build/scratch_btrfs_release_test.go`** & **`scratch_btrfs_release_linux_test.go`**: thêm unit test parser và bài test hồi quy Linux ghi đầy 32/64 MiB + hủy (`TestBtrfsReleaseHeavyWriteAndCancelRegression` **6/6 PASS trong `0.83s`**).
- **`sandbox/worker/internal/build/containerd_integration_linux_test.go`**: cập nhật `t.Cleanup` của `btrfs_qgroup_64mib_enforced` để không làm bẩn qgroup sau test.

---

## 4. Hardening runtime container (`s5`) & hồi quy `TestContainerdIntegrationB1`

### Thay đổi đã áp dụng
- **`sandbox/worker/deploy/apparmor/judge-build-v1`**: profile AppArmor ở chế độ `enforce` cho build sandbox, bổ sung `deny userns` chặn leo thang qua user namespace.
- **`sandbox/worker/internal/build/containerd_linux.go`**: gắn bộ lọc Seccomp (`Seccomp: 2`, `Seccomp_filters: 1`), AppArmor `judge-build-v1`, và Rlimits (`CORE=0:0`, `FSIZE=134217728:134217728`, `NOFILE=1024:1024`, `NPROC=512:512`).

### Kết quả chạy mới `TestContainerdIntegrationB1` trên `containerd v2.2.1` (12/12 PASS — `14.68s`)

| Subtest | Kịch bản | Kết quả & chỉ số quan sát |
| --- | --- | --- |
| `d1_s1_host_cpu_quota` | `s1` — CPU quota host cgroup | **PASS** (`7.17s`), `cpuMs=1783` (gap.test v2 trước đó xác nhận `cpu.max="50000 100000"`, `nr_throttled=25/26`) |
| `pids_limit_enforced` | `s2` — Giới hạn tiến trình (fork) | **PASS** (`3.10s`), `bash: fork: retry: Resource temporarily unavailable` |
| `oom_kill_classified_correctly` | `s3` — OOM kill & phân loại lỗi | **PASS** (`0.18s`), `infra=BUILD_OOM_KILLED`, `CompilerRejected=false`, `cpuMs=28` |
| `btrfs_qgroup_64mib_enforced` | `s4` — Quota Btrfs 64 MiB | **PASS** (`2.44s`), qgroup `0/266`, `Disk quota exceeded` tại `67010560 B` (`64 MiB`), hậu kiểm `inconsistent=0` |
| `d1_s5_seccomp_apparmor` | `s5` — Seccomp, AppArmor, Rlimits, UserNS | **PASS** (`0.09s`), `SECCOMP_MODE=2`, `SECCOMP_FILTERS=1`, `APPARMOR=judge-build-v1 (enforce)`, `USERNS_UNSHARE=BLOCKED` |
| `d1_s6_cross_workspace_isolation` | `s6` — Cô lập chéo 2 workspace | **PASS** (`0.13s`), không ảnh hưởng lẫn nhau, dọn sạch qgroup |
| `compile_ok_and_artifact_digest` | Biên dịch C++ & SHA-256 artifact | **PASS** (`0.28s`), `size=70984`, `cpuMs=210` |
| `compile_syntax_error` | Lỗi cú pháp C++ | **PASS** (`0.06s`) |
| `timeout_kills_and_removes` | Hết thời gian biên dịch | **PASS** (`1.05s`), diệt & xóa container gọn |
| `isolation_user_caps_rofs_noexec_nonet` | Non-root, CapEff=0, ROFS, noexec, nonet | **PASS** (`0.07s`), `UID=1000 GID=1000`, `CapEff:0`, `NoNewPrivs:1`, `ROFS_OK`, `NOEXEC_OK`, `NET_OK` |
| `output_cap_1mib_both_streams` | Giới hạn stdout/stderr 1 MiB | **PASS** (`0.07s`), `stdout=1048576`, `stderr=1048576`, `truncated=true/true` |
| `symlink_artifact_rejected` | Chặn artifact symlink | **PASS** (`0.05s`) |

Hậu kiểm ngay sau toàn bộ 12 subtests: `after_inconsistent=0`, bảng qgroup chỉ còn `0/5`, `ctr -n kltn-build c ls` rỗng, `/mnt/btrfs-lab/workspaces` rỗng, `NO_NEW_DENIES`. Unit tests Go phía MacBook (`go vet ./... && go test -race -count=1 ./...`): **6/6 package PASS**.

---

## 5. Kiểm chứng `CANCEL_BUILD` live end-to-end & bằng chứng Watcher VM

Bài test dùng nguồn C++ `constexpr` (`N=35`, `g++ -std=c++20 -O2`, thời gian biên dịch đầy đủ ~9s) để hủy giữa chừng sau khi `host_launch_grants` vào `CONSUMED`.

| Lượt chạy (binary đã vá) | `executionId` / `commandId` | Kết quả Backend & Grant | Kết quả MinIO & VM |
| --- | --- | --- | --- |
| **Patched #1** | `f47bf9fe-...` / `3804bb48-...` | `FAILED/SYSTEM_ERROR/CANCELLED`, grant & cmd `SETTLED` (`btrfs:0_264:removed`, `1320ms`), reservation `RELEASED` | `matchedKeys=[]`, qgroup `0/5`, `inconsistent=0`, `NO_NEW_DENIES` |
| **Patched #2** | `2aa624a5-...` / `b6a40e77-...` | `FAILED/SYSTEM_ERROR/CANCELLED` (`1653ms`), grant & cmd `SETTLED` (`btrfs:0_265:removed`), SQS `delete/SUCCEEDED` | `totalKeys=8, matchedKeys=[]`, qgroup `0/5`, `inconsistent=0`, `NO_NEW_DENIES` |
| **Patched #3 + Watcher (`/usr/local/bin/build-worker`)** | `029ea149-6968-4ef7-a7f1-d50c449b536a` / `0f1a13fe-a36f-48f8-b4be-3da5b660014b` (cursor `8`) | `CANCEL_ENQUEUED` `19:03:56.458Z` → `DELIVERED` (`+1651ms`) → `ACKNOWLEDGED` (`+1753ms`) → `SETTLEMENT_REPORTED` (`+1857ms`, `run:7a99070c-...`, digest `672fbe31...`) → `SETTLED` (`+3722ms`, `19:04:00.139Z`); `build_jobs` `FAILED/CANCELLED`, `selectedArtifactId=null`; grant `SETTLED` (`btrfs:0_267:removed`, digest `7f044772...`); reservation `RELEASED` | `totalKeys=8, matchedKeys=[]`, `SQS_MAIN=0/0`, `SQS_DLQ=0/0`, `LIVE_RESERVATIONS=0`, qgroup `0/5`, `after_inconsistent=0`, `NO_NEW_DENIES` |

### Trích lục `watcher.log` trực tiếp trên VM (Lượt `029ea149-...`)

    MARK=2026-12-28 19:03:55 WATCHER_READY
    [2026-12-28T19:03:55.243Z] ws=[] c=[] t=[]
    [2026-12-28T19:03:55.727Z] ws=[30c6c9170055fd943cdabe1b147247bf355c0c223c922d1cd7c3d607291f3fa7] c=[] t=[]
    [2026-12-28T19:03:55.812Z] ws=[30c6c9170055fd943cdabe1b147247bf355c0c223c922d1cd7c3d607291f3fa7] c=[build-3cc67da4-32b1-478f-8922-aab9813bf046-g1] t=[build-3cc67da4-32b1-478f-8922-aab9813bf046-g1]
      [2026-12-28T19:03:55.812Z] PID=202988 Name:g++ State:S Uid:1000 Gid:1000 CapEff:0000000000000000 NoNewPrivs:1 Seccomp:2 Seccomp_filters:1 AA=judge-build-v1 (enforce)
      [2026-12-28T19:03:55.812Z] PID=203013 Name:cc1plus State:R Uid:1000 Gid:1000 CapEff:0000000000000000 NoNewPrivs:1 Seccomp:2 Seccomp_filters:1 AA=judge-build-v1 (enforce)
    [2026-12-28T19:03:58.473Z] ws=[] c=[] t=[]
    [2026-12-28T19:04:03.024Z] WATCHER_DONE

---

## 6. Đồng bộ môi trường & dọn dẹp hậu kiểm

- Đồng bộ `/usr/local/bin/build-worker` trên VM khớp SHA-256 `3273ba021236611211851dd627ade2504b69395524038588f2235403b7ba738f` (backup bản cũ tại `/tmp/build-worker.bak-0701`).
- Dọn sạch các thư mục/tệp tạm (`/tmp/day1-1d`, `/tmp/day1-patch-out`, `/tmp/day1-watcher`, `ra_soat*.txt`), xóa 2 message cũ trong `judge-build-commands-dlq`, đóng 2 job smoke lỗi cũ (`5b1d71cb`, `4f213389`) sang `FAILED` (`MANUAL_CLEANUP`), đưa `LIVE_RESERVATIONS` về `0` và dừng gọn `build-worker` sau kiểm chứng.

---

## 7. Ranh giới chuyển sang Bước 2 / Giai đoạn tiếp theo (ngoài phạm vi Day 1)

1. **HTTP Stop route & `PARENT_CANCELLATION_REQUESTED` (`g2`, `g8`, `k2`):** `submission.routes.ts` chưa có API dừng bài và chưa có consumer đọc sự kiện `PARENT_CANCELLATION_REQUESTED` trong `execution_outbox`; `closeParentGate` hiện mới có caller trong test.
2. **Cập nhật trạng thái terminal cho `interactive_executions` (`g1`, `k1`):** `compareAndSetParent` / `finalizeParent` chưa được nối caller nên `interactive_executions.status` vẫn giữ ở `BUILDING` sau khi `build_jobs` đã terminal.
3. **Recovery, DLQ live & đa worker (`g4`, `g5`, `g9`):**
   - **Phát hiện cần vá trong `reclaimExpiredBuildLeases`:** khi `build_attempts` đã có `launchGrantedAt` nhưng chưa có dòng `host_launch_grants` tương ứng (quan sát ở ca `f2df3fde-...`), hàm reclaim hiện chỉ đặt `fencedAt` mà không sinh evidence/settle/nhả reservation, dẫn tới giữ slot vĩnh viễn.
   - Chưa chạy kiểm thử live với `BUILD_DISPATCHER_ENABLED=true`, kịch bản reclaim/DLQ live và 2 tiến trình `build-worker` song song tranh SQS.
