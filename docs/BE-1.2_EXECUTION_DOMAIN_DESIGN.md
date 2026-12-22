# BE-1.2 – Thiết kế Execution Domain mới

> Trạng thái: tài liệu thiết kế, chưa triển khai. Không thay đổi source code, Prisma Schema hoặc database.

## A. Tổng quan Domain mới

`InteractiveExecution` là Parent Execution cho ba loại nghiệp vụ. Mỗi execution đi qua Build Worker Pool riêng. Khi artifact đã `READY`, Backend dispatch Interactive và Checker độc lập; Checker chỉ được tạo cho Trial/Submit. Checker có thể hoàn tất trước Interactive và kết quả phải được thông báo ngay. Parent chỉ terminal khi tất cả nhánh bắt buộc terminal.

Cả ba loại đều có Terminal Input tùy ý cho Interactive Process. Trial/Submit đồng thời có Checker Input lấy từ testcase snapshot. Hai loại input không giao nhau: Terminal Input không phải testcase, không dùng để xác định verdict; Checker stdout/stderr không stream lên Terminal. Public testcase có thể dùng cho suggestion UI, nhưng suggestion không tự gửi input và không thay thế input người dùng. Interactive và Checker dùng cùng artifact nhưng chạy trong process/container riêng biệt, với stdin/stdout và giới hạn riêng.

| Execution Type | Build | Interactive Process | Checker |
|---|---|---|---|
| `PLAYGROUND` | Có | Có | Không |
| `PROBLEM_TRIAL` | Có | Có | Public testcase |
| `PROBLEM_SUBMIT` | Có | Có | Public + Hidden testcase |

```mermaid
flowchart LR
  FE[Frontend] --> API[Backend API]
  API --> P[(InteractiveExecution)]
  P --> BO[Build Outbox / Queue]
  BO --> BP[Build Worker Pool]
  BP -->|compile once| ART[(Private Artifact Storage)]
  BP -->|READY + checksum| API
  API --> IO[Interactive Outbox]
  API --> CO[Checker Outbox]
  IO --> IQ[Interactive Queue]
  CO --> CQ[Checker Task Queue]
  ART --> IP[Interactive Worker Pool]
  ART --> CP[Checker Worker Pool]
  IP --> SES[(InteractiveSession)]
  SES -->|Interactive stdout/stderr| FE
  FE -->|Terminal stdin/control| SES
  CP --> CT[CheckerTask: bounded parallelism]
  CT --> CR[Task verdict / metrics]
  CR -->|notify immediately| FE
  SES --> AGG[Parent Aggregator]
  CR --> AGG
  AGG --> FR[(ExecutionFinalResult)]
```

Pools (Build, Interactive, Checker) có capacity, concurrency, backlog, scheduling, limits và autoscaling độc lập. Số Worker, Session, CheckerTask đang chạy và process thực tế là các đại lượng khác nhau. Không đặt con số concurrency production trong tài liệu này; cần benchmark trước.

## B. Danh sách Prisma Model đề xuất

| Model | Vai trò | Quyết định |
|---|---|---|
| `InteractiveExecution` | Parent, owner, problem, source, limits và lifecycle tổng. | Model trung tâm. |
| `InteractiveSession` | Metadata một runtime process/session trên Interactive Pool. | Tách khỏi Parent. |
| `CheckerExecution` | Quản lý một lượt chấm và phạm vi testcase. | Không tạo cho Playground. |
| `CheckerTask` | Một testcase snapshot, lease/retry và kết quả cuối. | Gộp result vào task trong phiên bản đầu. |
| `ExecutionArtifact` | Metadata một artifact version/build attempt private dùng chung. | Prisma model đề xuất; bytes ở object storage. Parent→Artifact là OPEN: 1:0..1 hoặc 1:N ArtifactVersion. |
| `ExecutionFinalResult` | Snapshot trạng thái hai nhánh và verdict tổng hợp. | Tách khỏi Parent lifecycle. |
| `ExecutionEvent` | Sequence/replay metadata cho stream. | Tùy chọn; chỉ cần nếu cần replay output sau reconnect. |

Không tạo `CheckerResult` riêng ở phiên bản đầu. Có thể xem xét `CheckerTaskAttempt` sau nếu cần audit đầy đủ từng retry.

## C. Bảng trường dữ liệu Model

### InteractiveExecution

| Trường | Bắt buộc | Mục đích |
|---|---:|---|
| `id` | Có | UUID/ULID Parent ID. |
| `userId` | Có | Owner, FK User. |
| `problemId` | Không | Null cho Playground không gắn bài. |
| `submissionId` | Không | Bridge tới Submission chính thức. |
| `executionType` | Có | `PLAYGROUND`, `PROBLEM_TRIAL`, `PROBLEM_SUBMIT`. |
| `status` | Có | Parent lifecycle: `CREATED`, `BUILDING`, `DISPATCHING`, `RUNNING`, `STOPPING`, `COMPLETED`, `CANCELLED`, `EXPIRED`, `INTERRUPTED`, `SYSTEM_ERROR`. |
| `language`, `sourceCode` | Có | Snapshot nguồn để chạy và audit. |
| `timeLimitMs`, `memoryLimitBytes`, `maxOutputBytes` | Có | Limits chuẩn hóa đơn vị. |
| `deadlineAt` | Có | Deadline reconciliation. |
| `createdAt`, `updatedAt` | Có | Audit và điều phối. |
| `startedAt`, `completedAt` | Không | Bắt đầu/kết thúc Parent runtime. |

Không lưu process/Docker handles trong DB. Không đặt `interactiveStatus`, `checkerStatus` hay `finalVerdict` thành bản sao mutable ở Parent; chúng thuộc child/final result.

### InteractiveSession

| Trường | Bắt buộc | Mục đích |
|---|---:|---|
| `id` | Có | Session ID. |
| `executionId` | Có | FK Parent. |
| `workerId` | Sau claim | Worker đang quản lý process. |
| `status` | Có | Session lifecycle: `PENDING`, `QUEUED`, `STARTING`, `RUNNING`, `WAITING_FOR_INPUT`, `STOPPING`, `COMPLETED`, `FAILED`, `CANCELLED`, `EXPIRED`, `INTERRUPTED`. |
| `startedAt`, `endedAt`, `lastActivityAt` | Tùy | Lifecycle/idle timeout. |
| `terminationReason` | Tùy | Process termination: `NORMAL_EXIT`, `RUNTIME_ERROR`, `TIMEOUT`, `MEMORY_LIMIT_EXCEEDED`, `OUTPUT_LIMIT_EXCEEDED`, `USER_CANCELLED`, `WORKER_LOST`, `SYSTEM_FAILURE`. Tách khỏi Session lifecycle. |
| `exitCode` | Tùy | Exit code thực tế; null nếu process không cung cấp exit code. |
| `technicalErrorCode`, `technicalErrorMessage` | Tùy | Lỗi kỹ thuật của worker/runtime/control plane, không dùng thay verdict hay termination reason. |
| `cpuTimeMs`, `wallTimeMs`, `memoryPeakBytes` | Tùy | Runtime metrics. |
| `lastSequence` | Tùy | Event replay/reconnect. |

`InteractiveExecution` là yêu cầu nghiệp vụ; `InteractiveSession` là runtime process. Parent còn tồn tại sau khi Session kết thúc nếu Checker vẫn chạy.

Mapping kết thúc process → Session lifecycle và termination reason:

| Process outcome | Session lifecycle | Termination reason | Exit code / technical error |
|---|---|---|---|
| `COMPLETED` bình thường | `COMPLETED` | `NORMAL_EXIT` | Lưu exit code nếu có; không có technical error. |
| `RUNTIME_ERROR` | `FAILED` | `RUNTIME_ERROR` | Lưu exit code và diagnostics; technical error chỉ khi phát sinh lỗi hạ tầng riêng. |
| `TIMEOUT` | `FAILED` | `TIMEOUT` | Exit code tùy runtime; không tự gán technical error. |
| `MEMORY_LIMIT_EXCEEDED` | `FAILED` | `MEMORY_LIMIT_EXCEEDED` | Lưu metrics; technical error chỉ nếu không xác minh được OOM do hạ tầng. |
| `OUTPUT_LIMIT_EXCEEDED` | `FAILED` | `OUTPUT_LIMIT_EXCEEDED` | Lưu output-limit event/metrics; không coi là system error. |
| `CANCELLED` theo user Stop | `CANCELLED` sau khi process dừng được xác nhận | `USER_CANCELLED` | Exit code có thể null; lỗi khi gửi/lệnh cancel thuộc technical error. |
| Worker/runtime infrastructure failure | `FAILED` | `SYSTEM_FAILURE` | `technicalErrorCode/Message` mô tả lỗi kỹ thuật. |
| Worker mất, không xác minh được process/session | `INTERRUPTED` | `WORKER_LOST` | Exit code thường null; lưu thông tin reconciliation ở technical error. |

Các giá trị trong bảng là mapping đề xuất giữa outcome và hai trường riêng, không phải bổ sung các termination reason vào Parent State Machine.

### CheckerExecution và CheckerTask

| Model | Trường quan trọng | Vai trò |
|---|---|---|
| `CheckerExecution` | `id`, `executionId`, `status`, `testcaseScope`, `parallelismLimit`, `retryLimit`, timestamps | Quản lý lượt chấm. Status: `PENDING`, `RUNNING`, `COMPLETED`, `COMPLETED_WITH_SYSTEM_ERRORS`, `FAILED`, `CANCELLED`, `INTERRUPTED`. Scope do Backend quyết định: Trial=`PUBLIC`, Submit=`PUBLIC_AND_HIDDEN`. |
| `CheckerTask` | `id`, `checkerExecutionId`, `testcaseId`, `testcaseVersion`, `snapshotHash`, `visibility`, `orderIndex`, `inputSnapshot`, `expectedOutputSnapshot`, `checkerType`, `status`, `attempt`, `leaseToken`, `leaseUntil`, `idempotencyKey`, `availableAt`, `executionTimeMs`, `cpuTimeMs`, `memoryPeakBytes`, `actualOutput`, `errorCode`, timestamps | Một testcase độc lập; lưu snapshot và kết quả cuối; retry có giới hạn. |

Task status: `PENDING`, `QUEUED`, `RUNNING`, `AC`, `WA`, `RE`, `TLE`, `MLE`, `OUTPUT_LIMIT_EXCEEDED`, `SYSTEM_ERROR`, `CANCELLED`, `INTERRUPTED`. Không có `CE`: compile chỉ xảy ra ở Build Pool; Build/Artifact báo compile error và ngăn cả hai nhánh khởi động. Task chưa chạy không được tính là WA. Terminal result bất biến; kết quả attempt cũ không ghi đè task đã terminal. Chỉ retry lỗi hạ tầng được policy cho phép, không retry WA/RE/TLE/MLE mặc định.

Phân loại lỗi: **program error** gồm RE/TLE/MLE/output limit; **system error** là lỗi worker/queue/runtime hạ tầng; **build error** là compile/runtime artifact preparation failure; **testcase configuration error** là snapshot/checker config không hợp lệ. Không gộp các nhóm này thành WRONG_ANSWER.

### ExecutionArtifact

| Trường | Bắt buộc | Mục đích |
|---|---:|---|
| `id`, `executionId` | Có | Artifact ID và Parent FK. |
| `language` | Có | Runtime/ABI. |
| `storageReference` | Có | Key/URI private storage. |
| `checksum` | Có | Integrity check trước khi dùng. |
| `status` | Có | `BUILDING`, `READY`, `FAILED`, `EXPIRED`, `DELETED`; compile error là nguyên nhân cụ thể của `FAILED`, không phải CheckerTask status. |
| `sizeBytes`, `expiresAt`, `createdAt`, `deletedAt` | Tùy | Dung lượng và lifecycle cleanup. |

Build Pool compile C++ một lần; Python source/package/runtime artifact cũng được chuẩn bị theo contract và kiểm checksum. Backend Node.js không compile/execute code người dùng.

### ExecutionFinalResult

| Trường | Bắt buộc | Mục đích |
|---|---:|---|
| `id`, `executionId` | Có | FK Parent, unique một final result. |
| `interactiveStatus` | Có | Snapshot terminal/current outcome của Interactive. |
| `checkerStatus` | Có | `NOT_REQUIRED`, `PENDING`, `RUNNING`, `COMPLETED`, `COMPLETED_WITH_SYSTEM_ERRORS`, `FAILED`, `CANCELLED`, `INTERRUPTED`. |
| `checkerVerdict` | Có thể | `ACCEPTED`, `WRONG_ANSWER`, `INCOMPLETE`, `SYSTEM_ERROR`, `NOT_EVALUATED`; chỉ tổng hợp khi đủ dữ liệu theo policy. |
| `finalVerdict` | Có thể | Có thể chưa xác định duy nhất nếu một nhánh lỗi/đang chạy; không tự suy diễn thành WA. |
| `summary`, `completedAt` | Tùy/Có | Counts an toàn và thời điểm chốt. |

## D. Sơ đồ quan hệ

```mermaid
erDiagram
  USER ||--o{ INTERACTIVE_EXECUTION : owns
  PROBLEM o|--o{ INTERACTIVE_EXECUTION : context
  SUBMISSION ||--o{ INTERACTIVE_EXECUTION : legacy_bridge_open_1to1_or_1toN
  INTERACTIVE_EXECUTION ||--o| INTERACTIVE_SESSION : has
  INTERACTIVE_EXECUTION ||--o| CHECKER_EXECUTION : has
  CHECKER_EXECUTION ||--|{ CHECKER_TASK : schedules
  TESTCASE ||--o{ CHECKER_TASK : source_reference
  INTERACTIVE_EXECUTION ||--o{ EXECUTION_ARTIFACT : builds_open_0to1_or_1toN
  INTERACTIVE_EXECUTION ||--o| EXECUTION_FINAL_RESULT : aggregates
```

ERD thể hiện các cardinality dạng 1:N như **phương án mở để hỗ trợ nhiều execution/artifact version**, không phải quyết định schema đã chốt. Các lựa chọn 1:1 được ghi kèm trong mục E; trước khi triển khai phải chọn một cardinality và đồng bộ FK/unique/index theo lựa chọn đó. Testcase snapshot là nguồn dữ liệu bất biến của task; FK tới Testcase phục vụ nguồn gốc/audit, không phải để Worker đọc dữ liệu mutable khi thực thi.

## E. Cardinality

| Quan hệ | Cardinality đề xuất | Ghi chú |
|---|---|---|
| User → InteractiveExecution | 1:N | User có nhiều lần chạy. |
| Problem → InteractiveExecution | 1:N; Parent 0..1 Problem | Playground có thể không gắn bài. |
| Parent → InteractiveSession | 1:0..1 | Phiên bản đầu một process. Nếu restart session cần audit thì đổi thành 1:N, chỉ một session active. |
| Parent → CheckerExecution | 1:0..1 | Playground không có Checker. |
| CheckerExecution → CheckerTask | 1:N | Một task cho mỗi testcase snapshot. |
| Parent → ExecutionArtifact | OPEN: 1:0..1 hoặc 1:N | 1:0..1 đơn giản hơn nhưng retry phải khóa việc ghi đè tới khi consumer dừng; 1:N ArtifactVersion cô lập retry và giữ artifact READY immutable, đổi lại thêm lifecycle/cleanup. ERD đang minh họa 1:N như phương án hỗ trợ version, chưa phải quyết định cuối. |
| Parent → ExecutionFinalResult | 1:0..1 | Unique Parent, tạo khi chốt kết quả. |
| Submission ↔ Parent | OPEN: 1:1 hoặc Submission 1:N Parent | 1:1 nếu một official Submission chỉ có đúng một Parent; Submission 1:N Parent nếu cho phép retry/re-execution gắn vào cùng bài nộp. Phải xác định execution nào là nguồn kết quả chính thức trước khi chọn. ERD minh họa phương án 1:N, chưa chốt. |

## F. Index và Unique Constraint

- `InteractiveExecution(userId, createdAt DESC)` cho history.
- `InteractiveExecution(status, deadlineAt)` cho reconciliation.
- `InteractiveExecution(problemId, createdAt DESC)` cho problem analytics.
- Unique `InteractiveExecution.submissionId` **chỉ nếu** chọn Submission↔Parent 1:1; bỏ unique nếu chọn một Submission có nhiều Parent, đồng thời cần quy tắc chọn Parent chính thức.
- Unique `InteractiveSession.executionId` nếu chỉ một session/Parent; index `(workerId, status)` cho worker monitor.
- Unique `CheckerExecution.executionId`.
- Unique `(checkerExecutionId, testcaseId, testcaseVersion)` để chống testcase task trùng.
- Unique `CheckerTask.idempotencyKey`; index `(status, availableAt, leaseUntil)` cho dispatcher claim.
- Unique `ExecutionArtifact.executionId` **chỉ nếu** chọn Parent 1:0..1 Artifact; bỏ unique và thêm index `(executionId, buildAttemptId)` nếu chọn 1:N ArtifactVersion. Cả hai phương án cần index `(status, expiresAt)` cho cleanup.
- Unique `ExecutionFinalResult.executionId`.
- Nếu có `ExecutionEvent`: unique `(executionId, sequence)`.

Index claim cần hiệu chỉnh theo SQL/query và tải đo được; không tạo concurrency production dựa trên giả định.

## G. Luồng Parent Execution

1. API xác thực owner, nhận type/problem/language/source/limits; server quyết định testcase scope.
2. Tạo Parent `CREATED` và outbox Build request trong transaction.
3. Parent chuyển `BUILDING`; Build Pool claim job bằng lease và build đúng một lần.
4. Build lỗi: Artifact `FAILED`, Parent có lỗi prerequisite; không khởi chạy Interactive/Checker.
5. Build thành công: lưu private artifact, checksum, TTL; Artifact `READY`.
6. Sau khi nhận Artifact READY, Backend thực hiện **một DB transaction**: tạo InteractiveSession; tạo CheckerExecution nếu Trial/Submit; tạo snapshot và CheckerTasks; tạo Interactive Outbox Event; tạo Checker Outbox Event. Với Playground chỉ tạo InteractiveSession và Interactive Outbox Event.
7. Interactive Dispatcher và Checker Dispatcher đọc outbox riêng, retry khi dispatch thất bại. Worker dùng ổn định `sessionId`/`taskId` và idempotency key nên retry dispatch không tạo process/task logic trùng. Parent ở trạng thái `RUNNING` khi nhánh bắt đầu.
8. Checker terminal trước Interactive: persist ngay, báo frontend ngay; Session tiếp tục chạy.
9. Parent terminal khi tất cả nhánh bắt buộc terminal. Stop chuyển Parent `STOPPING`, fan-out cancellation tới hai nhánh, sau reconciliation thành `CANCELLED`.

“Hai nhánh chạy đồng thời” được hiểu là dispatch đồng thời sau khi artifact READY; compile là prerequisite chung. Đây là cách duy nhất để bảo đảm artifact compile một lần dùng chung.

## H. Luồng Build

1. Backend ghi Build job vào outbox/queue, không chạy compiler.
2. Build Pool claim job, dùng build sandbox có resource limits.
3. C++: compile một lần; Python: chuẩn bị source/runtime artifact phù hợp.
4. Upload artifact private; tính checksum và verify upload.
5. Cập nhật Artifact `READY` hoặc `FAILED`, phát event cho Backend.
6. Khi `READY`, Backend tạo child records và hai outbox events trong cùng transaction như mục G. Nếu Build Worker mất kết nối, không tự chuyển process đang chạy sang worker khác; build job có thể retry idempotently. Mỗi attempt có định danh riêng; retry không ghi đè artifact READY đang được dùng. Orphan artifact được cleanup.
7. Artifact bất biến sau `READY`; cả Interactive và Checker verify checksum trước khi chạy và chỉ đọc artifact. Chỉ artifact `READY` được dispatch cho execution.

## I. Luồng Interactive

Interactive Pool có queue, capacity, concurrency và autoscaling riêng. Worker claim Session, xác minh artifact, khởi chạy process với limits, stream stdout/stderr theo sequence. Terminal stdin, close-stdin, stop và reconnect là event/session control, không phải testcase.

Interactive failure chỉ cập nhật Session và Parent aggregator; không hủy Checker. Worker mất kết nối không đồng nghĩa process có thể được khôi phục trên worker khác. Reconciliation đánh dấu `INTERRUPTED` khi không xác minh được process/session; không giả định process được migrate.

## J. Luồng Checker

Khi tạo CheckerExecution, Backend snapshot testcase bất biến trong transaction nhất quán:

- Trial: public testcase.
- Submit: public + hidden testcase.
- Playground: không tạo CheckerExecution.

Snapshot gồm `testcaseId`, `testcaseVersion` hoặc `snapshotHash`, `inputData`, `expectedOutput`, `checkerType`, `visibility`, `orderIndex`. Worker chỉ dùng snapshot, không đọc lại testcase mutable. Hidden input/expected output không xuất hiện trong API response hoặc Terminal. Public testcase metadata/input được phép dùng cho suggestion UI, nhưng suggestion không thay thế Terminal Input thực tế.

Task Queue lưu task chờ xử lý. Dispatcher dùng atomic claim/lease (lease token và expiration), giới hạn đồng thời trên ba tầng: **per execution**, **per user/tenant**, **global Checker Pool**. Claim phải kiểm tra quota ba tầng như một thao tác nhất quán; task không được dispatch nếu vượt một quota. Worker Capacity là số slot/process mà worker có thể thực thi; Worker count, Session count, running CheckerTask và process count là số liệu khác nhau. Idempotency key duy nhất cho execution/task/version chống duplicate. Terminal result bất biến, attempt/result cũ không ghi đè.

Backpressure: giữ backlog trong queue/DB; ngừng claim khi hết slot/quota; áp giới hạn backlog/request admission để không tạo process vô hạn theo số lần Run. Theo dõi backlog, queue age, slot khả dụng và resource utilization. Autoscaling tăng/giảm Checker Pool theo backlog và capacity riêng, nhưng không vượt quota global/resource budget. Scale-down drain task trước. Các threshold/concurrency production để OPEN tới benchmark.

Retry lỗi hạ tầng theo giới hạn/backoff; hết lượt đưa DLQ/`SYSTEM_ERROR`. Retry policy, DLQ retention và taxonomy cần chốt. Hidden snapshots chỉ truy cập từ Checker trusted worker; response Frontend không có hidden input/expected output. Resource-aware scheduling là hướng thiết kế: claim theo slot/RAM/CPU đã cấp, không chỉ theo queue length; công thức/threshold để benchmark và còn OPEN.

## K. Luồng Artifact

Artifact metadata lưu trong PostgreSQL; bytes lưu private object storage. Đây là phương án đề xuất vì metadata cần quan hệ Parent, trạng thái build, checksum, TTL và reconciliation, còn binary lớn không phù hợp DB.

Lifecycle: `BUILDING → READY → EXPIRED → DELETED` hoặc `BUILDING → FAILED`. Interactive/Checker tải cùng key/version, verify checksum, chỉ đọc. Cleanup sau khi Parent/nhánh terminal và TTL hết; cần idempotent delete và sweep orphan. TTL chính xác, mã hóa, storage provider và chính sách giữ khi retry/audit vẫn OPEN.

## L. Final Result Aggregation

Tách độc lập:

- **Parent Execution Status:** lifecycle tổng.
- **InteractiveSession Status:** process Terminal.
- **CheckerExecution Status:** lifecycle lượt chấm.
- **Checker Verdict:** kết quả đánh giá testcase.
- **ExecutionFinalResult:** snapshot hai nhánh và verdict tổng hợp.

| Interactive | Checker | Hành vi |
|---|---|---|
| Thành công | Tất cả AC | Parent hoàn tất; Checker verdict AC. |
| Thành công | Có WA | Parent hoàn tất; Checker verdict WA. |
| RUNTIME_ERROR | AC | Checker giữ AC; final result ghi rõ Interactive lỗi và Checker AC, không đổi Checker thành lỗi. |
| TIMEOUT | Đang chạy | Interactive terminal; Parent vẫn hoạt động, Checker tiếp tục và kết quả từng phần được thông báo. |
| INTERRUPTED | Checker hoàn thành | Checker result/verdict vẫn được giữ; Parent chờ nhánh Interactive được reconciliation thành terminal rồi tổng hợp riêng hai kết quả. |
| Bất kỳ | Một hoặc nhiều task SYSTEM_ERROR | Checker `COMPLETED_WITH_SYSTEM_ERRORS` nếu có kết quả hợp lệ và task system error; Checker `FAILED` nếu không thể tạo kết quả đáng tin cậy. Không coi task chưa chấm là WA. Final verdict duy nhất chưa được suy ra nếu policy chưa chốt. |
| Đang chạy | Đang chạy, user Stop | Parent `STOPPING`; dừng Interactive, hủy CheckerTask queued, gửi cancel cho running tasks và đối soát; chỉ finalize sau khi các nhánh/task đã được xử lý terminal. |
| Bất kỳ | Build thất bại | Artifact/Build status `FAILED` (compile error được phân biệt); không khởi chạy Interactive/Checker; Parent terminal prerequisite failure. |

Không gộp cả hai nhánh thành một status mơ hồ. Checker hoàn tất thì lưu và thông báo Frontend ngay cả khi Interactive còn RUNNING; Terminal tiếp tục hoạt động. Parent chưa terminal khi nhánh bắt buộc vẫn RUNNING/QUEUED. Stop là ngoại lệ có chủ đích: cancel mọi nhánh và chỉ chốt sau reconciliation. Policy official Submission đề xuất Checker quyết định điểm; Interactive là trải nghiệm Terminal, nhưng mapping vào `SubmissionStatus` cũ còn OPEN. Nếu một nhánh lỗi hệ thống, không kết luận WA. Build failure là prerequisite chung. Khi có nhiều lỗi hoặc dữ liệu chưa đủ, verdict cuối có thể là `INCOMPLETE`/`SYSTEM_ERROR` hoặc chưa chốt; policy chọn một phương án còn OPEN.

## M. Tương thích hệ thống cũ

| Model cũ | Bảo toàn và bridge |
|---|---|
| `PlaygroundRun` | Giữ nguyên records/API đọc; adapter/dual-read lịch sử. Execution mới liên kết hoặc map sang Parent mà không xóa lịch sử. |
| `Submission` | Giữ làm official submission chuẩn cho history, leaderboard và tiến độ; liên kết Parent qua bridge. |
| `SubmissionResult` | Giữ toàn bộ kết quả cũ; trong rollout có thể dual-write/bridge CheckerTask. |
| `OutboxJob` | Giữ job pending/leased; payload cũ tiếp tục được consumer tương thích xử lý. Job mới versioned. |
| `RoadmapProgress` | Cập nhật từ official Submission finalization đúng một lần. |
| Leaderboard | Tiếp tục dựa trên official ACCEPTED Submission; Trial/Interactive không tạo điểm official. |
| `AILog` | Giữ FK Submission; liên kết Parent mới là bổ sung tùy chọn, không thay dữ liệu hiện hữu. |

Rollout: schema additive → dual write/compatibility worker → đối chiếu kết quả/history/counts → chuyển read API → chỉ xem xét retire model cũ trong một quyết định riêng. Không xóa/đổi tên model trong BE-1.2.

## N. Rủi ro, OPEN và phạm vi BE-1.3

### Rủi ro và xử lý

- **Duplicate/late result:** idempotency key, unique constraint, transition có điều kiện; terminal state không bị ghi đè.
- **Mất worker/session:** heartbeat và reconciliation; đánh dấu `INTERRUPTED`, không giả định process tự migrate.
- **Stop:** cancellation fan-out, STOPPING state; hủy CheckerTask queued, gửi cancel tới task running, revoke lease an toàn, đối soát từng task/process; finalize sau khi các nhánh được xử lý terminal.
- **Snapshot lệch:** copy snapshot trong transaction/consistent snapshot khi tạo CheckerExecution; worker chỉ đọc snapshot.
- **Lộ hidden data:** snapshot/queue private, quyền worker tối thiểu, API chỉ trả verdict/summary được phép.
- **Overload:** quota ba tầng, bounded claim, backpressure, DLQ và autoscaling dựa metrics; không scale concurrency production khi chưa benchmark.
- **Artifact orphan/corrupt:** checksum, idempotent upload/delete và cleanup reconciliation.
- **Dispatch hai nhánh không nguyên tử:** sau Artifact READY, một transaction tạo InteractiveSession, CheckerExecution/tasks từ snapshot (nếu cần), Interactive Outbox Event và Checker Outbox Event. Dispatcher riêng retry độc lập; worker idempotent. Không dispatch trực tiếp giữa các DB writes.
- **Build retry ghi đè artifact:** mỗi Build Attempt có ID; artifact immutable sau READY; retry tạo artifact version mới, không sửa object đang dùng. Cleanup orphan bằng reconciliation.
- **Job chạy khi deploy:** versioned message, giữ consumer tương thích, drain hoặc để worker cũ hoàn tất trước khi retire schema/payload.
- **Sai progress/leaderboard:** Submission vẫn là nguồn official; finalization idempotent, transaction và đối chiếu trước cutover.

### OPEN trước BE-1.3

Các quyết định đã chốt và không còn là câu hỏi: Build Pool riêng; Checker hoàn tất trước Interactive phải thông báo Frontend ngay; testcase snapshot bất biến; CheckerTask gộp kết quả; ba worker pool độc lập; Interactive/Checker failure độc lập; Stop hủy cả Parent; worker mất không tự migrate process; reconciliation dùng `INTERRUPTED`.

Các mục còn OPEN:

1. Stream/control transport: WebSocket, SSE kết hợp HTTP hay giao thức khác; reconnect/replay guarantee.
2. Mapping `ExecutionFinalResult`/Checker verdict vào `SubmissionStatus` legacy và UI.
3. Quy tắc verdict khi Interactive lỗi nhưng Checker AC, có nhiều lỗi hệ thống, hoặc checker result chưa đủ; cần chọn verdict chưa xác định giữa các nhánh hợp lệ.
4. Storage provider, artifact TTL, retention, encryption và dọn artifact khi retry/audit.
5. Cardinality Parent→Artifact: 1:0..1 đơn giản hơn nhưng build retry phải chờ consumer dừng; Parent 1:N ArtifactVersion cô lập retry tốt hơn nhưng thêm schema/lifecycle. Cần chốt trước schema.
6. Bounded parallelism quota thực tế per execution/per user/global; xác định qua benchmark.
7. Retryable error taxonomy, backoff, attempt cap, DLQ retention và redrive.
8. Snapshot lưu ở PostgreSQL hay private object storage; transaction/consistency, dung lượng và retention.
9. Parent–Submission 1:1 hay Parent N:1; nếu cho phép nhiều Execution cho một Submission cần quy tắc chọn kết quả chính thức.
10. Session restart/reconnect semantics; Parent→Session 1:1 hay 1:N cho lịch sử restart.
11. Event/output retention, giới hạn output và có lưu terminal transcript hay không.
12. State Machine chi tiết, transition hợp lệ và xử lý Parent/branch `INTERRUPTED`.
13. Quy trình deploy/drain trong lúc Build/Interactive/Checker jobs đang chạy.

Các quyết định sau không còn OPEN: ba worker pool riêng; Terminal Input ở cả ba execution type và tách khỏi testcase; public/hidden snapshot bất biến; gộp CheckerResult vào CheckerTask; Checker báo frontend ngay khi hoàn tất; nhánh lỗi độc lập; Stop hủy toàn Parent; worker process không migrate; dùng reconciliation và `INTERRUPTED`.

### Phạm vi đề nghị cho BE-1.3

Thiết kế chi tiết state machine và contracts; chốt OPEN có ảnh hưởng schema; sau đó mới lập kế hoạch schema additive, API/events, worker protocol, migration/dual-run và rollout. BE-1.2 không triển khai các nội dung này.

## BE-1.2 Review Change Log

| STT | Nội dung | Trước hiệu chỉnh | Sau hiệu chỉnh |
|---:|---|---|---|
| 1 | Terminal Input | Tập trung mô tả stdin/session chung; chưa nêu rõ nghiệp vụ từng loại. | Chốt cả ba loại có Terminal tùy ý; Trial/Submit có Checker Input riêng; suggestion không thay input. |
| 2 | Worker Pools | Ba pool đã có nhưng Outbox hai nhánh chưa nguyên tử. | Thêm transaction tạo child records và hai Outbox Events, dispatcher độc lập, retry/idempotency. |
| 3 | Checker states | Có CE trong CheckerTask; status CheckerExecution chưa thống nhất. | Bỏ CE khỏi task; chuẩn hóa states và phân biệt build/program/system/config errors. |
| 4 | Snapshot | Có nội dung snapshot nhưng thiếu snapshot hash và storage consistency. | Thêm `snapshotHash`, immutable snapshot, worker không đọc testcase mutable; hidden data không lộ. |
| 5 | Scheduling | Nêu ba tầng quota và autoscale ở mức khái quát. | Làm rõ queue, atomic claim/lease, capacity, backpressure và resource-aware scheduling. |
| 6 | Stop/Failure | Nêu fan-out cancellation tổng quát. | Nêu hủy queued tasks, cancel running tasks, reconciliation và finalize sau xử lý terminal. |
| 7 | Artifact retry | Cardinality chưa rõ, retry overwrite risk chưa giải thích. | Nêu ArtifactVersion 1:N là phương án cần cân nhắc; bất biến, checksum, attempt ID và orphan cleanup. |
| 8 | Final result | Một số case chưa có; mapping lỗi hệ thống còn dễ hiểu thành verdict duy nhất. | Thêm đủ case INTERRUPTED, system errors, stop, build failure; verdict chưa rõ được giữ OPEN. |
| 9 | Legacy | Chưa nói rõ Submission là nguồn điểm/history official. | Khẳng định giữ model cũ; Submission tiếp tục chuẩn official, Trial/Playground không ảnh hưởng điểm. |
| 10 | OPEN list | Còn câu hỏi Terminal Input đã được chốt. | Loại quyết định đã chốt khỏi OPEN; thêm các lựa chọn ảnh hưởng schema/verdict còn cần quyết định. |

## BE-1.2 Remaining Blockers

- Chưa chốt mapping verdict hai nhánh sang `SubmissionStatus` và hành vi UI cho Interactive failure + Checker AC.
- Chưa chốt verdict khi Checker có system errors hoặc dữ liệu chưa đủ.
- Chưa chốt ArtifactVersion cardinality, storage provider/retention và snapshot storage.
- Chưa benchmarked concurrency/quotas, retry taxonomy/DLQ hoặc deploy-drain protocol.
- Chưa chốt transport stream/reconnect, session restart, event retention và Parent–Submission cardinality.

Các blockers này cần được quyết định trước khi đóng schema/API contract; không ngăn việc hoàn tất thiết kế BE-1.2.

## BE-1.2 Approval Checklist

| Hạng mục | Trạng thái |
|---|---|
| Execution Domain | PASS |
| Worker Pool | PASS |
| Terminal Input | PASS |
| Checker Domain | PASS |
| Parent Lifecycle | PARTIAL |
| Final Verdict | OPEN – cần chốt mapping/policy khi lỗi hệ thống hoặc dữ liệu chưa đủ |
| Dispatch Reliability | PASS – thiết kế transactional outbox hai nhánh |
| Artifact | OPEN – storage/retention và cardinality retry còn cần chốt |
| Snapshot | PASS – nội dung immutable đã chốt; storage backend còn OPEN |
| Legacy Compatibility | PASS – model cũ được giữ; Parent–Submission cardinality còn OPEN |

> Checklist tổng kết ở mục **Final Review Addendum** thay thế các trạng thái trong bảng checklist sơ bộ này.

### Final Review Addendum

#### Parent lifecycle: concept và state machine

Parent lifecycle concept đã được xác định: Parent điều phối Build, Interactive và Checker; trạng thái nhánh được lưu độc lập; Parent chỉ finalize khi mọi nhánh bắt buộc terminal, ngoại trừ Stop có quy trình cancellation rồi reconciliation. Parent State Machine chi tiết vẫn **OPEN**. Các transition chưa được đặc tả đầy đủ gồm: `CREATED → BUILDING`, build retry/timeout, `BUILDING → DISPATCHING`, dispatch một nhánh thành công nhưng nhánh kia lỗi, checker terminal trước interactive, stop trong mọi phase, expiry, interrupted branch và các quy tắc resume/finalize.

Interactive `INTERRUPTED` chỉ terminal hóa InteractiveSession. Nó không tự chuyển Parent sang `INTERRUPTED` khi Checker còn queued/running; Parent chờ Checker terminal hoặc bị hủy theo Stop/deadline. Trạng thái Parent sau khi mọi nhánh terminal nhưng có nhánh interrupted vẫn cần policy transition cụ thể.

#### Build completion reliability

Build completion phải được lưu bền trước khi báo Backend. Completion event có `eventId`, `executionId`, `buildAttemptId`, `artifactId`, checksum và idempotency key. Backend xử lý at-least-once, dedupe event; event không phải nguồn sự thật duy nhất.

| Tình huống | Recovery |
|---|---|
| Upload artifact thành công nhưng event không gửi được | Durable completion event/outbox retry; Reconciler tìm Artifact READY chưa dispatch. |
| Backend nhận event nhiều lần | Dedupe bằng event/idempotency key; kiểm tra attempt và trạng thái Parent trước khi tạo children/outbox. |
| Backend restart lúc Build đang hoàn tất | Khi khởi động lại, Reconciler đọc Build Job + Artifact persisted state; tiếp tục xử lý READY hoặc claim job hết lease. |
| Worker mất kết nối sau upload | Xác minh metadata/object/checksum; không giả định upload chưa xảy ra và không ghi đè Artifact READY. |
| Build Job hết lease | Atomic reclaim sau lease expiry; cùng buildAttemptId được retry idempotently hoặc tạo attempt mới theo policy chưa chốt. |
| Artifact READY nhưng Parent chưa dispatch | Reconciler phát hiện Parent BUILDING + Artifact READY, xác minh rồi tạo child records và outbox trong transaction. |

Điều kiện dispatch chính xác: Artifact persisted status `READY`; Parent/BuildAttempt khớp; object tồn tại và checksum hợp lệ; Parent chưa terminal/cancelled; chưa có child/outbox tương ứng (được bảo vệ bằng idempotency/unique constraints); testcase scope snapshot hợp lệ. Sau đó một transaction tạo InteractiveSession, CheckerExecution/tasks nếu cần, cùng Interactive/Checker Outbox Events. Transport (queue/callback/khác) còn OPEN; không phụ thuộc một callback hay một lần publish.

#### Final verdict decision matrix

| Interactive Status | Checker Status | Checker Verdict | Parent Status đề xuất | Official Submission Status đề xuất | Chính sách / mức chốt |
|---|---|---|---|---|---|
| `COMPLETED` | `COMPLETED` | `ACCEPTED` | `COMPLETED` khi đủ nhánh | `ACCEPTED` | Checker quyết định điểm; đề xuất, cần xác nhận mapping legacy. |
| `COMPLETED` | `COMPLETED` | `WRONG_ANSWER` | `COMPLETED` | `WRONG_ANSWER` | Checker quyết định điểm; tương thích legacy. |
| `RUNTIME_ERROR` | `COMPLETED` | `ACCEPTED` | Chờ các nhánh terminal rồi `COMPLETED` | Đề xuất vẫn `ACCEPTED`; Interactive error ghi riêng | OPEN: Submission legacy có nên phản ánh Interactive error không. Không đổi Checker AC. |
| `TIMEOUT` | `COMPLETED` | `ACCEPTED` | Chờ các nhánh terminal rồi `COMPLETED` | Đề xuất `ACCEPTED` | OPEN: policy legacy/UI; timeout Interactive không thành WA. |
| `INTERRUPTED` | `COMPLETED` | `ACCEPTED` | Không finalize trước khi reconciliation terminal hóa nhánh; sau đó Parent terminal theo policy | Đề xuất `ACCEPTED` nếu Checker là nguồn điểm | OPEN: Parent terminal mapping sau khi Interactive interrupted. |
| `COMPLETED` | `COMPLETED_WITH_SYSTEM_ERRORS` | `INCOMPLETE`/`SYSTEM_ERROR` hoặc chưa xác định | `COMPLETED` về lifecycle khi cả nhánh terminal | Đề xuất `SYSTEM_ERROR` hoặc giữ chưa chấm | OPEN: chọn verdict/legacy mapping; không suy thành WA. |
| `COMPLETED` | `FAILED` | `SYSTEM_ERROR`/`NOT_EVALUATED` | `COMPLETED` về lifecycle nếu không còn xử lý; lỗi được lưu | Đề xuất `SYSTEM_ERROR` | OPEN: phân biệt Checker domain failure với system error của Submission. |
| `STOPPING` | `CANCELLED` sau cancel/reconcile | `NOT_EVALUATED` hoặc partial | `CANCELLED` sau khi xử lý cả hai nhánh | Đề xuất không đổi official verdict đã finalized; nếu chưa final thì policy cancel riêng | OPEN: SubmissionStatus không có CANCELLED; phải quy định mapping. |

Các cột là các trục riêng: Parent lifecycle, Interactive lifecycle, Checker lifecycle, Checker verdict và Official Submission status không thay thế nhau. “Parent terminal” mô tả vòng đời, không đồng nghĩa bài được AC/WA. `INCOMPLETE` chưa phải enum đã chốt; đây là phương án để review.

#### Checklist hiệu chỉnh

| Hạng mục | Trạng thái | Lý do |
|---|---|---|
| Execution Domain | PARTIAL | Domain/type đã mô tả; API/event contract chưa thiết kế đầy đủ. |
| Worker Pool | PARTIAL | Ba pool độc lập đã xác định; capacity/autoscaling policy cần benchmark và protocol. |
| Terminal Input | PARTIAL | Phân tách input đã rõ; transport/reconnect/control contract còn OPEN. |
| Checker Domain | PARTIAL | Model/status/snapshot đã phác thảo; retry taxonomy và state transitions còn OPEN. |
| Parent Lifecycle Concept | PASS | Vai trò Parent và điều kiện tổng quát đã xác định. |
| Parent State Machine | PARTIAL | Transition/guard/recovery chưa đặc tả đầy đủ. |
| Final Verdict | OPEN | Matrix và policy đề xuất đã có; chính sách chưa được phê duyệt. |
| Dispatch Reliability | PARTIAL | Transactional outbox và idempotency đã thiết kế; protocol/lease/recovery chi tiết cần chốt. |
| Build Completion Reliability | PARTIAL | Persistence, event dedupe, reconcile/restart được mô tả; transport và retry policy còn OPEN. |
| Artifact | PARTIAL | Immutability/checksum/lifecycle đã có; provider, retention và cardinality còn OPEN. |
| Snapshot | PARTIAL | Snapshot fields/scope đã chốt; storage/retention implementation chưa chọn. |
| Legacy Compatibility | PARTIAL | Model cũ được giữ; cardinality, mapping và rollout chưa chốt. |

#### Review Change Log – vòng Final Review

| STT | Nội dung | Cập nhật |
|---:|---|---|
| 1 | Parent lifecycle | Tách concept khỏi State Machine; chuyển đánh giá sang PARTIAL và nêu transition còn thiếu. |
| 2 | Interrupted branch | Làm rõ Interactive INTERRUPTED không kết thúc Parent khi Checker còn hoạt động. |
| 3 | Build completion | Thêm durable event, event ID/idempotency, state verification, lease recovery, restart reconciliation và orphan cleanup. |
| 4 | Dispatch gate | Nêu điều kiện xác minh trước khi dispatch và tạo child/outbox trong một transaction. |
| 5 | Final verdict | Thêm decision matrix cho AC/WA, runtime error, timeout, interrupted, checker system error/failure và Stop. |
| 6 | Approval | Hạ các mục chưa có state machine/protocol/policy từ PASS xuống PARTIAL/OPEN. |

#### Remaining Blockers

- Parent và branch state transition/guard chi tiết; Parent status sau nhánh INTERRUPTED.
- Final verdict/Official Submission mapping, bao gồm lỗi Interactive, Checker FAILED/system errors và User Stop.
- Build completion transport, lease/retry policy và trạng thái attempt không xác định.
- Artifact storage/retention/cardinality; snapshot storage; concurrency benchmark; retry/DLQ.
- Stream/control/reconnect protocol và rollout/drain khi jobs còn chạy.

Không sửa source code, Prisma Schema hoặc database; không tạo migration; không triển khai BE-1.3.
