# Tình trạng triển khai các chức năng của hệ thống

**Ngày rà soát:** 02/11/2026
**Phạm vi:** đối chiếu mục tiêu đề tài với mã nguồn, cấu hình, test và tài liệu trong repository.
**Cách hiểu trạng thái:** “Đã triển khai” nghĩa là có luồng chức năng trong mã nguồn; chỉ ghi “đã kiểm thử” khi có test hoặc minh chứng tương ứng. Việc có cấu hình Docker/AWS không tự chứng minh hệ thống đã được đưa lên Internet công khai.

## Kết luận

Các luồng sản phẩm cốt lõi đã được triển khai: tài khoản, ngân hàng bài tập, workspace Python/C++, chạy thử/nộp bài, chấm bằng testcase, lưu lịch sử, tiến độ và giao tiếp bất đồng bộ với worker. Backend dùng PostgreSQL/Redis/AWS SQS; worker Go tạo Docker sandbox riêng cho từng tác vụ.

Những khoảng trống lớn nhất hiện nay là **triển khai và nghiệm thu môi trường Internet**, **tự động co giãn worker**, **đánh giá tải**, **đánh giá định lượng chất lượng AI**, và một số hạng mục hardening/UX của sandbox. Trong repo có phương án kiến trúc cloud và hướng dẫn chạy Docker, nhưng chưa có bằng chứng về endpoint public, DNS/TLS, hạ tầng cloud được quản lý bằng IaC hoặc kết quả autoscaling.

## 1. Đã triển khai trong mã nguồn

| Chức năng | Cách hoạt động và công cụ | Mã nguồn / bằng chứng |
| --- | --- | --- |
| Đăng ký, đăng nhập, hồ sơ, đổi/quên mật khẩu, OTP và session | Frontend React/TypeScript gọi API Express. Backend dùng xác thực cookie `HttpOnly`, mật khẩu băm, session lưu PostgreSQL, OTP có thời hạn và giới hạn request qua Redis. Google OAuth và gửi email hoạt động khi cấu hình Client ID/SMTP hợp lệ. | `frontend/src/pages/`; `backend/src/routes/auth.routes.ts`; `backend/src/services/auth/`; `backend/src/middlewares/auth.middleware.ts`; `backend/src/middlewares/rate-limit.middleware.ts` |
| Quản trị người dùng | API quản trị được bảo vệ bằng xác thực và role ADMIN; hỗ trợ quản lý tài khoản và soft delete để giữ liên kết lịch sử. | `backend/src/routes/admin.routes.ts`; `backend/src/routes/admin/user.routes.ts`; `backend/src/controllers/admin/user.controller.ts`; `backend/src/services/user.admin.service.ts` |
| Ngân hàng bài tập, category, difficulty và roadmap | Backend cung cấp API đọc cho người học và API quản trị; Prisma/PostgreSQL lưu bài, testcase, danh mục và lộ trình. Testcase được version/bảo vệ khi đã có lịch sử; các tài nguyên liên quan lịch sử dùng chính sách hạn chế xóa. | `backend/src/routes/student/`; `backend/src/routes/admin/`; `backend/src/services/problem.*.service.ts`; `backend/src/services/roadmap.*.service.ts`; `backend/prisma/` |
| Viết/chạy Python và C++ | Frontend có workspace/editor và chọn ngôn ngữ. API xác thực, kiểm tra dữ liệu rồi gửi tác vụ; Go worker chọn executor và chạy trong container theo ngôn ngữ. Có thể mở rộng ngôn ngữ bằng executor/image/checker mới, nhưng hiện hai ngôn ngữ này là phạm vi đã có. | `frontend/src/components/workspace/`; `frontend/src/components/workspace/services/executionService.ts`; `backend/src/services/execution/`; `sandbox/Dockerfile.python`; `sandbox/Dockerfile.cpp`; `sandbox/worker/internal/` |
| Ba luồng chạy/nộp bài | **PLAYGROUND:** chạy với stdin do người dùng nhập, lưu lịch sử trong PostgreSQL. **PROBLEM_TRIAL:** chạy các testcase công khai, trạng thái tạm lưu Redis có TTL. **Nộp chính thức:** tạo submission, kết quả testcase và outbox trong transaction PostgreSQL rồi chấm cả testcase public/hidden theo cấu hình bài. | [SUBMISSION_FLOWS.md](SUBMISSION_FLOWS.md); `backend/src/services/execution/`; `backend/src/services/submission/`; `frontend/src/components/workspace/services/submissionService.ts` |
| Kết quả biên dịch, chạy và testcase | Worker/backend phân loại CE, RE, WA, TLE, MLE, AC và lỗi hệ thống; trả trạng thái cùng kết quả testcase theo chính sách endpoint. Hidden testcase không được dùng ở luồng trial. | `sandbox/worker/internal/`; `backend/src/services/submission/result.service.ts`; `backend/src/utils/submission-status.ts` |
| Lịch sử, tiến độ và bảng xếp hạng | Lịch sử Playground và submission chính thức lưu PostgreSQL; Trial có TTL trong Redis. Backend tổng hợp tiến độ roadmap và leaderboard từ dữ liệu submission; dashboard lấy thống kê vận hành từ database/queue/heartbeat. | `backend/src/services/execution/history.service.ts`; `backend/src/services/submission/history.service.ts`; `backend/src/services/roadmap.student.service.ts`; `backend/src/services/leaderboard.service.ts`; `backend/src/services/dashboard.service.ts` |
| Xử lý job bất đồng bộ và chịu lỗi | PostgreSQL transactional outbox giữ job cần gửi; maintenance worker dispatch tới AWS SQS, retry/backoff và reconciliation; Go worker nhận job, chạy sandbox, gửi result; backend consumer cập nhật kết quả. Có heartbeat và DLQ monitoring. | `backend/src/services/outbox.service.ts`; `backend/src/services/judge-queue.service.ts`; `backend/src/workers/`; `sandbox/worker/cmd/worker/main.go`; `DOCKER.md` |
| Sandbox và giới hạn tài nguyên cơ bản | Mỗi tác vụ có Docker container riêng: CPU 1 core, memory/swap limit, PID limit 64, không network, bỏ Linux capabilities, root filesystem read-only, `no-new-privileges`, tmpfs cho workspace. Worker đọc cgroup v2 metrics nếu môi trường cung cấp. | `sandbox/worker/internal/executor/docker_runtime.go`; `sandbox/Dockerfile.python`; `sandbox/Dockerfile.cpp` |
| AI giải thích lỗi | Có service gọi provider HTTP tương thích Chat Completions, timeout, giới hạn kích thước phản hồi và xử lý lỗi provider. Chỉ hoạt động khi cấu hình URL/model và credential cần thiết. Phản hồi AI là gợi ý, không thay thế kết quả chấm. | `backend/src/services/ai.service.ts`; `backend/src/routes/student/ai.routes.ts`; `frontend/src/components/workspace/services/aiService.ts` |
| Chạy stack và kiểm thử tích hợp cục bộ | Docker Compose chạy frontend, backend, PostgreSQL, Redis và sandbox worker; SQS dùng AWS trong Compose chính. Script deploy kiểm tra queue, backup và chạy migration; bộ test có stack riêng dùng ElasticMQ và volume độc lập. | `docker-compose.yml`; [DOCKER.md](DOCKER.md); `docker/deploy.sh`; `docker/backup.sh`; `docker/test.sh`; `docker/compose.test.yml`; `docker/smoke-test.mjs`; `docker/reliability-test.mjs`; `docker/outbox-test.mjs` |

### Công cụ chính đang dùng

- **Frontend:** React, TypeScript, Vite; giao tiếp HTTP với backend.
- **Backend:** Node.js, TypeScript, Express 5 theo ES Modules; Prisma làm ORM/migration.
- **Dữ liệu:** PostgreSQL là nguồn dữ liệu bền vững; Redis cho dữ liệu tạm, rate limit và heartbeat.
- **Queue:** AWS SQS cho job/result; PostgreSQL outbox giúp lưu việc cần dispatch trước khi gửi queue.
- **Chấm mã:** Go worker, Docker Engine, image riêng cho Python/C++; container tạm theo từng tác vụ.
- **Kiểm thử:** Node test runner cho backend; Go tests cho executor/matcher; script Docker cho kiểm thử tích hợp và luồng end-to-end.

## 2. Đã triển khai một phần, cần hoàn thiện hoặc nghiệm thu

| Hạng mục | Đã có | Phần còn thiếu / cần làm rõ |
| --- | --- | --- |
| An toàn sandbox | Đã có các giới hạn Docker/cgroup nêu trên và xử lý timeout/memory. | Chưa thấy seccomp profile riêng được đóng gói trong repo; hiện cần xác minh Docker default profile trên host. Chưa có báo cáo pentest độc lập. Worker có quyền truy cập Docker socket nên máy chạy worker phải được cô lập. |
| Output quá lớn | stdout/stderr được giới hạn buffer 64 KiB mỗi luồng, đồng thời tiếp tục drain để tránh tăng RAM vô hạn. | Vượt ngưỡng hiện chưa có trạng thái Output Limit Exceeded (OLE) riêng dễ hiểu; cần chốt cách kết thúc tiến trình, trạng thái API và nội dung hiển thị. Giới hạn buffer không tự chứng minh workload đã bị dừng ngay khi vượt ngưỡng. |
| Đo tài nguyên | Worker đọc peak memory/CPU từ cgroup v2 và trả metrics nếu runtime hỗ trợ. | Môi trường không có counter phù hợp có thể không trả được số đo; cần ghi rõ null/không khả dụng. Cần thống nhất wall time với CPU time và kiểm tra trên đúng kernel/runtime triển khai. |
| Gợi ý AI | Có tích hợp provider HTTP và gọi được khi cấu hình endpoint/model/credential. | Input hiện chủ yếu là ngôn ngữ, mã nguồn và thông báo lỗi; chưa có bộ benchmark lỗi chuẩn/rubric để đánh giá độ chính xác, tính hữu ích hoặc việc tránh đưa lời giải hoàn chỉnh. Cấu hình provider thật cần kiểm tra riêng. |
| Google OAuth và email OTP | Luồng code có sẵn. | Phụ thuộc Google OAuth consent/client configuration, origin/redirect phù hợp, và SMTP credentials. Có mã nguồn không đồng nghĩa provider production đã hoạt động. |
| Dashboard vận hành | Có trạng thái submission, worker heartbeat, thông tin queue/DLQ/outbox và một số metrics hiện tại. | Chưa có lịch sử scale event/biểu đồ năng lực worker theo thời gian; chưa phải hệ thống observability cloud đầy đủ với retention, alarm và tracing xuyên suốt. |
| Cài đặt, backup và khôi phục local | Có Compose, migration, backup script và hướng dẫn restore. | Backup local không thay thế backup database cloud. Chưa có bằng chứng diễn tập restore định kỳ trên môi trường production/cloud hoặc số liệu RPO/RTO. |
| Kiểm thử chức năng | Có backend route/middleware/controller/service/health/hardening tests; có Go executor/matcher tests và Docker integration stack riêng. | Chưa bao phủ đầy đủ provider bên ngoài, tải lớn, mọi kịch bản vận hành cloud hoặc người dùng thực. Các con số PASS ghi trong tài liệu trước đây là kết quả tại thời điểm chạy; cần chạy lại và lưu log nếu dùng làm minh chứng hiện tại. |

## 3. Chưa triển khai hoặc chưa có bằng chứng triển khai

| Hạng mục mục tiêu | Hiện trạng theo repository | Công việc để hoàn thành |
| --- | --- | --- |
| Sản phẩm truy cập qua Internet bằng endpoint chính thức | Có hướng dẫn Docker local và AWS SQS; [DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md) là tài liệu đề xuất, chưa phải cấu hình triển khai. Repo chưa chứng minh domain/endpoint public, DNS, TLS hoặc cloud hosting đang hoạt động. | Chọn AWS architecture, tạo hạ tầng, cấu hình DNS/HTTPS/cookie/proxy, deploy frontend/API/database/cache/worker, rồi lưu endpoint và kết quả smoke test từ mạng Internet. Nếu nhóm đã làm thủ công ngoài repo, bổ sung bằng chứng và runbook. |
| Cloud infrastructure as code và pipeline phát hành | Không thấy bộ IaC/pipeline thể hiện đầy đủ VPC, IAM, database/cache, frontend/API, worker, secrets và rollout. | Chọn Terraform/CDK/CloudFormation, quản lý hạ tầng theo môi trường, build/push image, migration một lần, health gate và rollout/rollback. |
| Worker autoscaling | Compose hiện có sandbox-worker chạy theo số replica cấu hình tĩnh. SQS depth/age và heartbeat là dữ liệu quan sát, không tự tăng/giảm worker. | Triển khai compute hỗ trợ Docker daemon do nhóm quản lý (phương án đề xuất là EC2 Auto Scaling Group riêng); đặt min/max và policy từ backlog/age; xử lý draining; ghi scale event; thử scale-out/scale-in. |
| Đánh giá tải và hiệu năng | Chưa thấy bộ k6/Locust/Artillery hay báo cáo load test trong repo. | Tạo kịch bản tải tăng, ổn định, burst và giảm tải; đo p50/p95/p99, queue wait, throughput, lỗi, CPU/RAM và thời gian scale. |
| Đánh giá chất lượng phản hồi AI | Chưa thấy dataset/rubric hoặc kết quả định lượng. | Chuẩn bị tập lỗi lập trình có đáp án/nhận xét chuẩn, chấm độ đúng và hữu ích, lưu phiên bản model/prompt và công bố giới hạn. |
| Đánh giá với người học | Chưa thấy kịch bản usability, phiếu khảo sát hoặc tổng hợp kết quả. | Nếu điều kiện cho phép, thử với nhóm người học; đo khả năng hoàn thành tác vụ, độ rõ kết quả chấm và mức hữu ích của gợi ý. |
| Ngôn ngữ lập trình ngoài Python/C++ | Chưa có executor/image/formatter/checker thứ ba trong cấu hình hiện tại. | Chọn ngôn ngữ tiếp theo, xây image tối thiểu, đặt resource policy, tích hợp worker và thêm test cho compile/runtime/TLE/MLE. |
| Báo cáo nghiệm thu cloud/khôi phục/vận hành | Có kế hoạch kiến trúc và hướng dẫn local, nhưng chưa có tài liệu kết quả về endpoint công khai, chi phí thực, backup cloud/restore drill, logs/alarms và rollout thật. | Sau khi triển khai, ghi kiến trúc thực tế, endpoint, cấu hình đã ẩn secret, chi phí theo giả định/ngày đo, backup/restore và kết quả kiểm thử. |

## Luồng xử lý tổng thể hiện tại

~~~mermaid
flowchart LR
    U[Người học / React] --> API[Express API]
    API --> PG[(PostgreSQL)]
    API --> R[(Redis)]
    API --> O[Outbox]
    O --> SQS[AWS SQS job queue]
    SQS --> W[Go worker]
    W --> D[Docker sandbox Python / C++]
    W --> RS[AWS SQS result queue]
    RS --> C[Backend result consumer]
    C --> PG
    C --> R
    API --> U
~~~

Trong Compose chính, API/result consumer/maintenance cùng chạy trong backend; worker là service riêng. Database và Redis là container local. Sandbox Python/C++ được tạo tạm cho job, không phải container thường trực của Compose. Xem chi tiết ba luồng tại [SUBMISSION_FLOWS.md](SUBMISSION_FLOWS.md) và hướng dẫn vận hành tại [DOCKER.md](DOCKER.md).

## Thứ tự hoàn thiện đề xuất

1. **Triển khai môi trường Internet:** chốt domain, region, ngân sách, hạ tầng, secrets, TLS, database/cache, queue, logs và backup; deploy một luồng Python/C++ end-to-end từ Internet.
2. **Tự động co giãn worker:** chọn compute có Docker daemon do nhóm quản lý; triển khai scale theo backlog/queue age; thêm draining, scale events và kiểm thử burst.
3. **Khép các thiếu hụt sandbox:** xác minh seccomp thực tế, định nghĩa OLE, kiểm thử hành vi bất thường và ghi ranh giới bảo mật của Docker socket.
4. **Đo kiểm và đánh giá:** chạy load test, benchmark AI, restore drill và usability test nếu có điều kiện; lưu dữ liệu có thể tái lập.
5. **Cập nhật tài liệu nghiệm thu:** thay trạng thái “chưa có bằng chứng” bằng kết quả thật, endpoint và phiên bản triển khai; không ghi nhận đề xuất thiết kế như chức năng đã chạy.

## Tài liệu và mã nguồn tham chiếu

- [README.md](README.md) — giới thiệu và hướng dẫn thành viên chạy hệ thống.
- [DOCKER.md](DOCKER.md) — Compose, AWS SQS, migration, backup/restore và kiểm thử local.
- [DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md) — kiến trúc cloud đề xuất và tiêu chí nghiệm thu.
- [SUBMISSION_FLOWS.md](SUBMISSION_FLOWS.md) — request, response và luồng chạy/nộp bài.
- [backend/README.md](backend/README.md) — kiến trúc và trách nhiệm các tầng backend.
- `backend/tests/` — test HTTP, middleware, controller, service và integration có điều kiện.
- `sandbox/worker/internal/executor/` và `sandbox/worker/internal/matcher/` — runtime sandbox và so sánh kết quả.
- `docker/` — script deploy, backup, smoke, reliability và integration stack cô lập.

## BE-2.1 / BE-2.2 implementation review — 10/12/2026

**Trạng thái: APPROVED — IMPLEMENTATION BASELINE.** Đã đối chiếu implementation BE-2.1/2.2 với toàn bộ baseline BE-1.3.1–BE-1.3.7. Trong phạm vi persistence, acceptance/snapshot, Admission Quota release/recovery/audit và metrics hiện có, không phát hiện mâu thuẫn correctness cần chặn phê duyệt. Các protocol/runtime được baseline quy định nhưng chưa thuộc implementation BE-2.1/2.2 vẫn là công việc của milestone sau.

Regression gần nhất: `npm run typecheck`, `npm run build`, `npm run test:migrations` (PostgreSQL disposable: 1 PASS), `npm test` (38 PASS, 0 FAIL, 2 opt-in SKIP) và `npm run test:redis` (1 PASS). Migration fixture xác nhận dữ liệu legacy được giữ nguyên; các kiểm tra controller/result giữ đường Legacy Submission riêng. `/metrics` chỉ expose counter tổng hợp, không gắn execution ID hoặc error message và chỉ chấp nhận kết nối từ loopback/private network.

Phạm vi phê duyệt này là implementation baseline cho persistence, acceptance/quota và metrics đã triển khai; không xác nhận các runtime worker của BE-1.3 đã hoàn tất. Build Worker/S3 Artifact execution, Interactive WebSocket/gRPC runtime, Checker scheduler/task execution, autoscaling và official projection vẫn thuộc milestone tiếp theo. Canonical feature flags vẫn tắt theo cấu hình mặc định. Lượt rà soát không chạy migration trên database dùng chung, không bật flags, commit hoặc push.

## TASK 62.2-7 — Cancellation authority & durable cancellation command — 19/12/2026

**Trạng thái: `TASK_62.2-7_INTEGRATION_PASS`.** Đã hoàn tất cập nhật `closeParentGate` để chuyển `HostLaunchGrant` đang mở sang `CANCEL_REQUESTED` và sinh durable `HostAgentCommand` (`CANCEL_BUILD`) trong cùng transaction (`backend/src/persistence/execution-persistence.ts`). Trong `launch-grant.service.ts`, khóa `worker_registrations` đã đổi từ `FOR UPDATE` sang `FOR NO KEY UPDATE` để triệt tiêu deadlock `40P01` với FK `FOR KEY SHARE`, đồng thời ánh xạ `CANCEL_REQUESTED` (khi parent gate đã đóng/hết hạn/không còn active) sang `409 PARENT_GATE_CLOSED`. Dòng log debug tạm ở `private-server.ts` đã được hoàn nguyên.

Kiểm chứng: `cd backend && npm run build` (0 errors), `tests/migrations.integration.test.mjs` trên PostgreSQL cô lập (`pass 1 / fail 0 / skipped 0`, 17.3s), và backend regression suite `npm test` với clean env (`pass 56 / fail 0 / skipped 2`). Chi tiết tại [docs/TASK_62.2-7_ACCEPTANCE.md](docs/TASK_62.2-7_ACCEPTANCE.md).

## TASK 62.2-8 — CANCEL_BUILD command dispatch & idempotent ack — 19/12/2026

**Trạng thái: `TASK_62.2-8_INTEGRATION_PASS`.** Đã thêm `backend/src/services/host-agent/command.service.ts` (`pollHostAgentCommands`, `acknowledgeHostAgentCommand`) dùng `settings.db.$transaction` và gắn 2 route mTLS `/internal/host-agent/v1/commands/poll` và `/internal/host-agent/v1/commands/:commandId/ack` vào `private-server.ts`. Đảm bảo at-least-once delivery qua `commandCursor`/`deliveryCount`, chặn stale `fencingEpoch` (`409 STALE_AGENT_INSTANCE`), và ack idempotent không ghi đè `acknowledgedAt`.

Kiểm chứng: `cd backend && npm run build` (0 errors) và `tests/migrations.integration.test.mjs` trên PostgreSQL cô lập (`pass 1 / fail 0 / skipped 0`, 19.7s). Chi tiết tại [docs/TASK_62.2-8_ACCEPTANCE.md](docs/TASK_62.2-8_ACCEPTANCE.md).

## TASK 62.2-9 — CANCEL_BUILD settlement report & grant settlement — 19/12/2026

**Trạng thái: `TASK_62.2-9_INTEGRATION_PASS`.** Đã bổ sung `reportHostAgentCommandSettlement` và `settleHostAgentCommand` trong `backend/src/services/host-agent/command.service.ts`, đồng thời gắn route mTLS `/internal/host-agent/v1/commands/:commandId/settlement-report` vào `private-server.ts`. Đảm bảo kiểm tra stale `fencingEpoch`, replay idempotent theo `evidenceDigest`/`evidenceReference`, chặn xung đột bằng chứng (`409 SETTLEMENT_EVIDENCE_CONFLICT`), kiểm tra đủ bộ 3 trường evidence theo `host_launch_grants_settlement_evidence_check` + FK `runtime_settlement_evidence` (`guard_settlement_evidence_identity`), và đóng đồng thời `HostAgentCommand` + `HostLaunchGrant` sang `SETTLED`.

Kiểm chứng: `cd backend && npm run build` (0 errors) và `tests/migrations.integration.test.mjs` trên PostgreSQL cô lập (bao gồm cả `settlement-report` lẫn `settleHostAgentCommand`). Chi tiết tại [docs/TASK_62.2-9_ACCEPTANCE.md](docs/TASK_62.2-9_ACCEPTANCE.md).

## TASK 62.2-10 — Go host-agent control client commands integration — 19/12/2026

**Trạng thái: `TASK_62.2-10_PASS`.** Đã tích hợp 3 method mTLS `PollCommands`, `AckCommand`, và `ReportCommandSettlement` trong `sandbox/worker/internal/hostagent/backend_control_client.go` khớp chặt với Zod schema phía backend (`strictUnmarshal`, validate `fencingEpoch`, `afterCursor`, `limit`, UUID, digest SHA-256, `evidenceReference`). Đã thêm contract test `sandbox/worker/internal/hostagent/backend_control_commands_test.go` cho cả vòng đời `poll → ack → settlement-report`, validate fail-closed, và xử lý `409 SETTLEMENT_EVIDENCE_CONFLICT`.

Kiểm chứng: `cd sandbox/worker && go test -v ./internal/hostagent/...` (`PASS`, `0.464s`). Chi tiết tại [docs/TASK_62.2-10_ACCEPTANCE.md](docs/TASK_62.2-10_ACCEPTANCE.md).
