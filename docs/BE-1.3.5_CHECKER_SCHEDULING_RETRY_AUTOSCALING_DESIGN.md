BE-1.3.5 — Checker Scheduling, Lease, Retry & Autoscaling
Trạng thái: APPROVED — DESIGN BASELINE. Chưa triển khai.

Phạm vi: Checker Pool, scheduling, task protocol, capacity, recovery, aggregation. Kế thừa [BE-1.2](./BE-1.2_EXECUTION_DOMAIN_DESIGN.md), [BE-1.3.1](./BE-1.3.1_STATE_MACHINE_DESIGN.md), [BE-1.3.2](./BE-1.3.2_BUILD_ARTIFACT_PROTOCOL_DESIGN.md), [BE-1.3.3](./BE-1.3.3_INTERACTIVE_WEBSOCKET_CONTRACT_DESIGN.md) và [BE-1.3.4](./BE-1.3.4_BACKEND_WORKER_GRPC_CONTRACT_DESIGN.md). Không đổi scoring hoặc schema legacy.
1. Baseline và hiện trạng
Theo khảo sát repository: submit.service.ts tạo Submission/SubmissionResult/OutboxJob theo testcase; outbox.service.ts dispatch batch 10, lease 120s; result.worker.ts nhận batch 10; submission/result.service.ts lock Submission rồi scan toàn bộ results mỗi lần cập nhật. Go coordinator poll tuần tự một SQS job, compile C++ theo testcase, stdin cố định, output gom cuối; checker TOKENS/FLOAT chạy ngoài user container. Heartbeat SQS/Redis hiện chỉ là observation. Chưa có Checker Pool, scheduler, durable reservation/attempt, gRPC hay shared Artifact runtime.
- PostgreSQL là authority cho scheduling, task/attempt, lease/fence, quota, counters, inbox/outbox. Standard SQS chuyển command/result; authenticated gRPC claim/renew/fetch/cancel/evidence kế thừa BE-1.3.4. Redis không quyết định capacity hoặc verdict.
- Playground không Checker; Trial chấm public snapshot; Submit chấm public+hidden snapshot. Snapshot cố định khi tiếp nhận. Trial zero public => COMPLETED/NOT_EVALUATED; Submit zero hợp lệ bị reject. Checker độc lập Interactive; không chờ Interactive để persist/notify kết quả.
- Checker dùng Artifact READY bất biến của Build; mỗi testcase một isolated process/container, không compile lại. Không đưa hidden data vào FE/Interactive. Stop/deadline cấp Parent đóng work chưa commit, giữ verdict đã commit.
2. Domain và reservation lifecycle
Entity	Invariant
CheckerExecution	0..1/Parent; giữ Artifact version, snapshot, policy reference, required count, aggregate revision.
CheckerTask	Một logical task/snapshot testcase; unique theo checkerExecutionId + snapshot testcase identity/version. Verdict terminal lưu trên Task, không thêm CheckerResult model.
CheckerTaskAttempt	0..N/Task, tối đa một current attempt; attemptId/generation, claim/lease, fixed runtime identity, outcome, settlement, event journal references; lịch sử không ghi đè.


Sau Build READY, transaction tạo CheckerExecution/tasks, Artifact references và scheduling intents; không phát toàn bộ SQS commands ngay. Scheduler tạo current attempt + dispatch reservation + outbox khi chọn task. Task PENDING là chưa được chọn, QUEUED là có dispatch intent, RUNNING sau durable claim; INTERRUPTED là recovery, không terminal. Retry INTERRUPTED → QUEUED bằng attempt mới theo baseline. Terminal verdict AC/WA/RE/TLE/MLE/OUTPUT_LIMIT_EXCEEDED không retry; SYSTEM_ERROR/CANCELLED là operational closure, không WA. CheckerExecution lifecycle/aggregate mapping giữ BE-1.3.1.
Reservation / quota	Vòng đời
Admission work quota	Reserve tại acceptance cho snapshot work; không phải physical slot. Release từng logical task đúng một lần khi terminal, hoặc phần chưa tạo khi Build/Parent đóng. Retry không thu quota lần hai; retry cost có budget riêng.
Dispatch reservation	Reserve profile/user/execution/global vector khi scheduler chọn task, chưa gắn host. Bound prefetch; có expiry/reconcile; không launch chỉ vì nhận SQS.
Runtime reservation	Claim atomically chuyển dispatch reservation sang worker/attempt reservation, không cộng lại pool/user/global vector. Giữ đến SETTLED, kể cả Task/Parent terminal hoặc host offline.


Unclaimed reservation hết hạn: serialize với claim bằng CAS; chỉ revoke khi chứng minh chưa cấp launch grant, fence reservation/command, release token đúng một lần. Nếu Parent còn mở, giữ Task QUEUED và cùng current attempt chưa claim; scheduler cấp reservation ID và command event ID mới khi chọn lại. Claim phải khớp current reservation ID; lệnh cũ không có quyền launch. Đây là rescheduling trước claim, không phải retry vật lý. Nếu Parent đóng, fence attempt và ghi no-launch evidence/SETTLED. Claim đã thắng thì không dùng unclaimed expiry để release. Reconciler republish current unclaimed intent trong retention/backoff, hoặc revoke/requeue nếu reservation không còn khả thi; stale command durable-reject rồi ACK. Không để NO_CAPACITY giữ token vô hạn.
3. Fair scheduling và admission
- Standard SQS checker-task-command-{profile} và checker-task-event, DLQ riêng. Profile pin platform/toolchain/runtime digest theo BE-1.3.2; SQS order không phải fairness/authority.
- Chọn equal-weight DRR hai tầng user → execution, independent theo profile với quota user/global chung. User nhận quantum khi vòng scheduler chạy; trong lượt user chọn execution bằng round-robin và testcase eligible theo snapshot order. Estimate cost dương, hữu hạn (worker-seconds có weight theo dominant resource request), dùng history profile/problem hoặc bounded time limit khi chưa đủ mẫu. Task lớn tích lũy deficit đến đủ cost; không reset deficit khi task tạm thiếu capacity. Quantum/cost/deficit bound phải cho phép task hợp lệ lớn nhất được chọn. Không nhân share khi user tạo nhiều execution; Trial/Submit cùng class. Aging chỉ tăng cơ hội eligible task, không bypass quota. Không ưu tiên do user tự khai.
- Cursor/deficit/reservation/outbox cập nhật durable atomically khi chọn task; concurrent schedulers serialize theo scheduling scope, quota dùng CAS/lock theo thứ tự cố định. Chỉ debit cost khi cấp reservation; revoke no-launch refund đúng một lần (bounded), retry vật lý chịu cost mới. DRR là fairness theo workload ước lượng, không cam kết thời gian chạy hoặc share chính xác tuyệt đối.
- Admission transaction kiểm tra user/global queued-work budget và snapshot payload bounds trước Parent/Submission creation; reject 429 CHECKER_CAPACITY_LIMIT nếu vượt quota. Idempotency lookup trước quota để replay không tạo thêm charge. Build đang chờ cũng giữ backlog quota; release nếu Build fail/Stop trước task creation. Reject impossible profile/resource vector trước admission, không để task vĩnh viễn không thể fit.
- Cap theo task/execution/user/profile/pool/worker/global, vector slot/CPU/RAM/PID/disk/spool. Scheduler cấp bounded prefetch trong aggregate available capacity; claim kiểm tra worker-local fit và Parent gate. NO_CAPACITY tạm thời không ACK thành công, backoff/visibility; expiry recovery theo mục 2. Cap và DRR hạn chế monopolization; slot đã claim không bị preempt, user khác eligible được xét khi capacity tiếp theo khả dụng. Scale-out không đợi SQS depth tăng vì backlog chủ yếu ở PostgreSQL.
4. Checker protocol — phần bổ sung BE-1.3.4
Dùng judge.worker.v1, các type Connection, ClaimResponse, LeaseResponse, ArtifactRef, ResourceLimits, Settlement từ baseline. Khối dưới là message definitions bổ sung, không khai báo lại service hay enum nền. Khi implementation thêm ba RPC vào WorkerGateway hiện hữu và mở rộng oneof tags chưa dùng; không đổi tag đã có. Checker chỉ mở Control stream, không dùng Interactive Runtime stream.
enum CheckerResultKind {
  CHECKER_RESULT_UNSPECIFIED = 0;
  VERDICT_AC = 1; VERDICT_WA = 2; VERDICT_RE = 3; VERDICT_TLE = 4;
  VERDICT_MLE = 5; VERDICT_OUTPUT_LIMIT_EXCEEDED = 6;
}
enum CheckerFailureKind {
  CHECKER_FAILURE_UNSPECIFIED = 0;
  TRANSIENT_INFRASTRUCTURE = 1;
  CONFIGURATION_ERROR = 2;
  SYSTEM_ERROR = 3;
  CANCELLED = 4;
}
message CheckerAttemptRef { string execution_id = 1; string checker_execution_id = 2; string task_id = 3; string attempt_id = 4; uint64 fencing_generation = 5; }
message CheckerTaskRequested { string event_id = 1; CheckerAttemptRef attempt = 2; string profile = 3; string artifact_id = 4; string artifact_version = 5; bytes artifact_sha256 = 6; string snapshot_task_ref = 7; bytes snapshot_sha256 = 8; string reservation_id = 9; uint64 deadline_unix_ms = 10; uint64 wall_limit_ms = 11; uint64 cpu_limit_ms = 12; uint64 memory_limit_bytes = 13; uint64 output_limit_bytes = 14; string language = 15; uint32 pid_limit = 16; uint64 disk_limit_bytes = 17; }
message ClaimCheckerTaskRequest { Connection connection = 1; CheckerAttemptRef attempt = 2; string request_id = 3; string idempotency_key = 4; string reservation_id = 5; }
message RenewCheckerLeaseRequest { Connection connection = 1; CheckerAttemptRef attempt = 2; string request_id = 3; string lease_id = 4; string lease_token = 5; uint64 renewal_sequence = 6; }
message FetchCheckerTaskInputRequest { Connection connection = 1; CheckerAttemptRef attempt = 2; string request_id = 3; string lease_id = 4; string lease_token = 5; string snapshot_task_ref = 6; }
message FetchCheckerTaskInputResponse { bytes stdin = 1; bytes expected_output = 2; string checker_profile = 3; string checker_config_json = 4; bytes testcase_digest = 5; ArtifactRef artifact = 6; ResourceLimits limits = 7; }
message CheckerTaskStarted { CheckerAttemptRef attempt = 1; string event_id = 2; string runtime_identity = 3; }
message CheckerTaskCompleted { string event_id = 1; CheckerAttemptRef attempt = 2; CheckerResultKind verdict = 3; uint64 wall_time_ms = 4; uint64 cpu_time_ms = 5; uint64 memory_peak_bytes = 6; uint64 stdout_bytes = 7; uint64 stderr_bytes = 8; string safe_feedback_code = 9; }
message CheckerTaskFailed { string event_id = 1; CheckerAttemptRef attempt = 2; CheckerFailureKind failure_kind = 3; string failure_code = 4; string bounded_diagnostic_ref = 5; bool retryable_hint = 6; }
message CancelCheckerTaskAttempt { CheckerAttemptRef attempt = 1; uint64 parent_cancel_generation = 2; string cancellation_id = 3; }
message CheckerRuntimeSettlementEvidence { CheckerAttemptRef attempt = 1; string runtime_identity = 2; bool fencing_verified = 3; bool process_termination_verified = 4; bool sandbox_cleanup_verified = 5; bool resources_released = 6; Settlement reported_settlement = 7; string evidence_id = 8; }
message CheckerCancellationAck { CheckerAttemptRef attempt = 1; string cancellation_id = 2; string disposition = 3; }
message CheckerReconcileRequest { CheckerAttemptRef attempt = 1; string reconcile_id = 2; uint64 parent_cancel_generation = 3; }
message CheckerReconcileReport { CheckerAttemptRef attempt = 1; string runtime_identity = 2; string observed_state = 3; string result_event_id = 4; bool result_journal_available = 5; }
message CheckerEventEnvelope { uint32 schema_version = 1; string worker_id = 2; string lease_id = 3; string event_id = 4; string runtime_identity = 5; bytes attempt_auth_proof = 6; oneof body { CheckerTaskCompleted completed = 10; CheckerTaskFailed failed = 11; } }

Extension vào contract hiện hữu	Definition / tag đề xuất
WorkerGateway	rpc ClaimCheckerTask(ClaimCheckerTaskRequest) returns (ClaimResponse);
WorkerGateway	rpc RenewCheckerLease(RenewCheckerLeaseRequest) returns (LeaseResponse);
WorkerGateway	rpc FetchCheckerTaskInput(FetchCheckerTaskInputRequest) returns (FetchCheckerTaskInputResponse);
WorkerControlFrame.body	CheckerTaskStarted checker_started = 20; CheckerRuntimeSettlementEvidence checker_evidence = 21; CheckerCancellationAck checker_cancel_ack = 22; CheckerReconcileReport checker_reconcile = 23;
BackendControlFrame.body	CancelCheckerTaskAttempt cancel_checker = 17; CheckerReconcileRequest reconcile_checker = 18;


- Command envelope versioned chứa stable eventId, attempt ref, reservation/profile, Artifact/version/hash, opaque snapshot ref/hash và limits/deadline. Không source/input/expected. Backend-authorized claim/fetch mới là nguồn config/ArtifactRef; không tin limits/keys tự khai trong queue. gRPC auth kiểm tra mTLS, current Connection owner/epoch, pool/profile, attempt/lease và Parent gate. Claim response idempotent, không cấp quyền launch cho worker khác; worker fixed runtime identity + atomic local launch guard/tombstone theo BE-1.3.4. Renew chỉ cho current lease, monotonic renewal sequence; không resurrect after fence.
- SQS result envelope không dùng connection epoch làm result dedupe. Authenticate trusted publisher và bind proof tới workerId, lease, attempt/generation, runtime identity và canonical event digest; claim cấp scoped proof credential, không đặt raw reusable lease token vào message/log. Worker journal ký/xác thực result với credential đã cấp; Backend verify theo persisted claim kể cả lease đã hết hạn, nếu current/unfenced/gate open. Concrete credential format, key storage và wire encoding được đặc tả trước implementation cùng BE-1.3.4/1.3.7. Stable event ID theo attempt/outcome; một attempt chỉ journal một Completed hoặc Failed; ID trùng khác digest quarantine. Evidence/control event dùng stable distinct evidence IDs (không collapse nhiều evidence updates).
- Started/Cancel/evidence/reconcile đi Control lane, relay và event ACK theo BE-1.3.4. Reconnect inventory gồm active/unsettled Checker attempts + result journals/tombstones; query report và republish journal tới SQS, không nhận lại task từ đầu. Route cancel theo current owner/epoch; cancellation intent durable, reissue đến khi resolved. Completion SQS ACK chỉ sau durable inbox/state/counter/outbox disposition.
- Fetch chỉ một immutable testcase snapshot đã authorize; hash verify gồm stdin/expected/checker configuration theo canonical encoding, kiểm tra size trước acceptance và gRPC cap. Expected/config chỉ ở trusted Checker, không mount vào sandbox, không log/metric raw. Worker đọc S3 với scoped read-only access, verify Artifact metadata/size/SHA-256/profile/image; credentials, host, Docker socket và supervisor journal không vào sandbox.
5. Runtime và verdict
- Một isolated process/container/attempt. TTY tắt; feed exact testcase stdin rồi EOF, đồng thời drain stdout/stderr để tránh pipe deadlock. Bounded combined output, disk/tmpfs, PID, CPU, memory/cgroup, wall limit; watchdog độc lập connection. Compare TOKENS/FLOAT trong trusted checker theo snapshot; không normalize ngoài checker config. Metrics dùng đơn vị rõ ràng; execution timing không gồm queue/download/compile, đo sandbox start/execution overhead riêng. Parent deadline khác testcase runtime limit.
- Supervisor trusted host-side theo BE-1.3.4 giữ runtime identity, process evidence và result journal. Journal immutable outcome/metrics (không cần raw hidden output), stable event ID/digest và pending publish trước SQS send. Giữ tới durable Backend disposition; SQS send ACK không chứng minh Backend commit. Reconciler query journal/republish cùng event ID và xác nhận durable disposition trước GC. Bounded journal quota, backpressure admission khi không thể ghi an toàn. Host mất journal không được suy diễn verdict.
Outcome	Logical disposition
Successful program exit + trustworthy comparison	AC/WA; không retry.
Program failure / verified runtime limit	RE/TLE/MLE/OUTPUT_LIMIT_EXCEEDED; không retry. Không dùng exit code hoặc host timeout đơn lẻ để suy diễn OOM/TLE.
Transient infra/start/download failure	Attempt failure retryable nếu được phân loại rõ; publish failure không đổi outcome đã journal, chỉ resend event, không rerun.
Artifact unavailable tạm thời	Retry cùng version nếu old attempt SETTLED và policy cho phép.
ARTIFACT_INTEGRITY_ERROR	SYSTEM_ERROR + distinct failureCode; quarantine, block new claims/starts; không thay version sau dispatch. Giữ committed verdict, affected unfinished tasks đóng SYSTEM_ERROR khi không thể đánh giá.
Invalid config/snapshot, exhausted retry	Terminal SYSTEM_ERROR; không WA. Fatal checker-level trust failure => Checker FAILED, đóng unfinished tasks, giữ committed verdict để audit, không cấp score.
Parent Stop/deadline	CANCELLED logical disposition nếu gate thắng; không TLE do chờ queue.


Nếu nhiều program limit cùng xuất hiện, chỉ commit một verdict dựa trên verified runtime evidence; precedence chi tiết giữ cho BE-1.3.6. Worker hint không quyết định retry. Infrastructure uncertainty không thành verdict hợp lệ.
6. Claim, retry, recovery và Stop
```mermaid
sequenceDiagram
  participant DB as PostgreSQL / Outbox
  participant S as Fair Scheduler
  participant Q as Checker Command SQS
  participant W as Checker Worker
  participant J as Trusted Supervisor Journal
  participant E as Checker Event SQS
  participant R as Result Consumer
  S->>DB: Select eligible task + reserve + attempt/outbox
  DB-->>Q: Publish command reference
  Q-->>W: Receive
  W->>DB: Claim via authenticated gRPC
  DB-->>W: Durable claim + fixed identity
  W->>Q: Delete after durable claim
  W->>DB: Fetch snapshot/config via gRPC
  W->>W: Verify Artifact; isolated execution + compare
  W->>J: Persist outcome/event ID before send
  W->>E: Publish journaled result
  E-->>R: Deliver at-least-once
  R->>DB: TX inbox + outcome + counter + wakeup/outbox
  R->>E: Delete after commit
  DB-->>S: Schedule next work / aggregate independently
```
1. Claim atomically verifies current task/attempt, open Parent gate, reservation, profile, quota, idempotency; binds worker and fixed runtime identity. Before claim/delete, extend SQS visibility as needed; after durable claim delete command, Backend lease owns recovery. Temporary unavailable/no capacity not ACKed. Duplicate/stale only ACK after durable disposition. Lost claim response retried with same ID, same grant; no duplicate process. Local launch guard checks cancel generation, current authorization and no prior launch. Stop after claim can race physical start: cancel/reconcile that exact runtime, never certify no-launch without evidence.
2. Renew monotonic lease; expiry triggers reconciliation only. Backend accepts verified current result even after lease expiry if attempt unfenced, no terminal verdict and gate open. Commit result/Stop/retry serialized by CAS/row lock, not timestamp. Retry fence wins => old result audit-only; result wins => no retry. Valid verdict immutable; settlement evidence remains accepted for historical attempt via authenticated current connection/reconciler.
3. Retry only when previous attempt SETTLED (fencing, verified termination or no-launch, cleanup), known retryable failure, budget/deadline sufficient, Parent open, no committed valid verdict. Recover journaled result before closing acceptance for retry; atomically close old acceptance and allocate new attempt/generation when scheduling. Backoff+jitter, bounded retry and recovery. No retry just because result absent. If outcome unknown after bounded recovery, close task operational SYSTEM_ERROR, retain unresolved reservation and reconcile; no replacement until settlement. Terminal SYSTEM_ERROR not reopened.
4. Stop/deadline transaction closes Parent gate for dispatch/claim/retry/result/aggregate; durable cancellation intent. Unclaimed reservations revoked only with verified no-launch fence; claimed attempts cancel through Control, evidence separately. PENDING/QUEUED/RUNNING/INTERRUPTED unfinished logical tasks become CANCELLED; preserve terminal verdicts. Cancel ACK not termination. Stop before Checker final commit => Checker CANCELLED/INCOMPLETE; after commit => preserve final result and projection.
5. SQS retention finite. Reconciler scans pending/queued tasks even if published marker exists, expired/unsettled reservations, journal/result pending, cancellation and aggregate wakeups; republish same logical intent/event ID within policy, no duplicate claim. DLQ alert + reconcile/redrive same ID; never map DLQ directly to WA or SYSTEM_ERROR. Invalid/conflicting result quarantine, transient DB failure no ACK. Backend restart derives all work from durable state; no auto migrate running process. Worker restart reattach same supervisor if verifiable, otherwise reconcile.
7. Capacity và autoscaling
- Account pool capacity from eligible connected/non-draining compatible workers with local resource fit and safety margin; DB committed reservations authoritative. Dispatch reservation consumes pool vector before binding; claim converts to worker vector atomically (not double counted). active is observed running subset, unresolved subset of held reservations; never sum these as separate reserved slots. available for new dispatch = eligible pool capacity minus existing dispatch/runtime allocations not already excluded from capacity base, clamp ≥0. For offline/quarantined host, exclude its capacity and quarantine its bound reservations separately; continue counting them in user/execution/global allocated budgets; do not subtract them twice from surviving host capacity. Reconnected host inventory verified before eligible. Capacity report never independently releases a reservation. No retry/scale-in release until SETTLED.
- EC2 ASG riêng theo Checker profile, node agent + host-owned Docker/supervisor, pinned AMI/toolchain/runtime. Build/Interactive capacity independent. Worker identity host-scoped, replacement host gets new identity. Provisioned upper bound includes launching, draining and quarantined nodes; distinguish physical host budget from logical unresolved attempt quota. Scale-out adds capacity for new eligible work, never reruns unresolved attempt.
- CloudWatch custom metrics: eligible queued work-seconds and oldest eligible age in DB (exclude backoff/blocked tasks), arrival/completion throughput, queue/claim latency, available/reserved capacity and resource saturation, pending journal/DLQ age, expired leases and unresolved reservations. Count unresolved/backoff separately; do not scale endlessly for work that cannot become eligible. Demand estimate = eligible work / target drain time + observed arrival workload, normalize by effective per-node throughput, clamp min/max/global budget. Hysteresis/cooldown/warm-up and profile-specific benchmark; SQS depth supporting only.
- Scale-in: request drain first, stop dispatch/claims and set available=0. Instance protection/lifecycle hook + heartbeat and termination coordination must be implemented and verified; only normal planned termination after all local reservations settled and result journals durably acknowledged or preserved. Grace deadline does not prove termination, and infrastructure may forcibly terminate a node despite drain policy. In forced loss, fence identity, mark unresolved, reconcile trusted host termination evidence plus cleanup/fencing; do not release/retry just because ASG replaced instance. Avoid terminating a healthy node with live attempts for normal scale-in.
8. Aggregation và notification
- Result transaction: durable inbox/digest check, Parent gate + attempt CAS, task terminal outcome once, delta to fixed shard, durable progress/aggregate wakeup outbox. Counter shard keyed hash(taskId) mod K, K fixed per CheckerExecution. Maintain required, terminal, AC, WA, RE, TLE, MLE, OLE, SYSTEM_ERROR, CANCELLED counts and bounded metrics sufficient for BE-1.3.6 (sum CPU/wall as defined, max memory, first failure by snapshot order if needed). Retry attempt failure does not increment terminal count. Cancellation/fatal closure use same idempotent delta path; if batched, Checker aggregate waits for closure completion, no fabricated count.
- Aggregator reads consistent K-shard snapshot, locks/CAS CheckerExecution plus Parent gate using global lock order, verifies all tasks logically closed and no pending closure; final commit + projection/notification intent atomically once. Stop vs final aggregate determined by same Parent gate even if last task already committed. Durable wakeup after every delta, periodic scan unfinished aggregate; no lost wakeup. Recompute/repair counters under consistent snapshot/revision CAS (not overwrite concurrent deltas). No O(N) scan per result. Parent normal finalization waits for committed Checker logical outcome, physical settlement separate. Publish safe progress monotonic revision and final result promptly; no need wait Interactive or runtime cleanup. Outbox delivery at-least-once, stable IDs + revision dedupe, not exactly-once network notification.
All required logical tasks closed	Checker status / evaluation
All valid verdicts, N>0	COMPLETED; all AC => AC, otherwise precedence BE-1.3.6.
Mixed valid verdict + SYSTEM_ERROR	COMPLETED_WITH_SYSTEM_ERRORS / SYSTEM_ERROR; no partial official score.
No trustworthy verdict or fatal checker-level trust failure	FAILED / SYSTEM_ERROR; no official score.
Stop/deadline wins before aggregate	CANCELLED / INCOMPLETE; preserve committed task results.
Trial N=0	COMPLETED / NOT_EVALUATED.


Nonterminal required tasks => RUNNING/INTERRUPTED, no final evaluation. Frontend safe aggregate progress only, no per-hidden-task ID/index/visibility/input/expected/actual output or diagnostic. Exact official status, scoring, leaderboard, RoadmapProgress and legacy mapping BE-1.3.6; no partial score on incomplete evaluation.
9. Acceptance criteria và handoff
- Fairness across users/executions/profiles, bounded prefetch and admission; expired unclaimed reservation reclaimed without racing claim; no double reservation or release; impossible workload rejected.
- Duplicate SQS command/claim/result, lease expiry, late result, Stop and restart do not create duplicate runtime/verdict/aggregate. Retry only after SETTLED and eligible failure; no rerun valid verdict or lost journal by assumption.
- Verified shared Artifact, no per-testcase compilation, hidden data stays in trusted boundary; integrity quarantine never switches dispatched Artifact version.
- Durable result journal survives coordinator restart where host/supervisor persists; lost journal yields explicit recovery/operational failure. Worker/host loss does not migrate; unresolved remains reserved.
- Counters handle parallel commits and cancellation; Checker final commit exactly once, notify independently of Interactive; zero-case and mixed-error behavior correct. Stop preserves committed aggregate.
- Autoscale uses DB eligible demand; drain protects active attempts on planned scale-in, forced termination reconciles rather than assumes cleanup. Capacity remains bounded across profile/user/execution/global.
Configurable/TBD: quantum/cost estimator, quota/reservation expiry, retry taxonomy/budget/backoff, lease/recovery/retention, resource/IO limits, K shards, metrics/scaling targets and benchmark. Exact verdict/status/progress projection BE-1.3.6; persistence/indexes/rollout BE-1.3.7. Protobuf extension/credential and ASG/supervisor behavior require implementation validation; this file does not authorize code or migration.

Approval: Người dùng đã phê duyệt BE-1.3.5 làm APPROVED — DESIGN BASELINE. Chưa triển khai code.
