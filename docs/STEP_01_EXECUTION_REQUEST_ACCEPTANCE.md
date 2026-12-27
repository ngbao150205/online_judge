# BƯỚC 1 — TIẾP NHẬN YÊU CẦU THỰC THI (EXECUTION REQUEST ACCEPTANCE)

**Dự án:** Judge System Monorepo — Khóa luận tốt nghiệp  
**Ngày nghiệm thu:** 26/12/2026  
**Branch:** `backend-dev`  
**HEAD:** `3fdad8595ed15591625e5f733bdf78c4e4969510`  
**Trạng thái:** `STEP_01_FUNCTIONAL_ACCEPTANCE_PASS` — kết quả được ghi nhận trong phạm vi test chức năng local/disposable.

## 1. Mục tiêu và phạm vi

Bước 1 là cổng tiếp nhận yêu cầu chạy và chấm mã nguồn. Backend phải xác thực danh tính, kiểm tra dữ liệu đầu vào, giới hạn tần suất gửi request, kiểm tra cấu hình toolchain và quyền tiếp nhận tải, rồi ghi nhận một execution bền vững cùng các bản ghi cần thiết cho giai đoạn Build. Một yêu cầu được chấp nhận phải trả về định danh execution để các bước tiếp theo có thể xử lý và theo dõi. Yêu cầu không hợp lệ, xung đột idempotency hoặc không đủ điều kiện không được tạo dữ liệu nghiệp vụ dở dang.

Phạm vi nghiệm thu này tập trung vào **canonical execution acceptance**, không phải quá trình biên dịch/chạy chương trình hoặc chấm điểm hoàn chỉnh. Các đường legacy có kiểm thử hồi quy trong phạm vi suite backend.

## 2. Các loại yêu cầu thực thi

| Loại | HTTP endpoint | Nghiệp vụ | Snapshot | Kết quả tiếp nhận |
|---|---|---|---|---|
| PLAYGROUND | POST /api/submissions/run | Chạy mã nguồn trong playground, có custom input theo hợp đồng hiện hành | Không tạo testcase snapshot | HTTP 202, executionId |
| PROBLEM_TRIAL | POST /api/submissions/run-problem | Chạy thử bài toán; không nhận stdin lúc tạo trial nếu hợp đồng yêu cầu gửi input sau khi session bắt đầu | Chỉ public testcase hợp lệ | HTTP 202, executionId |
| PROBLEM_SUBMIT | POST /api/submissions | Nộp bài chính thức để chấm | Public và hidden testcase hợp lệ | HTTP 202, executionId và thông tin submission theo API |

Trong canonical flow, Playground và Trial không tự tạo bản ghi nộp bài chính thức như Submit. Hidden testcases không được lộ qua response tiếp nhận. Toolchain/runtime digest và policy liên quan được gắn với execution/build theo hợp đồng, nhằm duy trì tính nhất quán cho các giai đoạn xử lý tiếp theo.

## 3. Luồng nghiệp vụ và kiến trúc

```mermaid
flowchart TD
    A[Client gửi execution request] --> B[Authentication và session]
    B --> C[Redis rate limit theo User ID]
    C --> D[Validation payload]
    D --> E[Controller xác định loại execution]
    E --> F[Canonical acceptance service]
    F --> G{Idempotency receipt}
    G -->|Replay hợp lệ| H[HTTP 202 với executionId cũ]
    G -->|Cùng key khác payload| X[HTTP 409]
    G -->|Yêu cầu mới| I[Kiểm tra feature flag và toolchain]
    I --> J[PostgreSQL transaction]
    J --> K[Snapshot và admission quota theo nghiệp vụ]
    K --> L[Parent BuildJob Attempt Artifact Receipt Outbox]
    L --> M[Commit]
    M --> N[HTTP 202 với executionId]
    M --> O[BuildRequested outbox cho giai đoạn tiếp theo]
    B -->|Không hợp lệ| P[HTTP 401]
    C -->|Vượt giới hạn| Q[HTTP 429]
    C -->|Redis unavailable| R[HTTP 503]
    D -->|Dữ liệu lỗi| S[HTTP 400]
    I -->|Không đủ điều kiện| T[Từ chối theo mã lỗi nghiệp vụ]
    J -->|Transaction lỗi| U[Rollback]
```

Sơ đồ mô tả logic nghiệp vụ ở mức khái quát, không thay thế thứ tự lock nội bộ của service. Luồng idempotency replay của canonical acceptance có thể trả về execution đã được tiếp nhận ngay cả khi feature flag tương ứng vừa bị tắt; authentication và rate limit ở lớp HTTP vẫn được áp dụng.

### 3.1. Các bước xử lý

1. Client gửi HTTP request với payload nghiệp vụ, session cookie và Idempotency-Key cho canonical flow.
2. Middleware kiểm tra session, danh tính hiện tại và quyền truy cập; không tin User ID do client tự khai.
3. Redis rate limiter đếm request theo User ID với ngưỡng 30 request/60 giây, chung cho ba endpoint execution. Quá ngưỡng trả HTTP 429 và Retry-After; lỗi Redis trả HTTP 503 (fail-closed).
4. Validation kiểm tra JSON, ngôn ngữ, source code, dữ liệu đầu vào và định danh tài nguyên theo schema.
5. Controller định tuyến PLAYGROUND, PROBLEM_TRIAL hoặc PROBLEM_SUBMIT tới acceptance service.
6. Service xác định phạm vi idempotency (owner, request type, key) và request digest; replay cùng nội dung trả execution cũ, xung đột payload bị từ chối HTTP 409.
7. Request mới phải đáp ứng feature flag, cấu hình toolchain hợp lệ và điều kiện nghiệp vụ của problem.
8. Transaction PostgreSQL tạo immutable testcase snapshot và kiểm tra/reserve Checker admission work quota khi phù hợp; đảm bảo nhất quán dưới cạnh tranh dữ liệu.
9. Transaction ghi Parent, BuildJob, BuildAttempt, ExecutionArtifact, ExecutionRequestReceipt, ExecutionOutbox và các entity theo loại request. Lỗi trong transaction phải rollback.
10. Sau commit, HTTP 202 cho biết yêu cầu đã được hệ thống tiếp nhận, không phải chương trình đã build hoặc chạy thành công. Durable outbox BuildRequested làm đầu vào cho bước dispatch/build tiếp theo.

### 3.2. Công nghệ và trách nhiệm thành phần

| Thành phần | Công nghệ / cơ chế | Vai trò |
|---|---|---|
| API | Node.js v24.11.0, TypeScript, Express | HTTP routes, controller, xử lý lỗi |
| Authentication | JWT, HttpOnly session cookie, DB session | Xác định danh tính và trạng thái phiên |
| Validation | Request schema và middleware | Từ chối request không hợp lệ |
| Rate limit | Redis 7 Alpine, Lua atomic operation, TTL | Hạn chế request theo người dùng; fail-closed |
| Acceptance service | TypeScript domain service | Canonical request, feature flag, idempotency, policy/toolchain |
| Persistence | PostgreSQL 15 Alpine, Prisma ORM | Transaction, receipt, uniqueness, locking, snapshot |
| Admission quota | PostgreSQL durable work allocation | Giới hạn checker work units theo user/global |
| Outbox | PostgreSQL transactional outbox | Bảo toàn BuildRequested event cùng transaction |
| Test | Node.js test runner, TAP, HTTP thật | Regression, transaction integration, concurrency, fault-injection |
| Môi trường test | Docker Desktop, loopback random ports, disposable DB/Redis | Cô lập dữ liệu, kiểm soát cleanup |

### 3.3. Source code liên quan

- `backend/src/routes/student/submission.routes.ts`
- `backend/src/controllers/student/execution.controller.ts`
- `backend/src/controllers/student/submission.controller.ts`
- `backend/src/middlewares/auth.middleware.ts`
- `backend/src/middlewares/rate-limit.middleware.ts`
- `backend/src/services/execution/acceptance.service.ts`
- `backend/src/persistence/execution-persistence.ts`
- `backend/src/persistence/admission-quota.ts`
- `backend/src/validation/request.schemas.ts`
- `backend/prisma/schema.prisma`
- `backend/tests/migrations.integration.test.mjs`
- `backend/tests/redis.integration.test.mjs`

## 4. Phương pháp và kết quả nghiệm thu

| Phase | Nội dung | Kết quả |
|---|---|---|
| 1A | Source audit: route, controller, middleware, validation, idempotency, transaction/quota, feature flags, test inventory | Hoàn thành |
| 1B | Backend typecheck, build và regression | PASS — 37/37 TAP tests; 0 fail; 0 skip |
| 1C-A | Chuẩn bị HTTP acceptance và fixture/config | Hoàn thành |
| 1C-B | HTTP canonical acceptance thật, PostgreSQL/Redis disposable | PASS — 3/3 loại execution |
| 1D-A | PostgreSQL/Redis integration preflight, syntax, baseline, Docker isolation | PASS |
| 1D-B | Integration test PostgreSQL nguyên bản, gồm các assertion BE-2.2 | PASS — 1/1 test tổng hợp, 0 fail, 0 skip |
| 1D-C | Redis integration nguyên bản và HTTP rate limiting thực tế | PASS — 1/1 Redis regression; toàn bộ HTTP assertion đạt |
| 1E | Tổng hợp nghiệm thu Bước 1 | Báo cáo này đã được lập; owner cần đưa vào repo |

### 4.1. Phase 1B — Backend Regression

| File test | PASS | FAIL | SKIP |
|---|---:|---:|---:|
| auth-cookie.test.mjs | 3 | 0 | 0 |
| controllers.test.mjs | 14 | 0 | 0 |
| middleware.test.mjs | 2 | 0 | 0 |
| routes.test.mjs | 1 | 0 | 0 |
| services.test.mjs | 13 | 0 | 0 |
| hardening.test.mjs | 3 | 0 | 0 |
| health.test.mjs | 1 | 0 | 0 |
| **Tổng** | **37** | **0** | **0** |

Route suite xác minh 53 endpoint, 159 request kiểm tra access/dispatch và các assertion token lỗi/404. Đây là kiểm thử hồi quy sử dụng fixture/stub theo từng test, không đồng nghĩa tất cả endpoint đã được kiểm thử end-to-end với hạ tầng thật. Typecheck, build và source integrity đều PASS.

### 4.2. Phase 1C-B — HTTP canonical acceptance

Harness khởi tạo DB/Redis disposable, áp dụng đủ 15 migration và chạy HTTP app thực (không thay controller bằng mock). Hai người dùng đăng nhập thật bằng session cookie. Kết quả:

- Anonymous, invalid session, invalid JSON, empty source, invalid language và trial create-time stdin đều bị từ chối với mã phù hợp; không tạo Parent.
- Missing/malformed toolchain digest trả HTTP 503 và không ghi bản ghi acceptance.
- Playground Python, Trial C++ và Submit Python trả HTTP 202; đúng owner, type, source code, snapshot selection và BuildJob/toolchain binding.
- Không lộ hidden fixture qua response tiếp nhận.
- Replay trả cùng executionId; cùng key khác payload HTTP 409.
- Cùng idempotency key cho owner khác tạo execution khác.
- Feature flag tắt từ chối yêu cầu mới (503), nhưng replay canonical đã được chấp nhận trước đó vẫn trả 202.
- Kết quả cuối: 4 Parent, 4 BuildJob, 4 ExecutionRequestReceipt; cleanup PASS.

Các digest toolchain tại Phase 1C là giá trị fixture đúng định dạng SHA-256, không phải xác nhận image có thể chạy. Rate limiter được tắt có chủ đích tại phase này để kiểm tra nghiệp vụ acceptance độc lập; kiểm thử rate limit thật được thực hiện ở 1D-C. Các lần 1C ban đầu gặp lỗi cấu hình fixture và cú pháp harness; lần retest cuối đã PASS.

### 4.3. Phase 1D-B — PostgreSQL Transaction Acceptance

- Original pinned image được tìm thấy và sử dụng; original integration test được chạy không thay image pin.
- TAP: 1 test tổng hợp, 1 PASS, 0 FAIL, 0 SKIP, 0 CANCELLED; tổng thời gian 17.594779 giây.
- Test tổng hợp có các assertion migration, persistence primitives, BE-2.2 canonical acceptance và các phần Host Agent liên quan. Marker JHLP/2 coverage được in ra.
- Snapshot, concurrent idempotency, rollback, durable outbox, per-user/global admission quota được kiểm tra trong suite. Các đường lỗi cố ý có log BUILD_CLAIM_TRANSACTION_FAILED và DATABASE_UNAVAILABLE; TAP cuối xác nhận test thành công.
- Disposable cleanup, existing containers preserved, source integrity và working tree status preserved đều PASS.

Kết quả này là bằng chứng về hành vi transaction và các invariant được suite kiểm tra, không phải tuyên bố toàn bộ các milestone Host Agent hoặc các đường runtime production đã được nghiệm thu.

### 4.4. Phase 1D-C — Real Redis & Rate Limit

Original Redis integration test: 1/1 PASS, 0 FAIL, 0 SKIP, 0 CANCELLED; tổng thời gian 1.372533 giây. Kiểm thử atomic concurrent results, duplicate delivery, ownership và expiry.

| Case | Kết quả quan sát | Status |
|---|---|---|
| RL-01 | Redis integration nguyên bản | PASS |
| RL-02 | 30 request hợp lệ: 3 execution mới + 27 idempotent replays đều HTTP 202 | PASS |
| RL-03 | Request 31 HTTP 429 | PASS |
| RL-04 | Cả ba endpoint dùng chung counter theo người dùng | PASS |
| RL-05 | Retry-After header đúng trong cửa sổ giới hạn | PASS |
| RL-06 | User B vẫn gửi request hợp lệ HTTP 202 độc lập với User A | PASS |
| RL-07 | 35 request đồng thời có session hợp lệ và payload cố ý sai: 30 HTTP 400, 5 HTTP 429 | PASS |
| RL-08 | Đợi TTL rate window thật hết hạn, không rút ngắn TTL: request mới HTTP 202 | PASS |
| RL-09 | Dừng đúng Redis disposable: cả ba endpoint trả HTTP 503 RATE_LIMIT_UNAVAILABLE | PASS |
| RL-10 | Rate limit rejection, invalid body, outage và idempotent replay không tạo execution dư thừa | PASS |

HTTP 400 trong RL-07 là kết quả mong đợi của validation sau rate limiter, không phải test fail. Redis connection errors trong RL-09 là lỗi hạ tầng chủ động gây ra để xác minh fail-closed.

Quan sát thời gian trả 503 của ba request riêng lẻ: Playground 308 ms, Trial 1105 ms, Submit 1906 ms. Đây không phải kết quả benchmark hay SLA production.

**Final persistence counts — Phase 1D-C:**

| Entity | Count |
|---|---:|
| InteractiveExecution | 5 |
| BuildJob | 5 |
| BuildAttempt | 5 |
| ExecutionArtifact | 5 |
| ExecutionTestcaseSnapshot | 3 |
| ExecutionRequestReceipt | 5 |
| ExecutionOutbox | 5 |
| Submission | 1 |
| AdmissionWorkQuota | 2 |

Giải thích: User A tạo Playground/Trial/Submit (3), User B tạo Playground (1), User A tạo thêm Playground sau TTL expiry (1). Trial snapshot 1 public row và Submit snapshot 2 rows (public + hidden). AdmissionWorkQuota tồn tại ở Trial và Submit. Những yêu cầu không được chấp nhận và replay không làm tăng số bản ghi execution.

## 5. Ma trận Acceptance Criteria tổng hợp

Các mã AC dưới đây thuộc báo cáo Bước 1 này, không phải mapping chính thức AC-01–AC-17 của milestone Host Agent trước đó.

| ID | Tiêu chí | Bằng chứng | Kết quả |
|---|---|---|---|
| S1-AC01 | Auth/session, access và HTTP error contract | 1B, 1C-B, 1D-C | PASS |
| S1-AC02 | Validate request; rejected request không tạo dữ liệu | 1B, 1C-B, 1D-C | PASS |
| S1-AC03 | Ba canonical execution types trả HTTP 202 | 1C-B, 1D-C | PASS |
| S1-AC04 | Toolchain missing/malformed bị từ chối; digest được bind | 1C-B | PASS với fixture |
| S1-AC05 | Playground không snapshot; Trial public; Submit public + hidden | 1C-B, 1D-B, 1D-C | PASS |
| S1-AC06 | Hidden fixture không xuất hiện trong response acceptance | 1C-B | PASS |
| S1-AC07 | Replay, conflict, owner scope, concurrent idempotency | 1C-B, 1D-B, 1D-C | PASS |
| S1-AC08 | Feature flag gate cho request mới và replay đã accept | 1C-B, 1D-B | PASS |
| S1-AC09 | Snapshot consistency, invalid/oversized testcase conditions | 1D-B | PASS |
| S1-AC10 | Parent/build/attempt/artifact/receipt/outbox được ghi đúng nghiệp vụ | 1D-B, 1D-C | PASS |
| S1-AC11 | Atomic transaction và rollback khi thất bại | 1D-B | PASS |
| S1-AC12 | User và global durable checker admission quota | 1D-B, 1D-C | PASS |
| S1-AC13 | Fresh migration và legacy data preservation | 1C-B, 1D-B, 1D-C | PASS |
| S1-AC14 | Redis atomic results, duplicate delivery, owner/expiry | 1D-C | PASS |
| S1-AC15 | Shared rate limit 30 request/60 giây, Retry-After, per-user isolation | 1D-C | PASS |
| S1-AC16 | Concurrent limiter 35 requests; real TTL reset | 1D-C | PASS |
| S1-AC17 | Redis fail-closed và không tạo execution khi bị chặn | 1D-C | PASS |
| S1-AC18 | Source integrity và cleanup disposable | 1B, 1C-B, 1D-B, 1D-C | PASS trong phạm vi baseline đã kiểm tra |

## 6. Evidence và khả năng tái kiểm tra

Các path dưới đây là đường dẫn trên máy macOS của owner, không phải thư mục được trợ lý trực tiếp truy cập trong phiên lập báo cáo. Kết quả được tổng hợp từ source inventory, harness đã chuẩn bị và terminal logs do owner cung cấp.

| Phase | Evidence directory hoặc nguồn | Marker cuối |
|---|---|---|
| 1A | Source audit output do owner cung cấp | Audit complete |
| 1B | /Users/nbao/step-01-1b-regression.CO8oBK | STEP_01_PHASE_1B_BACKEND_REGRESSION_PASS |
| 1C-B | /Users/nbao/step-01-1c-http.PuvpjD | STEP_01_PHASE_1CB_HTTP_ACCEPTANCE_PASS |
| 1D-A | /Users/nbao/step-01-1d-preflight.AQRW11 | STEP_01_PHASE_1DA_PREFLIGHT_COMPLETED |
| 1D-B | /Users/nbao/step-01-1d-postgres.mcLpzB | STEP_01_PHASE_1DB_POSTGRES_ACCEPTANCE_PASS |
| 1D-C | /Users/nbao/step-01-1d-redis.tBCqDs | STEP_01_PHASE_1DC_REAL_REDIS_ACCEPTANCE_PASS |

**Log và manifest quan trọng:**

- Phase 1B: `source-before.txt` là baseline manifest của backend/src, backend/tests và backend/prisma.
- Phase 1C-B: `http-acceptance.log`, `migration.log`, `migrate-status.log`, `final-result.txt`.
- Phase 1D-B: `postgres-integration.log`, `executed-test-sha256.txt`, `postgres-image.txt`, `source-before.log`, `source-after.log`, `containers-before.txt`, `containers-after.txt`.
- Phase 1D-C: `redis-integration.log`, `rate-limit-acceptance.log`, `migration.log`, `migrate-status.log`, `images.txt`, `cleanup.log`, `source-after.log`, `final-result.txt`.

| Artifact | SHA-256 |
|---|---|
| step-01-1c-http-retest.sh | ebaf25d9e95ed27f6c1364c837589418242b89772ec93dcf986280fa6a399bc8 |
| step-01-1d-redis-acceptance.sh | 68204f1759e92cef0f5dfbf98f458ef19f0a227a43f006b1da69adf615d845fb |
| backend/tests/migrations.integration.test.mjs | 6efe3f4687b8e1bbb8c1fd65dd8a28e3924c74b7e6825638cc062b1f152f84b2 |
| backend/tests/redis.integration.test.mjs | 864670fe99f83953741584ffc17ff6291fb0446dbcc3e51bcaca6800dfe14700 |
| PostgreSQL 1D-B original pinned image | 4d19eae3dfa404d597863062ea78fcf2874839e43ea13b5e04716d57aa081c2c |
| PostgreSQL 1C/1D-C image | 9b8a3e9df409af98166c2faa940273f65a7a09fe4d5639c12027106aaaf3f8c1 |
| Redis 1C/1D-C image | 7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe |

PostgreSQL acceptance run ID 1D-B: `66463c7bbf3042029f00c4217895e57d`. Docker server: 29.0.1. Dung lượng macOS cuối 1D-C: 26 GiB khả dụng.

Nghiệm thu dựa trên các log và marker đã gửi; raw evidence vẫn cần lưu tại máy owner để kiểm tra độc lập khi bàn giao. Không đưa token, password, DB connection string hoặc secrets vào báo cáo công khai.

## 7. Giới hạn nghiệm thu và phần việc chưa thực hiện

- Không có benchmark tải dài hạn, stress test nhiều người dùng, SLA hoặc xác nhận tài nguyên production.
- Chưa nghiệm thu việc dispatch end-to-end BuildRequested tới Build Worker trong bước này; receipt/outbox persistence không đồng nghĩa message delivery/execution thành công.
- Chưa nghiệm thu việc pull đúng toolchain, compile/run code thật, artifact transport, runtime isolation, Checker execution và final verdict end-to-end.
- Không xác nhận Linux amd64 Host Agent, SO_PEERCRED, Containerd production, Kubernetes/EKS deployment, autoscaling, Redis/PostgreSQL HA hay production rollout qua Bước 1.
- Không bật feature flags production hoặc thay đổi migration/source/config production trong harness. Source baseline và working-tree status được kiểm tra trong phạm vi manifest đã có. Working tree có thể chứa thay đổi sẵn có và không được khẳng định là sạch.
- Những case lỗi ban đầu của các harness trong quá trình nghiệm thu không bị xóa khỏi lịch sử; các lần retest cuối cung cấp bằng chứng PASS.
- Phase 1D-B bao gồm JHLP/2 assertions, nhưng việc đóng nghiệm thu milestone TASK 62.2-6/62.2-7/62.2-9 riêng cần đối chiếu acceptance criteria và hồ sơ chính thức của từng milestone; báo cáo này không tự đóng các milestone đó.

## 8. Kết luận và handoff

Căn cứ dữ liệu nghiệm thu cung cấp ngày 26/12/2026, các phase bắt buộc của Bước 1 đã đạt. Backend tiếp nhận đúng ba loại yêu cầu canonical, xác thực và validate request, chống tạo trùng, áp dụng rate limit fail-closed và lưu bền vững execution cùng dữ liệu liên quan bằng transaction PostgreSQL.

**Kết luận:** `STEP_01_FUNCTIONAL_ACCEPTANCE_PASS`.

**Handoff:** Các execution mới và durable BuildRequested event đã sẵn sàng làm đầu vào cho giai đoạn điều phối/dispatch tới Build Pool. Bước tiếp theo cần đối chiếu thiết kế chính thức của pipeline để xác định chính xác nhiệm vụ dispatch, claim, retry, lifecycle và acceptance criteria; không mặc định rằng việc phát event/worker thực thi đã nghiệm thu chỉ vì outbox đã được ghi thành công.

**Closure:** Báo cáo đã lập theo bằng chứng được cung cấp. Owner cần lưu file tại `docs/STEP_01_EXECUTION_REQUEST_ACCEPTANCE.md`, kiểm tra Git diff và quyết định commit theo quy trình riêng. Không thực hiện commit/push tự động.
