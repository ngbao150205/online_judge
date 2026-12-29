# Day 2 — Báo cáo nghiệm thu Bước 4 Live Stack & đóng mục `g9`

- **Ngày chốt:** 2026-12-29 (UTC+7)
- **Nhánh:** `backend-dev` (`ahead 38` trước commit tài liệu này)
- **Chuỗi commit liên quan:**
  - `a400702` — HTTP Stop route, `consumeParentCancellationEvents`, `reconcileParentLifecycles`, nhánh no-grant của `reclaimExpiredBuildLeases`
  - `9485f57` — `docs/day2-live-reclaim-capacity-reuse-acceptance.md` (D2-1E live no-grant reclaim & capacity reuse)
  - `af865b7` — `fix(execution): ensure fair parent lifecycle reconciliation` (`docs/day2-parent-lifecycle-acceptance.md`)
  - `3e293fb` — `fix(build): enforce durable reservation count only in claim capacity check` (`backend/src/services/build/build-control.service.ts`, `backend/tests/migrations.integration.test.mjs`, `+32/-9`)
- **Backend live:** `PORT=5011`, `:5443` (`192.168.64.1`), `PID 96390` (`HEALTH_HTTP=200`, `ownerBackendId=9f67ebe9-6f52-4c39-818b-ee0405d3b2ad`), redeploy trên bản vá `durableSlots`-only.
- **Kết luận tổng thể:** **PASS** toàn bộ kịch bản live Bước 4 (`4A`, `4B`, `4C`, `4D`) và đủ bằng chứng đóng mục **`g9` (Recovery)** của Checklist Bước 2.

---

## 1. Kết quả kiểm thử live trên stack thật

| Hạng mục | Bằng chứng chính | Kết quả |
| :--- | :--- | :--- |
| **4.1 Reconcile legacy (`k2`)** | Đóng parent quá hạn (`1 CANCELLED`, `22 EXPIRED`, `1 SYSTEM_ERROR`); 6 lệnh `ACKNOWLEDGED` (cursor `9..14`, gồm `a6079afb`) xác nhận legacy từ `2026-12-28T20:19:14Z` | PASS |
| **4.2 Auth & routing canonical** | `auth_sessions` + `jti` UUID + `Idempotency-Key` trả HTTP `202` vào đúng `/api/submissions/run`, `/api/submissions`, `/api/executions/:id/stop` | PASS |
| **D2-1E Reclaim & reuse (`9485f57`)** | Fault worker `0e107307-...` reclaim sau `869 ms`; Build B `9545d522-...` reuse slot, SHA-256 `3579e0fc...` khớp MinIO; Btrfs `0/5`, `inconsistent=0` | PASS |
| **4B-1 Playground C++ hợp lệ** | `42aef9b3-...`: `BUILDING -> DISPATCHING`, `build=SUCCEEDED`, artifact `READY` (`7d7c83d8-...`, `70856 B`), `live_res=0` | PASS |
| **4B-2 `PROBLEM_SUBMIT` CE** | `7f269de1-...`: `eval=FINAL/COMPILE_ERROR`, `markers=2`, `PARENT_FINALIZED` (`7f441aad-...`) trong `execution_outbox`, `live_res=0` | PASS |
| **4A cũ (journal settle)** | `c58201c9-...` (slot `933cc39b-...`): evidence `cb04c5b3...` + `btrfs:0/271:removed`; `af865b7` tự chốt `CANCELLED/USER_STOP`, `attempt=SETTLED`, `live_reservations=0` | PASS |
| **4A-clean Stop HTTP -> hủy container** | `7a38509d-1e4a-4d91-bc1f-6ee0148f2f81`: `host_launch_grants` `CONSUMED` sau `300 ms`; non-owner `404`; stop #1 & replay #2 `202`; settled sau `3 s` (`CANCELLED/USER_STOP`, `btrfs:0_272:removed`, cmd `16b02330-...` `SETTLED`, `run:28f174b1-...`, `ACKNOWLEDGED\|6`, `SETTLED\|8`, Btrfs `0/5`) | PASS |
| **4C ElasticMQ DLQ redrive** | `m4-4c-7bd83e47-e19e-4877-8389-c21e0c24eef4`: `DLQ_BEFORE=0` -> `worker-01` nhận `receiveCount=1..3` (`UNSUPPORTED_SCHEMA_VERSION`) -> redrive sang DLQ (`dlqReceiveCount=4`) -> `DLQ_CLEANED=true` | PASS |
| **4D-1a Dual worker song song** | `bbbcbebf-...` & `32da8817-...`: 2 worker song song `SUCCEEDED`/`DISPATCHING`, `overlapMs=712` | PASS |
| **4D-2 Duplicate SQS claim** | `9e2ba744-...`, `fbb39934-...`: duplicate bị chặn bởi `BUILD_ATTEMPT_ALREADY_CLAIMED`, `attemptRows=1`, `sameOwner=true` | PASS |
| **4D-1b Burst 4 job (`3e293fb`)** | Chi tiết ở Mục 2 (`4/4 SUCCEEDED/DISPATCHING/SETTLED/READY`, turnaround Wave 2 = `206 ms`, `liveRes=0`, SQS `0/0`) | PASS |

---

## 2. Chi tiết bản vá `3e293fb` & kiểm chứng `4D-1b`

### Nguyên nhân & thay đổi
Trước bản vá, `claimBuildAttempt` tại `backend/src/services/build/build-control.service.ts` so sánh `Math.max(durableSlots, observedSlots) >= maxSlots`. Khi `observedCapacity.activeSlots` cũ từ heartbeat chưa kịp làm mới về `0`, worker không thể nhận job mới cho đến nhịp heartbeat kế tiếp (20 giây).

Bản vá `3e293fb` chỉ kiểm tra **`durableSlots >= maxSlots`** (đếm trực tiếp từ `execution_reservations` với `status IN ('RESERVED','CLAIMED')`) và bổ sung regression test tại `backend/tests/migrations.integration.test.mjs` đặt `observedCapacity.activeSlots = maxSlots` khi `durableSlots = 0` và xác nhận claim vẫn trả `CLAIMED`.
- Unit tests backend: **85/85 PASS**
- `test:migrations`: **1/1 PASS**

### Dòng thời gian live `4D-1b` (2 đợt song song trên 2 worker)
Mã nguồn C++ thu gọn bằng macro `F80/C80` (`SOURCE_BYTES=1308`, dưới ngưỡng `64 KiB`), submit lúc `2026-12-29T11:34:02.802Z` ngay trước nhịp heartbeat `2026-12-29T11:34:04.434Z` (cả 2 worker khi đó có `heartbeatSequence=13`, sau chạy lên `19` và dừng gọn ở `25`). Session tạm `d1ebbb49-36b0-4ad0-b9ef-af47c78c9a74` đã được xóa trong khối `finally`.

| Đợt | `executionId` | Worker | `launchGrantedAt` | `completedAt` | Thời lượng | Artifact (`lifecycle` / `sizeBytes` / `sha16`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Wave 1 | `ba92f0ce-69ba-4adc-8c94-e0e4ba96aa4b` | `build-worker-01` | `11:34:03.795Z` | `11:34:05.050Z` | `1255 ms` | `READY` / `84560` / `48eba04467d94b52` |
| Wave 1 | `3f9c0138-98ff-4a56-b8ca-a49b2294d4e2` | `build-worker-02` | `11:34:03.810Z` | `11:34:05.050Z` | `1240 ms` | `READY` / `84560` / `48eba04467d94b52` |
| Wave 2 | `1b22210b-5b29-4eaf-b0fd-37fea2dae21a` | `build-worker-01` | `11:34:05.256Z` | `11:34:06.237Z` | `981 ms` | `READY` / `84560` / `48eba04467d94b52` |
| Wave 2 | `703881fd-ab88-4010-85b1-6518eae3fa80` | `build-worker-02` | `11:34:05.256Z` | `11:34:06.226Z` | `970 ms` | `READY` / `84560` / `48eba04467d94b52` |

- Wave 1 chồng lấn `1240 ms` và cả 2 đều cắt ngang mốc heartbeat `11:34:04.434Z` (launch trước mốc `639 ms`/`624 ms`, hoàn tất sau mốc `616 ms`).
- Wave 2 lấy slot đồng thời lúc `11:34:05.256Z` — cách Wave 1 hoàn tất **`206 ms`**, không bị kẹt chờ nhịp heartbeat `11:34:24.434Z`.
- Cả 4 job đạt `execStatus=DISPATCHING`, `jobStatus=SUCCEEDED`, `settlementStatus=SETTLED`, `safeErrorCode=null`; `build_outbox_publish_tick` `4/4` không retry/abort; `parent_lifecycle_tick` nâng `advancedToDispatching: 2` hai lần.
- **Lưu ý giới hạn bằng chứng:** Script poll ban đầu vấp lỗi `column ea.buildJobId does not exist` nên không chụp được snapshot `observedCapacity.activeSlots=1` trong `worker_registrations` ngay tại mốc `11:34:04.434Z` (bảng chỉ lưu trạng thái mới nhất). Trường hợp `observedCapacity.activeSlots = maxSlots` khi `durableSlots = 0` được phủ trực tiếp bởi regression test trong `backend/tests/migrations.integration.test.mjs`.

---

## 3. RCA vận hành ghi nhận trong phiên

1. **`HOST_AGENT_BACKEND_STALE_AGENT_INSTANCE` trên `host-agent-02` (`11:02:58Z`):** `10:44:08–18Z` ghi nhận `HOST_AGENT_BACKEND_UNAVAILABLE` trùng lúc restart Backend (`PID 90538` -> `PID 96390`); `11:02:56Z` `HOST_AGENT_LEASE_INVALID` và `11:02:58Z` `STALE_AGENT_INSTANCE` trùng mốc macOS vào `Maintenance Sleep` `295 s` (`11:02:52Z–11:07:47Z`). Khắc phục bằng `caffeinate -i` khi chạy bài live.
2. **Cô lập socket `host-agent-02`:** Binary `host-agent` ràng buộc cứng `socketPath: "/run/judge/build-host-agent.sock"` (đổi sang `/run/judge-w2/...` lỗi `HOST_AGENT_CONFIGURATION_INVALID: socket path`). PKI nằm ở `/etc/judge-w2/pki/agent-02.{pem,key}`; cách chạy đúng là `unshare -m --propagation private` + `mount --bind /run/judge-w2 /run/judge`, giữ nguyên inode socket của `host-agent-01` (`27:4123`).
3. **`oom-kill` trong `dmesg -T` (`Dec 29 10:29:33`):** `cc1plus` (`pid=209260`, `build-4e6cd5f9-1086-4363-b4a2-6b216fe0071a-g1`) thuộc lần thử heavy-template trước khi thu gọn sang macro `F80/C80`.
4. **Cảnh báo `BTRFS warning: to be deleted qgroup 0/262` (`67059712 B`):** `journalctl -k` (giờ UTC thực) xác nhận mốc **`Dec 28 17:53:11 UTC`** (không phải `Dec 29 04:04:47` như `dmesg -T` do lệch đồng hồ monotonic sau suspend). Ngày `2026-12-29` không phát sinh warning/error Btrfs mới.

---

## 4. Trạng thái sạch sau dọn dẹp & ranh giới chuyển bước

### VM `nb`
- Đã dừng gọn `build-worker-01` (`PID 210835`), `build-worker-02` (`PID 210836` — cả hai `drained (status=DRAINING, disposition=ACCEPTED)`) và `host-agent-02` (`PID 210806`).
- `ctr -n kltn-build containers ls` & `tasks ls`: trống.
- Đã xóa `/mnt/btrfs-lab/workspaces-w2`, `/run/judge-w2`, `/etc/judge-w2`, `/var/lib/judge-w2`, `/tmp/m4-live/ha2`, `/tmp/m4-live/w2-pki`.
- `btrfs qgroup show -f /mnt/btrfs-lab`: chỉ còn `0/5` (`16.00KiB`).
- `judge-host-agent.service` (`build-host-01`, `PID 210080`, `sock_ino=27:4123`) giữ nguyên hoạt động; `override.conf` đã nâng lên `-expected-fencing-epoch 27` (áp dụng ở lần restart kế tiếp); `HA1_JOURNAL = ('build-host-01', '27', '8')`.

### DB & SQS (MacBook)
- `liveRes = 0`, `activeSess = 0`, `SQS_MAIN = 0/0`, `SQS_DLQ = 0/0`.
- `worker_registrations`: `build-worker-01` (`DRAINING`, `epoch 44`, `seq 25`), `build-worker-02` (`DRAINING`, `epoch 2`, `seq 25`).
- `host_agent_registrations`: `build-host-01` (`ACTIVE`, `epoch 27`); `build-host-02` giữ bản ghi lab (`ACTIVE`, `epoch 2`) sau khi tiến trình và thư mục `w2` đã dọn.

### Phân rã `execution_outbox` (`total = 118`)

| `eventType` | `total` | `delivered` | `acked` | `cancelled` | `open_unhandled` | `delivered_unacked` | Ghi chú |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `BuildRequested` | 32 | 31 | 0 | 1 | 0 | 31 | Đã publish sang SQS (không đặt `acknowledgedAt`); 1 dòng `cancelled` qua parent gate |
| `PARENT_CANCELLATION_REQUESTED` | 46 | 46 | 46 | 0 | 0 | 0 | 100% consumed & ACKed |
| `PARENT_FINALIZED` | 39 | 0 | 0 | 0 | 39 | 0 | Ranh giới downstream (chưa có consumer ở Bước 4) |
| `OFFICIAL_EVALUATION_COMMITTED` | 1 | 0 | 0 | 0 | 1 | 0 | Ranh giới downstream từ `4B-2` (`7f269de1-...`) |

### Ranh giới ngoài phạm vi Bước 4
- Chưa có consumer cho `PARENT_FINALIZED` (39) và `OFFICIAL_EVALUATION_COMMITTED` (1).
- Chưa triển khai auto-retry `generation + 1` (`EXECUTION_BUILD_MAX_ATTEMPTS` giữ fail-closed ở `1`).
- Chưa kiểm thử tải dài / nhiều host vật lý thật (phiên này cô lập `host-agent-02` bằng private mount namespace trên cùng VM `nb`).
