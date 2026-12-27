# BƯỚC 2 — QUẢN LÝ THỰC THI & ĐIỀU PHỐI (EXECUTION MANAGEMENT & DISPATCH)

**Dự án:** Judge System Monorepo — Khóa luận tốt nghiệp  
**Ngày nghiệm thu:** 27/12/2026  
**Branch:** `backend-dev`  
**HEAD:** `47e4b42089d2ee44babe4c1f424fc1166c15ec84`  
**Trạng thái:** `STEP_02_LOCAL_ACCEPTANCE_PASS_WITH_DOCUMENTED_BOUNDARIES` — toàn bộ kiểm thử tự động (Backend unit, PostgreSQL integration, Redis integration, Go `-race`) đều PASS trên môi trường local/disposable; các ranh giới chưa nối dây hoặc chưa chạy live được liệt kê tường minh ở Mục 6.

## 1. Mục tiêu và phạm vi

Bước 2 bao phủ vòng đời điều phối sau cổng tiếp nhận Bước 1: bảo toàn state machine trong PostgreSQL, outbox/dispatch `BuildRequested` sang SQS, scheduling theo pool/profile/capability/capacity, worker claim có fencing, gia hạn lease (`RenewBuildLease`), fail-closed retry budget, cơ chế hủy/thu hồi lease (`closeParentGate`, `reclaimExpiredBuildLeases`, `CANCEL_BUILD`), và kiểm thử hồi quy liên thông.

Phạm vi nghiệm thu này **không** tuyên bố hoàn tất Orchestrator/Finalizer nối sau tầng Build, HTTP Stop API, auto-retry đa `BuildAttempt`, hoặc kiểm chứng live đa worker / `linux/amd64` production.

## 2. Các commit thuộc Bước 2 (`3fdad85` → `HEAD`)

| Commit | Nội dung |
|---|---|
| `3fdad85` | feat(execution): make target platform configurable via EXECUTION_TARGET_PLATFORM |
| `cd35a86` | fix(build): harden lease reclaim grant discovery and isolate dispatcher tests |
| `7e93ce2` | feat(build): add canonical SQS build outbox publisher and wire server loop |
| `4cc8915` | feat(build-worker): add SQS build command consumer loop |
| `67473e2` | fix(build-worker): fail closed on rejected lease renewal responses |
| `c463c99` | test(backend): update pinned postgres:15-alpine image ID to 15.20 |
| `47e4b42` | fix(config): fail closed EXECUTION_BUILD_MAX_ATTEMPTS to 1 |

*(Lưu ý: các thay đổi chính trực tiếp trong phiên nghiệm thu Bước 2 là `67473e2`, `c463c99` và `47e4b42`.)*

## 3. Các bản vá và thay đổi đã chốt

1. **Go Worker fail-closed khi gia hạn lease (`67473e2`, `GAP-04`):**
   - Sửa `sandbox/worker/cmd/build-worker/main.go`, thêm `lease_renew.go` và `lease_renew_test.go`.
   - Hủy `workCtx` ngay khi `RenewBuildLease` trả disposition không phải `CLAIMED` (`STALE`, `CONFLICT`, `GATE_CLOSED`, `UNSPECIFIED`), thiếu `leaseUntilUnixMs`, lệch `fencingGeneration`, hoặc lỗi RPC.
   - Bổ sung cờ `reportAccepted` để lỗi renew phút chót sau khi `ReportBuildResult` đã được Backend chấp nhận không ghi đè kết quả báo cáo.
2. **Cập nhật digest ghim `postgres:15-alpine` (`c463c99`):**
   - Cập nhật dòng 91 trong `backend/tests/migrations.integration.test.mjs` từ `sha256:4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c` sang image cục bộ hiện có `sha256:9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1` (`PG_VERSION=15.20`, `linux/arm64`), giữ nguyên assertion `strictEqual`.
   - Giữ nguyên script lịch sử `scripts/task-62.2-6b-postgres-acceptance.sh` và docs `TASK_62.2-6..9`.
3. **Fail-closed `EXECUTION_BUILD_MAX_ATTEMPTS = 1` (`47e4b42`):**
   - Thêm kiểm tra tại `readEnvironment` trong `backend/src/config/env.ts` chặn mọi giá trị khác `1` kèm unit test trong `backend/tests/build-outbox-publisher.test.mjs`.
   - Lý do: `reportBuildResult` hiện chuyển `build_jobs.status` sang `FAILED` mà không giảm `retryBudget` hay tạo `BuildAttempt` generation tiếp theo, trong khi `admission-quota.ts` (dòng 20, 132) chỉ nhả quota khi `FAILED` và `retryBudget = 0`.
   - Không sửa `backend/src/services/execution/acceptance.service.ts` để giữ nguyên hợp đồng `buildMaxAttempts` qua `settings` được kiểm thử tại `migrations.integration.test.mjs` (dòng 3237–3298).

## 4. Kết quả kiểm thử (trên `HEAD 47e4b42`)

Tất cả suite Backend chạy cô lập với `env -i` và `DOTENV_CONFIG_PATH=/dev/null`. Các container tạm đều xác nhận `CONTAINERS_CLEAN_AND_PRESERVED`.

| Hạng mục | Kết quả | Thời gian | Evidence |
|---|---|---|---|
| `npm run typecheck` (`tsc --noEmit`) | PASS | — | `/Users/nbao/step-02-2f-regression.6r5xnH` |
| `npm run db:validate` (`prisma validate`) | PASS | — | `/Users/nbao/step-02-2f-regression.6r5xnH` |
| `npm run build` (`tsc -p tsconfig.json`) | PASS | — | `/Users/nbao/step-02-2f-regression.6r5xnH` |
| 16 file unit test Backend (`tests/*.test.mjs`) | **71/71 pass** (0 fail, 0 skipped) | `3269.93ms` | `/Users/nbao/step-02-2f-regression.6r5xnH` |
| `npm run test:migrations` (`postgres:15-alpine`, `15.20`) | **1/1 pass** (0 fail, 0 skipped) | `19712.66ms` | `/Users/nbao/step-02-2f-migrations.qa4j8R` |
| `redis.integration.test.mjs` (`redis:7-alpine`) | **1/1 pass** (0 fail, 0 skipped) | `1408.55ms` | `/Users/nbao/step-02-2f-redis.SCYm24` |
| Go `go vet ./...` và `go test -race -count=1 -timeout 120s ./...` | **6/6 package có test pass** (10 package không có test) | — | `/Users/nbao/step-02-2f-regression.6r5xnH` |

- Tổng test Backend: **18/18 file** (`73/73` test pass, 0 fail, 0 skipped).
- Trước đó ở Phase 2D: bản vá `GAP-04` pass `go test -race -count=1` cho `kltn-worker/cmd/build-worker` (`1.620s`, backup `/Users/nbao/step-02-2d-gap04.gH6P3m`), `test:migrations` pass `1/1` (`19288.47ms`, backup pin `/Users/nbao/step-02-2d-pg-pin.s71Q7Q`).
- Trước đó ở Phase 2E: 4 file unit test liên quan (`build-dispatcher`, `build-outbox-publisher`, `build-transaction-primitives`, `metrics`) pass `18/18` (`2340.40ms`, backup `/Users/nbao/step-02-2e-env-guard.Mi41sa`).
- `proto:check` không chạy lại vì `proto/` không thay đổi từ `0688d57`.

## 5. Xác minh các điểm nghiệp vụ & bất thường (`k1`–`k4`)

- **`k1` — `interactive_executions.status` giữ `BUILDING` sau khi `build_jobs` terminal:** Đúng ranh giới kiến trúc hiện tại. `compareAndSetParent` (`execution-persistence.ts:362`), `closeParentGate` (`:383`) và `finalizeParent` (`:678`) đều có `0` caller trong `backend/src/`. `reportBuildResult` cố ý không tự cập nhật parent.
- **`k2` — `PARENT_CANCELLATION_REQUESTED` trong `execution_outbox`:** Hiện chưa có consumer đọc event này (`build-outbox-publisher.service.ts` chỉ lọc `BuildRequested` tại dòng 104, 146, 420). Đường hủy build hiện chạy độc lập qua bảng `host_agent_commands` (`CANCEL_BUILD` do `closeParentGate` chèn tại `execution-persistence.ts:459–467`).
- **`k3` — Vai trò `BUILD_DISPATCHER_ENABLED` vs `BUILD_OUTBOX_PUBLISHER_ENABLED`:** Trong `build-dispatcher.loop.ts`, `runDispatchTick` chỉ log scan, `runReclaimTick` gọi `reclaimExpiredBuildLeases`, còn `runOutboxPublishTick` (`BUILD_OUTBOX_PUBLISHER_ENABLED`) mới publish SQS.
- **`k4` — Contract `RenewBuildLease` / `ClaimResponse`:** Giữ nguyên Backend trả `STALE`/`CONFLICT` qua `LeaseResponse.disposition`; chưa thêm `renewal_sequence` vào `ClaimResponse` cho tới khi bật reattachment `ALREADY_CLAIMED`.
- **Toàn vẹn `completedAt` và `settlementStatus`:** Cả 2 nhánh `SUCCEEDED` (`1032, 1044`) và `FAILED` (`1076, 1087`) trong `reportBuildResult` đều set `completedAt = now`. Chỉ 3 nơi cập nhật `build_attempts.settlementStatus = 'SETTLED'` (`launch-grant.service.ts:353, 447` và `settlement-reconciler.ts:308`). Trigger `guard_reservation_transition` (`migration.sql:1341–1360`) chặn release/revoke reservation `CLAIMED` khi attempt chưa `SETTLED`.

## 6. Ranh giới kiến trúc, hạng mục còn mở & chưa chạy live

1. **Chưa có Orchestrator/Finalizer sau Build (`k1`):** chưa có caller gọi `compareAndSetParent`/`finalizeParent`.
2. **Chưa có HTTP Stop route và consumer `PARENT_CANCELLATION_REQUESTED` (`k2`):** `backend/src/routes/student/submission.routes.ts` hiện chỉ có `POST /run`, `POST /run-problem`, `POST /`.
3. **Auto-retry đa `BuildAttempt`:** tạm khóa fail-closed ở `EXECUTION_BUILD_MAX_ATTEMPTS = 1` để tránh rò rỉ quota; chưa triển khai decrement `retryBudget` và tạo attempt `generation + 1`.
4. **Queue lệnh build & DLQ trong `docker/elasticmq.conf`:** mới khai báo `judge-jobs`/`judge-results` (+ `-dlq`, `maxReceiveCount = 3`); chưa khai báo queue/DLQ tương ứng cho `BUILD_COMMAND_QUEUE_URL` (chưa chốt quy ước tên). Publisher outbox hiện tự retry backoff tối đa `60s` kèm log cảnh báo `build_outbox_publish_retry_threshold`.
5. **Lưu ý SQL `execution_runtime_settlement` (`migration.sql:1376–1397`):** dùng `bool_or(...)`, rơi vào `'SETTLED'` nếu execution không có dòng attempt nào (thực tế luồng acceptance luôn tạo `build_attempts` generation 1 nên chưa phát sinh).
6. **`GAP-05` (`ReportBuildResult` gRPC):** giữ theo ghi nhận kiểm tra Bước 2, cần rà/đóng ở phase hardening riêng (không sửa trong Bước 2).
7. **Kịch bản chưa chạy live:**
   - 2 Go worker cùng tranh 1 message SQS (`duplicate` delivery live);
   - 2 job build liên tiếp trên live stack;
   - `BUILD_DISPATCHER_ENABLED=true` (scan/reclaim live);
   - `CANCEL_BUILD` live từ `closeParentGate` tới Host Agent;
   - Xác minh containerd v2 và `linux/amd64` dedicated (đang theo dõi ở Bước 3 / `n3`).
8. **File untracked `docs/STEP_01_EXECUTION_REQUEST_ACCEPTANCE.md` (`k5`):** hiện còn untracked (`264` dòng, ngày `26/12/2026`, `HEAD 3fdad8595ed15591625e5f733bdf78c4e4969510`), chờ quyết định commit tách riêng hoặc lưu trữ.
