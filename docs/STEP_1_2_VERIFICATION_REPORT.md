# Báo cáo nghiệm thu & kiểm chứng — Bước 1 & Bước 2 (Execution Pipeline)

- **Ngày chốt:** 23/12/2026
- **Kho lưu trữ:** `judge-system-monorepo`
- **Môi trường kiểm chứng:** Backend Node.js (`dist/src/server.js`) + PostgreSQL; VM UTM Ubuntu `linux/arm64` (`nb`, non-root `uid=1000`, `judge-host-agent.service` `active`/`running`, `fencingEpoch=12`, mTLS port `5002`, Btrfs + `containerd` `gcc:14-bookworm`)
- **Kết luận tổng quát:**
  - **Milestone 1 (`TASK 62.2-5..10`) & P0:** Đã đóng (`MILESTONE_1_CLOSED`).
  - **Bước 1 (Acceptance):** **PASS** — bảo toàn legacy khi tắt cờ, tạo atomic 5 bảng, idempotency và phát hiện xung đột payload.
  - **Bước 2 (Execution Management, Dispatch, `CANCEL_BUILD` & Reclaim Lease):** **PASS** — đã vá lỗi raw SQL, nối vòng lặp nền `build-dispatcher.loop.ts` vào `server.ts` và kiểm chứng live E2E.

---

## 1. Bước 1 — Tiếp nhận yêu cầu thực thi (Acceptance)

| Hạng mục | Kết quả | Bằng chứng kiểm chứng |
| --- | --- | --- |
| Chặn khi tắt feature flag | **PASS** | `canonicalEnabled: false` trả `503:CANONICAL_EXECUTION_DISABLED`. |
| Tạo execution nguyên tử (5 bảng) | **PASS** | `executionId: becaaf68-1b1e-47b3-8ec6-40bf4acf6885` tạo đúng `executions: 1`, `build_jobs: 1`, `build_attempts: 1`, `artifacts: 1`, `outbox: 1`. |
| Idempotent replay | **PASS** | Retry cùng `idempotencyKey` + payload trả đúng `executionId` cũ (`step1_idempotentReplayMatch: true`). |
| Xung đột payload | **PASS** | Trùng `idempotencyKey` khác payload trả `409:IDEMPOTENCY_CONFLICT`. |
| Pin digest toolchain | **PASS** | Yêu cầu cấu hình `EXECUTION_CPP_IMAGE_DIGEST` / `EXECUTION_PYTHON_IMAGE_DIGEST`. |

---

## 2. Bước 2 — Execution Management, Dispatch & Reclaim Lease

| Hạng mục | Kết quả | Bằng chứng kiểm chứng |
| --- | --- | --- |
| Phát hiện job cần dispatch | **PASS** | `listDispatchableBuildJobs` nhìn thấy ngay job từ Bước 1 (`step2_visibleInDispatcher: true`). |
| Thực thi `build-worker` trên UTM (`linux/arm64`) | **PASS** | `attemptId: d9364a81-02e1-40cc-b970-a34f3729c342`, `runId: 2fae1fb8-10e4-490d-ae95-b461653cd2c4`, `buildStatus: "SUCCEEDED"`, `EXIT_CODE=0`. |
| Luồng `CANCEL_BUILD` → Auto-Settle | **PASS** | `commandId: df5caf68-70db-4b09-ba28-fc058415c1b1` → `host-agent` ACK & báo cáo evidence → `settlement-reconciler` tự đưa `host_agent_commands` và `host_launch_grants` về `SETTLED` trong ~1s, ghi `runtime_settlement_evidence` (`SETTLED`) và `fencedAt`/`terminationVerifiedAt`. |
| Vòng lặp nền Dispatcher & Reclaim Lease | **PASS** | `startBuildDispatcherLoop` (`backend/src/services/build/build-dispatcher.loop.ts`) nối vào `backend/src/server.ts` (`BUILD_DISPATCHER_ENABLED=true`, non-overlapping tick, `unref()`, `close()` sạch). |
| Kiểm chứng live E2E `reclaimExpiredBuildLeases` | **PASS** | Vòng lặp nền tự fence attempt hết hạn (`scanned: 1, fenced: 1, cancelCommandsEnqueued: 1, failed: []`), chuyển grant sang `CANCEL_REQUESTED` (có `cancelRequestedAt`), enqueue đúng 1 lệnh `CANCEL_BUILD` (`reason: RECOVERY`), gọi lại idempotent (`cancelCommandsEnqueued: 0`). |

### Các bản vá đã áp dụng trong đợt kiểm chứng
1. **`backend/src/services/build/build-dispatcher.service.ts`:**
   - Vá `enqueueCancelBuildCommand`: bổ sung `"commandId"`, `"deliveryCount"`, `"stateVersion"`, `"createdAt"`, `"updatedAt"` và ép kiểu enum PostgreSQL.
   - Vá `reclaimExpiredBuildLeases`: bổ sung `"cancelRequestedAt"`, `"updatedAt"`, ép kiểu `"HostLaunchGrantStatus"`, đổi mặc định `cancellationReason` sang `'RECOVERY'` (khớp enum `HostAgentCancellationReason`).
2. **`backend/src/services/build/build-dispatcher.loop.ts` & `backend/src/server.ts`:**
   - Thêm vòng lặp nền `startBuildDispatcherLoop` và đóng sạch trong `shutdown()`.
3. **`sandbox/worker/internal/build/input.go`:**
   - Hỗ trợ `linux/arm64` cho môi trường dev/compatibility trên UTM.

---

## 3. Hạng mục chuyển sang giai đoạn tiếp theo (P2)
- Báo kết quả build & upload/xác minh artifact (`execution_artifacts`: `BUILDING` → `READY`/`FAILED`).
- Auto-settle cho nhánh hoàn tất bình thường (`BUILD_COMPLETE`: `CONSUMED` → `SETTLED`).
- Đồng bộ tự động `build_attempts.settlementStatus`, đóng `build_jobs` và giải phóng `execution_reservations` sau settle.
- Bộ test âm (compile fail, cancel giữa chừng, quota Btrfs) và nghiệm thu trên Linux `amd64`.
