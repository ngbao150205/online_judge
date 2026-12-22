BE-1.3.7 — Prisma Schema, Migration & Rollout Design
Trạng thái: APPROVED — DESIGN BASELINE. Chỉ thiết kế persistence/migration/rollout; chưa sửa schema thực, source code hoặc database.

Kế thừa BE-1.2–BE-1.3.6 đã APPROVED. Canonical status/verdict, OLE precedence, accuracy denominator, progress semantics, legacy fallback và tie-break theo BE-1.3.6 là baseline, không mở lại ở đây.
1. Khảo sát hiện tại
PostgreSQL và migration history
Prisma hiện có User, Problem, Testcase, Submission, SubmissionResult, PlaygroundRun, RoadmapProgress, OutboxJob, AuthSession, AILog, Roadmap, RoadmapProblem, Category, ProblemCategory. Submission và Progress có các FK restrictive; testcase FK trong SubmissionResult restrictive; một số quan hệ như Testcase→Problem và ProblemCategory cascade. RoadmapProgress unique theo user/roadmap/problem. Không có Parent, BuildJob, Artifact, CheckerTask hoặc ExecutionFinalResult.

Migration history hiện có:
Migration	Nội dung và lưu ý
20260816170345_init_database	Khởi tạo account/problem/submission/testcase; cascade FKs; legacy enums chưa có PENDING/SYSTEM_ERROR.
20260817071805_sync_schema_with_drawsql	Thay _CategoryToProblem bằng problem_categories, thêm tên/ngày tạo; migration có cảnh báo DROP bảng cũ và cột required không default. Không được tái dùng để sửa drift.
20260915073345_add_submission_result_output	CheckerType, bổ sung enum values/outputs/roadmaps và testcase counts.
20261013000000_add_roadmap_progress	Thêm RoadmapProgress với CREATE TABLE/INDEX IF NOT EXISTS; IF NOT EXISTS không xác minh cấu trúc object đã có. Cần preflight drift trên DB đích.
20261014000000_backend_reliability	Deadline/version, AuthSession/OutboxJob, indexes, memory zero→NULL, tăng một số FK từ cascade sang restrict.
20261019000000_account_security	Terms acceptance metadata.
20261023000000_playground_run_history	Bảng PlaygroundRun và owner/status deadline indexes.


Không có Parent migration. docker-compose.yml local dùng PostgreSQL 15, volume postgres_data, Redis 7; docker/deploy.sh build, chờ DB/Redis, provision SQS, dừng app, backup rồi npm run db:deploy, sau đó khởi động lại. Đây là quan sát cấu hình repo, không xác nhận version/schema của cloud production.

Service dependency hiện tại: submission/submit.service.ts tạo Submission/result/OutboxJob; submission/result.service.ts khóa Submission và aggregate testcase; outbox.service.ts dispatch/reconcile; submission/history.service.ts/`detail.service.ts` đọc history; submission/progress.service.ts cập nhật RoadmapProgress; leaderboard.service.ts query Submission. execution/run.service.ts, result.service.ts, status.service.ts, history.service.ts dùng PlaygroundRun; run-store.service.ts giữ Trial state ở Redis. auth/session.service.ts dùng AuthSession; problem/roadmap admin/student services phụ thuộc Problem/Testcase/Roadmap relations. Các adapter mới phải giữ các callers/routes legacy cho đến cutover hoàn chỉnh.
Các lưu ý dữ liệu và đơn vị
- Legacy Trial state nằm trong Redis run_result:*/`run_owner:*` với RUN_TTL_SECONDS; đây là dữ liệu tạm, không thể backfill sau TTL. PlaygroundRun và Submission history ở PostgreSQL.
- Go worker hiện gửi execution/CPU/compile time theo milliseconds; memoryUsed được worker chuyển từ bytes sang KiB. Backend lưu số này vào Int (hàm elapsedMilliseconds chỉ kiểm tra/floor, không đổi đơn vị). Canonical schema mới nên dùng tên có unit rõ, ví dụ wallTimeMs, memoryPeakBytes, cpuTimeMs; adapter chuyển legacy memoryUsed về KiB. Không nhân/chia lại dữ liệu cũ không có version/unit metadata.
- Legacy output/expected/error lưu text. Snapshot mới lưu input/expected/config bất biến trong PostgreSQL private, chỉ service/Checker đã authorize truy cập; không expose hidden data qua API/history/log. S3 lưu Artifact, không lưu testcase theo mặc định. Không ghi stdout/stderr chunks hoặc stdin transcript vào PostgreSQL.
- Migrations không ghi nhận thay đổi hạ tầng AWS/S3 trong repo; S3 private artifact store là quyết định BE-1.3.2. S3 bucket/region/IAM/retention cần được cấu hình ở môi trường deploy.
2. Persistence responsibilities
Thành phần	Authority / dữ liệu
PostgreSQL	Durable authority cho Parent/branch lifecycle, idempotency, snapshot, lease/generation/fence, reservation, canonical outcome, final result, projection, indexes/reconciliation.
Redis	Cache/run state theo TTL, bounded output replay/sequencing và ephemeral coordination theo contract; không phải authority cho verdict, cancellation, capacity hay leases durable.
Private S3	Immutable compiled Artifact + manifest theo Build Attempt. Metadata/checksum/lifecycle/ref ở PostgreSQL. Không đặt hidden testcase access trong browser.
Trusted Worker Supervisor	Bounded local I/O spool, process identity, runtime journal và pending result evidence; giữ tới khi Backend commit/disposition xác nhận và runtime settled, rồi cleanup theo quota.


3. Proposed enums, models và quan hệ
Enums mới nằm riêng với SubmissionStatus/`TestcaseStatus`; không thêm enum value legacy mà client cũ có thể không hiểu.
enum ExecutionType { PLAYGROUND PROBLEM_TRIAL PROBLEM_SUBMIT }
enum ParentStatus { CREATED BUILDING DISPATCHING RUNNING FINALIZING STOPPING COMPLETED CANCELLED EXPIRED INTERRUPTED SYSTEM_ERROR }
enum BuildJobStatus { PENDING QUEUED RUNNING RETRY_WAIT INTERRUPTED SUCCEEDED FAILED CANCELLED }
enum BuildFailureKind { COMPILE_ERROR BUILD_TIMEOUT SYSTEM_ERROR CONFIGURATION_ERROR }
enum ArtifactLifecycle { BUILDING READY FAILED EXPIRED DELETED }
enum InteractiveSessionStatus { PENDING QUEUED STARTING RUNNING STOPPING COMPLETED FAILED EXPIRED CANCELLED INTERRUPTED }
enum CheckerExecutionStatus { PENDING QUEUED RUNNING INTERRUPTED COMPLETED COMPLETED_WITH_SYSTEM_ERRORS FAILED CANCELLED }
enum CheckerTaskStatus { PENDING QUEUED RUNNING INTERRUPTED AC WA RE TLE MLE OUTPUT_LIMIT_EXCEEDED SYSTEM_ERROR CANCELLED }
enum OfficialEvaluationState { PENDING FINAL INCOMPLETE }
enum OfficialVerdict { ACCEPTED WRONG_ANSWER RUNTIME_ERROR TIME_LIMIT_EXCEEDED MEMORY_LIMIT_EXCEEDED OUTPUT_LIMIT_EXCEEDED COMPILE_ERROR }
enum IncompleteCause { USER_CANCELLED PARENT_DEADLINE INTERRUPTED BUILD_TIMEOUT BUILD_SYSTEM_ERROR CHECKER_SYSTEM_ERROR FATAL_CHECKER_ERROR SYSTEM_FAILURE }
enum RuntimeSettlementStatus { PENDING UNRESOLVED SETTLED }
enum WorkerPool { BUILD INTERACTIVE CHECKER }
enum ReservationStatus { RESERVED CLAIMED RELEASED REVOKED }
enum InputDisposition { RECEIVED WRITTEN PARTIALLY_WRITTEN REJECTED DELIVERY_UNKNOWN }
enum InputCommandType { STDIN_WRITE STDIN_EOF }
enum InteractiveTerminationReason { NORMAL_EXIT RUNTIME_ERROR TIMEOUT MEMORY_LIMIT_EXCEEDED OUTPUT_LIMIT_EXCEEDED USER_CANCELLED PARENT_DEADLINE WORKER_LOST SYSTEM_FAILURE }
Các enum trên là ký pháp thiết kế (mỗi enum value một dòng khi đưa vào Prisma); không phải schema đã validate. Build success lấy từ BuildJobStatus=SUCCEEDED và selected Artifact READY; ARTIFACT_INTEGRITY_ERROR là failureCode của SYSTEM_ERROR, giữ policy BE-1.3.1/1.3.2. Artifact quarantine là READY→FAILED hoặc BUILDING→FAILED, không thêm state. OfficialEvaluation FINAL/INCOMPLETE là immutable disposition; PENDING có thể được derive từ chưa có disposition.

Field convention: new entity IDs UUID (String @db.Uuid), nhưng mọi FK tới legacy User/Problem/Submission/Roadmap và provenance testcase phải dùng đúng physical type/collation của PK hiện hữu (không giả định UUID SQL chỉ vì giá trị giống UUID). Worker identity theo provisioned ID, event/command IDs opaque bounded string trừ contract bắt buộc UUID. Digest Bytes (SHA-256 = 32 bytes), sequence/generation/revision và byte/time totals BigInt, counters Int có cap; JSON versioned/schema validated. New timestamps UTC, ưu tiên timestamptz cho mốc tuyệt đối; không đổi legacy timestamp type. BigInt qua JSON dưới decimal-string hoặc safe checked conversion theo API contract.

Prisma relation skeleton cho Parent và compatibility link (các bảng dưới bổ sung relation arrays tương ứng). Tên SQL giữ snake_case qua @@map; không áp dụng block này vào schema hiện tại ở task thiết kế:
model InteractiveExecution {
  id                 String        @id @default(uuid()) @db.Uuid
  userId             String        // match existing User.id native type before implementation
  problemId          String?       // match existing Problem.id native type
  type               ExecutionType
  status             ParentStatus
  sourceCode         String        @db.Text
  sourceDigest       Bytes
  language           String
  limits             Json
  idempotencyScope   String
  idempotencyKey     String
  requestDigest      Bytes
  version            BigInt        @default(0)
  cancelGeneration   BigInt        @default(0)
  gateClosedAt       DateTime?     @db.Timestamptz(3)
  closeCause         String?
  cancellationId     String?
  targetProfile      String
  policyVersion      String
  createdAt          DateTime      @default(now()) @db.Timestamptz(3)
  startedAt          DateTime?     @db.Timestamptz(3)
  completedAt        DateTime?     @db.Timestamptz(3)
  deadlineAt         DateTime      @db.Timestamptz(3)
  user               User          @relation(fields: [userId], references: [id], onDelete: Restrict)
  problem            Problem?      @relation(fields: [problemId], references: [id], onDelete: Restrict)
  buildJob           BuildJob?
  interactiveSession InteractiveSession?
  checkerExecution   CheckerExecution?
  finalResult        ExecutionFinalResult?
  submission         Submission?
  @@unique([userId, idempotencyScope, idempotencyKey])
  @@index([userId, type, createdAt(sort: Desc), id])
  @@index([status, deadlineAt]) // production partial index is custom SQL
  @@map("interactive_executions")
}

model Submission {
  // Existing columns/relations remain unchanged.
  executionId String? @unique @db.Uuid
  execution   InteractiveExecution? @relation(fields: [executionId], references: [id], onDelete: Restrict)
  @@map("submissions")
}
Skeleton minh họa các relation, không phải schema hoàn chỉnh; merge fields vào Submission hiện hữu, không thay model. Xác minh @@map, FK native types, defaults và relation names trực tiếp ở repo; ví dụ trên chỉ dùng String nếu PK legacy đúng String. Thêm reverse relations đúng một lần. Bảng dưới là logical field/constraint specification để hiện thực schema ở milestone 1; không tuyên bố đã chạy prisma validate.
Model cốt lõi
Model	PK / FK / cardinality	Field đề xuất (required trừ khi ghi nullable)	Unique/index, retention
InteractiveExecution	PK UUID; FK user; nullable FK problem; optional Submission unique link	type/status, immutable source+digest, language, limits/profile/policy version, required branch mask, snapshot revision/count, gateClosedAt/closeCause/cancellationId/cancelGeneration, created/deadline/start/end, version, request digest/key; NOT_STARTED/NOT_APPLICABLE branch summary khi không tạo child.	Unique owner/scope/key; history (userId,type,createdAt DESC,id) và all-types (userId,createdAt DESC,id) nếu cần; active deadline partial.
BuildJob	PK; unique FK execution; 1:N attempts	status, failureKind/code nullable, profile, currentAttemptId/generation, selectedArtifactId nullable, retry budget/policy, nextEligibleAt, deadline, version, timestamps.	Unique executionId; eligible (status,nextEligibleAt,createdAt); lease authority ở attempt, không duplicate.
BuildAttempt	PK attemptId; FK buildJob	generation, attempt outcome, worker/boot at claim nullable, runtime identity, claim request ID/digest, lease ID/token verifier/renewalSequence/leaseUntil, launch grant/fence/termination evidence, settlement status, outcome event ID/digest, version, timestamps; current reservation ref.	Unique (buildJobId,generation); partial unique unsettled per job; lease/unsettled indexes. ArtifactVersion tạo cùng attempt, có thể chưa có object.
ExecutionArtifact (ArtifactVersion)	PK artifactId; unique FK buildAttemptId; FK executionId	version, reserved object/manifest keys, size/digest nullable trước READY, language/platform/ABI/toolchain and runtime digest, lifecycle BUILDING/READY/FAILED/EXPIRED/DELETED, selected reference ở BuildJob, readyAt/expiresAt/deletedAt, quarantine cause, version guard.	Unique object/manifest key; lifecycle/expiry index. FAILED→EXPIRED được phép; EXPIRED fence new consumer; DELETED chỉ sau verified deletion. Metadata giữ sau GC.
ExecutionArtifactUse	PK; FK artifact/execution; consumer kind + typed branch/attempt FK hoặc checked scope	acquiredAt, releasedAt nullable, evidence ref; durable branch pin từ dispatch đến khi mọi consumer cần Artifact đã closed và settled.	Unique (artifactId,consumerKind,consumerId); active partial index; new reference/GC serialize cùng artifact row. Không release chỉ vì một attempt kết thúc nếu branch còn retry/new consumer.
ExecutionTestcaseSnapshot	PK UUID; FK execution; Parent 1:N	ordinal, source testcase identity/version (provenance không FK mutable), visibility, bounded input/expected/config/type, canonical digest, capturedAt. Immutable acceptance-time data.	Unique (executionId,ordinal); (executionId,sourceTestcaseId) nếu identity present; visibility/ordinal index. Không sửa snapshot tại chỗ.
InteractiveSession	PK; unique FK execution; FK selected Artifact	logical status, currentAttemptId/generation, termination reason/exit code/error ref, final metrics, input admission sequence/budget/EOF/frozen flags, output gap and final cursor metadata, currentControlGeneration.	Unique executionId; active status index. Runtime identity/lease/settlement authority ở InteractiveAttempt; không lưu output body.
InteractiveAttempt	PK attemptId; unique FK sessionId (tối đa một physical attempt)	generation, worker/boot at claim, runtime identity, claim/lease/fence metadata như BuildAttempt, process start/end, terminal payload + final-output barrier/loss metadata, stable outputEpoch, settlement state, event IDs/digest.	Unique sessionId; lease/unsettled index. Reconnect giữ nguyên attempt; không tạo attempt mới để rerun/migrate.
InteractiveControlLease	PK leaseId; FK session	controllerId, controlGeneration, expiresAt, revokedAt, last renew/claim command identity; session current generation là fence.	Unique (sessionId,controlGeneration); partial unique active WHERE revokedAt IS NULL; expire/revoke row cũ trong transaction trước khi grant lease mới.
InteractiveInputCommand	PK internal UUID; FK session	client commandId, inputSequence, controlGeneration, parentCancelGeneration, type STDIN_WRITE/STDIN_EOF, digest, byteLength, disposition, bytesWritten nullable, ACK metadata, createdAt/retentionUntil. Không payload/transcript mặc định.	Unique (sessionId,commandId) và (sessionId,inputSequence); retain metadata suốt runtime và replay horizon; Redis loss không cho phép tái admission command cũ.
CheckerExecution	PK; unique FK execution; FK Artifact	status, immutable snapshot/profile/policy, requiredCount, shardCount K, aggregate revision, cached progress summary (derived only), result/verdict/NOT_EVALUATED, committedAt; fatal/closure cause.	Unique executionId; aggregate recovery index. Shard rows là counter authority, không cập nhật tổng count trên branch mỗi result.
CheckerTask	PK; FK checkerExecution + snapshot cùng Parent	status, profile, ordinal, shardId, verdict/failure nullable, currentAttemptId/generation, nextEligibleAt, retry budget, terminal event/digest, counterAppliedAt, metrics, admission work share/release marker, version.	Unique (checkerExecutionId,snapshotId); eligible index (profile,status,nextEligibleAt,checkerExecutionId,ordinal); terminal verdict immutable.
CheckerTaskAttempt	PK; FK task	generation, outcome, claim/lease/fence/worker/runtime metadata như BuildAttempt, current reservationId, result-proof credential verifier/ref, journal event/digest, settlement/evidence, next reconcile, timestamps.	Unique (taskId,generation); partial unique unsettled per task; worker/lease indexes. Retain old attempts.
CheckerCounterShard	PK; FK checkerExecution	shardId, requiredCount, terminalCount, per-verdict AC/WA/RE/TLE/MLE/OLE counts, system/cancel counts, valid metrics sum/max, revision.	Unique (checkerExecutionId,shardId); nonnegative and terminal=sum categories, terminal≤required; fixed K; repair under branch gate.
OfficialEvaluation	PK officialResultId; unique FK submissionId & executionId, same linked Parent	state FINAL/INCOMPLETE, exact verdict nullable, incompleteCause nullable, policy/version, source Build/Checker/generation, counts, evaluated metrics/availability, committedAt, digest. No row required for pending.	Unique submissionId/executionId; immutable terminal; CHECK state/verdict/cause consistency. No official row for Trial/Playground.
ExecutionFinalResult	PK; unique FK execution; nullable officialResultId FK	formatVersion, immutable axes/branch-not-started summary, official disposition ref, safe bounded metrics/output refs, settlementAtFinalization, committedAt.	Unique executionId; same TX Parent terminal; not rewritten by cleanup/projection.
RuntimeSettlementEvidence	PK; FK execution; exactly one typed attempt FK	stable evidenceId, generation, runtime identity, no-launch/termination proof, fencing and resource cleanup flags, evidence digest/ref, observedAt, resulting settlement.	Unique evidenceId; per typed FK + observedAt indexes; CHECK exactly one FK. Attempt settlement is authority, evidence audit append-only.


Scheduling, worker và durable delivery models
Model	Fields/relations	Constraint/index, lifecycle
WorkerRegistration	PK provisioned workerId; stable host identity, pool/profile, cert identity/key ref, bootId, current ownerBackendId, connectionEpoch, ownerLeaseUntil, reconciliation readiness, heartbeat/renewal watermarks, capability/resource vector, status/draining	CAS epoch/owner; (pool,profile,status,ownerLeaseUntil); heartbeat observation cannot release runtime reservation. Never reuse host ID for a different host runtime.
ExecutionReservation	PK reservationId; execution + exactly one typed attempt FK; user/pool/profile, workerId nullable before claim, vector, generation, status RESERVED/CLAIMED/RELEASED/REVOKED, dispatch expiry, claim/release times, evidence, DRR cost/refund marker	Partial unique live reservation per attempt (history 1:N for preclaim reissue); current reservation ID checked at claim. RESERVED may revoke only with durable no-grant fence; CLAIMED release only after SETTLED. No double count on conversion.
ExecutionOutbox	PK UUID; stable eventId, event type/version, aggregate ID, bounded JSON payload/reference, availableAt, lease, attempts, sent/ack state.	Unique eventId; partial dispatch index (availableAt,createdAt) WHERE deliveredAt IS NULL AND cancelledAt IS NULL. Delete/archive only past replay/reconcile retention. Legacy OutboxJob remains.
ExecutionInbox	PK UUID; consumer, eventId, digest, disposition, aggregate/version, committedAt.	Unique (consumer,eventId); differing digest for same ID is quarantined. Retain at least max duplicate/replay horizon; official idempotency markers retained with business record.
SubmissionProjectionMarker	PK; FK Submission + OfficialEvaluation; projectionKind, status, format version, appliedAt, nextAttemptAt, retry metadata, task view completion cursor	Unique (submissionId,officialResultId,projectionKind); dedicated stable BUSINESS_EFFECT kind independent of format version; view reproject never repeats progress delta.
RoadmapProgressMetric	PK UUID; FK user/roadmap/problem; one derived row per scope and metricVersion	metricVersion, adjudicatedAttemptCount, earliest/latest accepted (createdAt,submissionId), coverageStartAt, coverageState (FULL/SINCE_CUTOFF/PARTIAL), row version.
DerivedMetricCutover	PK metricVersion (per metric); capture activation/cutoff, coverage, rebuild cursor, status, scanned/applied/skipped counts, reconciliation timestamps	Cursor for scan only; never use submission createdAt to exclude late completion. Durable capture/ledger covers all adjudications after activation.
SchedulerProfileState	PK profile; round/user cursor, policyVersion, scheduler lease/version	Serialize selection per profile; cursor/charge/reservation/outbox same TX.
SchedulerUserState	PK (profile,userId); deficit/cost, execution cursor, lastEligibleAt, revision	Eligible scan index (profile,lastEligibleAt,userId); DRR debit/refund once per reservation; no reset on temporary no-capacity.
AdmissionWorkQuota	PK executionId; owner, total/remaining bounded work units, releasedAt/version	Reserve at acceptance; release share once per terminal task or uncreated work on Build/Parent close. Retry does not recharge.
CapacityBudget	PK (scopeKind,scopeId,profileKey); configured limit, allocated resource vector, version	Durable locked/CAS accounting per applicable global/user/execution/pool/profile/worker scope. Global/user scopes not multiplied by profile; reconcile from reservations and quota rows.
ExecutionRequestReceipt	PK (ownerId,requestType,idempotencyKey); immutable request digest, selected protocol LEGACY/CANONICAL, accepted resource ID	Shared across admission feature flags; receipt + accepted records same TX. Replay original mode/result before new quota/flag decision; conflict digest rejected. Legacy clients without key remain legacy during rollout.
ExecutionProgressScope	PK (executionId,roadmapId) or equivalent immutable accepted scope list; membership evidence/version	Capture authorized applicable roadmap context at new Submit acceptance; no mutable membership lookup for historical projection. Preserve legacy solved evidence separately.
DerivedMetricEffect	PK (metricVersion,submissionId,scopeKey); source disposition identity/digest, outcome/coverage, appliedAt	Stable dedupe across backfill/live/replay; atomic effect + metric update. Legacy adjudications captured in same result transaction into durable outbox/effect intent after activation.
SubmissionTaskViewLink	PK (submissionId,snapshotId); nullable unique legacy result row ID, projection state/digest	Canonical task view keyed snapshot, no dependency on mutable/deleted Testcase FK. If legacy SubmissionResult requires existing Testcase FK, use adapter reading canonical Task instead of fabricating FK or testcase rows; preserve legacy history rows.


OfficialEvaluation là immutable official disposition; ExecutionFinalResult là Parent-terminal snapshot; CheckerTask giữ final testcase verdict, không thêm CheckerResult. Pending canonical evaluation được derive từ chưa có disposition; insert terminal row dưới Parent gate cùng durable projection/notification intent. Logical scoreAvailable chỉ theo BE-1.3.6, không tạo numeric scoring.

Legacy Submission adds nullable executionId @unique FK ON DELETE RESTRICT; old rows remain null. Keep existing SubmissionStatus/`TestcaseStatus` unchanged. RoadmapProgress, SubmissionResult, OutboxJob, PlaygroundRun, AuthSession and AILog are not dropped or renamed.
4. Cardinality and database invariants
```mermaid
erDiagram
  USER ||--o{ INTERACTIVE_EXECUTION : owns
  PROBLEM o|--o{ INTERACTIVE_EXECUTION : context
  INTERACTIVE_EXECUTION ||--|| BUILD_JOB : has
  BUILD_JOB ||--|{ BUILD_ATTEMPT : attempts
  BUILD_ATTEMPT ||--|| EXECUTION_ARTIFACT : reserves
  INTERACTIVE_EXECUTION ||--o{ EXECUTION_ARTIFACT : versions
  INTERACTIVE_EXECUTION ||--o| INTERACTIVE_SESSION : has
  INTERACTIVE_SESSION ||--o| INTERACTIVE_ATTEMPT : runtime
  INTERACTIVE_EXECUTION ||--o| CHECKER_EXECUTION : has
  INTERACTIVE_EXECUTION ||--o{ EXECUTION_TESTCASE_SNAPSHOT : freezes
  CHECKER_EXECUTION ||--o{ CHECKER_TASK : schedules
  CHECKER_TASK ||--o{ CHECKER_TASK_ATTEMPT : attempts
  CHECKER_EXECUTION ||--|{ CHECKER_COUNTER_SHARD : aggregates
  INTERACTIVE_EXECUTION ||--o| OFFICIAL_EVALUATION : evaluates
  SUBMISSION o|--o| INTERACTIVE_EXECUTION : links
  INTERACTIVE_EXECUTION ||--o| EXECUTION_FINAL_RESULT : snapshots
  INTERACTIVE_EXECUTION ||--o{ RUNTIME_SETTLEMENT_EVIDENCE : records
```
Invariant	Database enforcement	Transaction/application guard
One logical BuildJob, max one Session/CheckerExecution, one FinalResult per Parent	Unique FK executionId; ExecutionFinalResult.executionId unique.	Validate execution type: Playground→no Checker; Trial/Submit→Checker as specified; Build CE no branches. Cross-row type rules need service guard/trigger.
One official Submission per accepted Submit; legacy Submission has no Parent	Nullable unique Submission.executionId, FK RESTRICT; idempotency unique key on Parent.	Create Parent, snapshot, BuildJob/outbox and exactly one Submission in same transaction; same key+same digest returns prior; changed digest rejects. Cross-table type constraint uses transaction/trigger.
Attempt identity/current pointer	Unique (logicalJobId,generation); partial unique unsettled per BuildJob/CheckerTask; unique sessionId for InteractiveAttempt.	Current attempt pointer/generation must refer same logical entity; retry only after old SETTLED, no accepted valid result, gate open, eligible failure/budget. Current pointer and unsettled are distinct concepts.
Final disposition/snapshot immutable	Unique Submission/execution FK; CHECK FINAL has verdict, INCOMPLETE has cause and null verdict; restricted update path/immutability trigger.	Insert final row under Parent gate + outbox, no overwrite. Parent terminal Submit requires disposition, create valid incomplete closure if absent; final snapshot same TX.
Durable inbox/outbox and projection are idempotent	Unique consumer/event ID, stable outbox event ID, unique projection key.	Same eventId+digest returns stored disposition; different digest quarantines. Applied marker + metric delta in same transaction.
Counter delta once per logical task	Task unique snapshot identity and terminal state; shard row unique.	CAS PENDING/active→terminal and increment exactly one shard in same transaction, guarded by counterAppliedAt; repair from consistent snapshot with revision CAS. No count on retry-attempt failure.
Reservation release	CHECK terminal reservation states match release timestamp; partial unique live reservation per typed attempt.	RESERVED revoke only under claim CAS proving no launch grant; reschedule same unclaimed attempt with new reservation ID. CLAIMED release only after verified SETTLED. Admission work release independent logical closure.
Artifact immutable and GC safe	Unique reserved object/manifest key (digest not globally unique); FK uses.	Serialize reference creation and EXPIRED transition under artifact lock, fence new references, delete object outside TX, verify then DELETED. Never delete based solely on S3 TTL.


Custom SQL required for partial unique indexes, CHECK constraints, composite same-owner relations and terminal immutability where needed. Avoid cross-table CHECK. Examples below use logical snake_case names; generate against actual mappings in milestone 1:
CREATE UNIQUE INDEX uq_checker_unsettled_attempt ON checker_task_attempts(task_id)
WHERE settlement_status <> 'SETTLED';
CREATE UNIQUE INDEX uq_checker_live_reservation ON execution_reservations(checker_task_attempt_id)
WHERE checker_task_attempt_id IS NOT NULL AND status IN ('RESERVED','CLAIMED');
ALTER TABLE runtime_settlement_evidence ADD CONSTRAINT evidence_one_attempt
CHECK (num_nonnulls(build_attempt_id, interactive_attempt_id, checker_task_attempt_id) = 1);
ALTER TABLE execution_reservations ADD CONSTRAINT reservation_one_attempt
CHECK (num_nonnulls(build_attempt_id, interactive_attempt_id, checker_task_attempt_id) = 1);
Apply analogous partial indexes to Build/Interactive reservations. NOT NULL required for settlement/status guards. Composite FKs or checked service transactions enforce same Parent for snapshot, artifact, attempt, evidence and official link; typed foreign keys prevent polymorphic orphan. Use NOT VALID then VALIDATE for large FK/CHECK where supported, not for UNIQUE. Build unique indexes concurrently on populated tables only with compatible migration execution; verify validity. Do not silently repair drift with IF NOT EXISTS.
Lock order
Lock order for all participating transactions (omit irrelevant rows): request receipt (acceptance only) → Parent gate → branch gate → logical job/task/session → attempt/control lease → artifact (if needed) → reservation → shared capacity budgets (fixed sorted scope keys) → counter shard → OfficialEvaluation/Submission → progress/metric rows sorted by key → markers/outbox. Scheduler per-profile cursor lock precedes Parent gate; no path locks a profile cursor while holding Parent. Refund/reconciliation uses separate durable intents if needed to respect order. Multi-row locks sorted within each scope; no network/S3/SQS/gRPC while holding locks. Acceptance locks quota after receipt; scheduler candidate discovery is nonlocking/bounded, revalidate under lock. Worker owner changes/claim authorization use a consistently ordered WorkerRegistration guard before Parent (never reacquire worker row after Parent); heartbeat telemetry separate from hot owner fencing.
- Task result TX obtains Parent FOR SHARE (or equivalent conflicting with gate update) and compatible Checker branch gate, then locks only logical task/attempt and one shard. Do not take exclusive CheckerExecution row lock or update Parent/branch-wide progress on every result. Stop/finalization takes Parent exclusive first; fatal Checker closure/repair uses exclusive branch gate; all result writers obey guards. For stdin admission serialize same Parent shared gate + session/control lease; EOF/Stop fences respected. Reconciler may update historical settlement after gate closed; no business outcome rewrite.
- Aggregate wakeups use stable per-delta outbox IDs or durable dirty mechanism without one contended branch row per result. Aggregator takes Parent gate then Checker branch exclusive, reads fixed K shards in consistent snapshot, verifies terminal total/trust and commits final once; repair recomputes under consistent exclusive gate or revision-validated snapshot across all shards, never overwrites concurrent deltas. Progress revision reflects consistent shard snapshot and monotonic publishing; do not confuse with per-result global revision.
- Projection starts from committed immutable disposition, locks Submission and sorted metric rows, never reacquires Parent/branch. Unique markers and business delta in same TX. For locks spanning admission/worker/dispatch/GC paths, milestone 1 verifies actual query lock order via concurrency tests; retry deadlock/serialization errors with bounded idempotent transaction retry.
5. Indexes by query path
Query	Index proposal
Owner execution history	(userId,type,createdAt DESC,id); separate optional problem filter index only if query stats justify it.
Active Parent/Session	Partial Parent (status,deadlineAt) for nonterminal; Session (workerId,status,leaseExpiresAt) partial active; unique execution FK.
Build eligibility/lease reconciliation	Partial (status,nextEligibleAt,createdAt); (leaseUntil) on leased attempts.
Checker scheduler	Partial eligible (profile,status,nextEligibleAt,checkerExecutionId,ordinal); scheduler cursor/user eligibility keys; bounded candidate window, no full scan.
Unsettled attempts/reservations	Partial (leaseUntil,nextReconcileAt) by nonsettled attempts (including terminal Parent); live reservation by typed attempt + (profile,status,expiresAt); quota/budget PK scopes.
Artifact lookup/GC	Unique object key; (lifecycle,expiresAt); active-use partial index by artifact.
Worker owner/lease	PK workerId; (pool,profile,status,leaseExpiresAt); connection epoch stored on row, not queried via unbounded history.
Outbox/inbox/projection	Partial outbox (availableAt,createdAt) pending plus durable reconciliation of sent-but-unclaimed/unsettled intent; inbox (consumer,eventId) unique; partial projection (status,nextAttemptAt).
Submission/history	Add history index (userId,createdAt DESC,id) (current schema has only global createdAt and user/status/problem composite); keep status/deadline indexes if explain plans still use them. Submission.executionId unique. Add adjudication access by official-result state/date only if analytics requires it.
RoadmapProgress/metrics	Keep current unique (userId,roadmapId,problemId) and indexes (userId,roadmapId), (roadmapId,problemId); version metric unique scoped by metricVersion.
Leaderboard	Partial accepted source index (userId,problemId) WHERE status='ACCEPTED' for legacy transition; canonical OfficialEvaluation index by state/verdict/submissionId. Validate plans before retaining alongside existing composites.


Do not duplicate equivalent prefix indexes without EXPLAIN (ANALYZE, BUFFERS) on representative data. No per-event N+1 or full CheckerTask scan; query fixed K counter shards for aggregate. Large-index build uses online/concurrent strategy where DB/version and Prisma migration runner permit; verify index validity before cutover. Index widths, JSON payloads, expected task counts and K need load benchmark.
6. Migration and rollout
Expand-and-cutover sequence
1. Preflight, read-only: verify _prisma_migrations, actual DB schema vs schema.prisma, Postgres version, row counts, FK/index validity, volume/backup restore readiness, S3/Redis regions. Pay special attention to the 20261013 IF NOT EXISTS migration and environments that may already contain a differently shaped table. Take baseline query plans; do not “repair” drift by replaying old migrations.
2. Expand: add new canonical enums/tables, nullable Submission.executionId, indexes, receipt/projection/capture metadata. No legacy PK conversion or bulk fake Parent. New tables constraints at creation; populated legacy nullable FK and indexes staged safely. Migration SQL reviewed for DROP/rewrites, lock duration and failure recovery; validate Prisma generated client and fresh/legacy fixture DB first.
3. Deploy compatibility release: flags off; all admission paths support shared request receipt for keyed requests, legacy result writers support hidden redaction + durable adjudication capture before metric rebuild. Verify old/new client contracts, migration status, DB health and additive rollback compatibility. Old binary that lacks capture/receipt cannot serve canonical traffic.
4. Dual-compatible operation: route by negotiated client protocol/type/cohort and receipt before feature flag evaluation; new canonical request creates only Parent flow + one linked Submission, no legacy job. Legacy client lacking key or requiring prefilled stdin stays legacy until upgraded. Retries crossing flag changes resolve original receipt, never switch mode; pre-receipt legacy requests cannot be deduplicated retroactively, drain/expire retry window or keep route sticky.
5. Progressive cutover: enable Playground, Trial, then Submit by feature flag/allowlist; retain old history routes/status adapter. Monitor duplicate inbox/outbox, projection lag, counter reconciliation, lease/settlement backlog, query latency, DB locks, S3 integrity and hidden-data redaction.
6. Legacy drain: stop new legacy admissions when ready, keep legacy workers/results and deadlines. Verify durable legacy pending rows/outbox, runtime inventory where available, DLQ/redrive and queue telemetry; queue depth alone not proof. Route late messages by stored protocol/record; reject stale/terminal result durably. Keep canonical and legacy command/result processors separate.
7. Metric cutover: follow section 7 with explicit cutoff/watermark and separate metric version. Validate before changing UI/API consumers.
8. Contract/deprecation: only after stable operation, no unresolved legacy executions, restored backup drill and agreed retention window, propose a separate approval for legacy flow deprecation. This design does not authorize dropping legacy tables/enums/routes.
Feature flags should be per execution type and environment/cohort, with kill switch for new admissions only. Disabling a flag does not abandon in-flight canonical executions: keep worker consumers, projector and reconciler running until each is closed/settled or explicitly escalated.
Migration failure and rollback boundary
- Failed additive migration: stop rollout; inspect _prisma_migrations, DDL state and invalid indexes; correct forward with a new migration. Never reset/drop production data to recover.
- App deploy failure after expansion but before canonical acceptance: roll back binary, retain additive schema. After canonical records exist, use compatibility release/kill switch with canonical readers/projector/reconciler still running; never blindly revert to pre-compat binary that misreads linked Submission or exposes hidden data.
- New flow failure with in-flight work: stop new canonical admissions, retain processors and shared request receipts. Drain/recover canonical work before reverting workers. Legacy fallback for new requests only after receipt/protocol decision; existing keyed request keeps original mode. Do not switch same request into another idempotency domain.
- Restore is disaster recovery, not routine code rollback. Follow backup/PITR procedure against a verified target; current Docker deploy script backs up before migration, but this local Compose script does not prove production restore readiness.
7. Progress and leaderboard cutover
BE-1.3.6 fixes semantics: attempt count increments once for FINAL CE or full valid adjudication; no increment for PENDING/INCOMPLETE/operational failures. isSolved is monotonic; solvedAt is earliest ACCEPTED by stable (Submission.createdAt, submissionId), lastSubmissionId latest ACCEPTED by the same order. Accuracy is accepted / adjudicated (FINAL AC/WA/RE/TLE/MLE/OLE/CE); denominator zero is null/N/A. Ranking tie-break remains total official requests including pending/incomplete. Do not infer new exact verdict from a legacy SYSTEM_ERROR/RUNTIME_ERROR fallback.

Historical Submission.status supports much of the legacy classification, but RoadmapProgress.attemptCount currently includes SYSTEM_ERROR. RoadmapProblem has no membership history; deletes cascade, so old submissions cannot always be mapped to the roadmap membership at submission time. lastSubmissionId and solvedAt may also reflect event arrival order. Therefore:
1. Keep existing legacy progress values and solved evidence; do not relabel old count. New Submit captures immutable applicable roadmap scope at acceptance; do not guess historical membership or change scope on late projection. If capture not sufficient, keep metric coverage explicit.
2. Deploy durable adjudication capture on every result writer first, including legacy. Activate metricVersion under coordinated writer cutover (drain old binaries/transactions or brief controlled write barrier); record coverage cutoff. Every subsequent terminal adjudication writes capture intent atomically with result, regardless of Submission.createdAt. Backfill only supported historical status/scope; record ambiguous scopes.
3. Rebuild from consistent snapshot or resumable keyset scan with capture active. (createdAt,id) is traversal key, not completeness/commit watermark. Replay all captured adjudications (including old-created submissions completing during rebuild); apply DerivedMetricEffect unique per metricVersion/submission/scope in same TX as delta. Backfill/live overlap deduped; a PENDING row seen by scan does not suppress later FINAL. Do not treat sequence allocation order as commit order. Maintain capture/reconcile until read cutover; verify no unapplied intents under a coordinated barrier or consistent high-water protocol. No addition to old count under new label.
4. Preserve legacy isSolved=true even if new metric coverage is partial. Min/max ACCEPTED ordering uses stable (createdAt,submissionId); retain legacy solved/ordering fields when evidence incomplete. Compare coverage, count by status, accepted sets, per-scope effects, pending capture and duplicate keys before switch. Coverage since cutoff means adjudications captured since activation, not necessarily submissions created since cutoff; UI label accurately.
5. Leaderboard can derive exact numerator/denominator from canonical evaluations for new records and supported legacy terminal statuses for old records. Exclude SYSTEM_ERROR/PENDING from adjudicated denominator; preserve total request tie-break. Store/read canonical disposition as authority, dedupe by submissionId; do not mutate historical Submission statuses.
No production data is changed/backfilled in this design task.
8. Implementation roadmap (not started)
Milestone	Scope / anticipated modules	Dependency and acceptance	Tests and rollback
0. Persistence preflight	Read-only repo/Prisma/migration inventory, available DB drift/version/units, restore access and test target	Before schema edits; distinguish verified vs inaccessible environment; no prod write	Inspect migration files and available schema; isolated restore drill only with explicit authorized backup/target; stop on unexplained drift.
1. Persistence foundation	schema.prisma, additive migration SQL, generated client, transaction/gate helpers	Milestone 0 gates; feature flags off; new constraints and relation types match actual legacy	prisma validate/generate, fresh DB + legacy fixture migration on disposable DB, constraint/lock tests. No production migration without separate approval.
2. Acceptance + immutable snapshot	execution/submission services, validation, snapshot records, idempotency/outbox	Milestone 1; one Parent+Submission transaction; Trial/Submit acceptance-time snapshots	Duplicate request/payload conflict/zero testcase/concurrent acceptance tests; flag off stops new flow.
3. Worker registry + gRPC foundation	mTLS identity/owner/epoch, control streams, claim/renew and source retrieval contracts	1/2; registration/claim test with fake worker; no runtime launch	Proto compile, auth/stale epoch/claim concurrency/drain tests; flags off.
4. Build + Artifact	Build SQS, Go build executor, S3 private artifact verify, cancel/settlement/reconciliation	2/3 + BE-1.3.2; verified READY with one selected version, independent branch intents	Duplicate/lost event/lease expiry/integrity/GC tests; no legacy worker change required for new path.
5. Interactive runtime + WS	trusted supervisor, session runtime/gRPC/WS, durable stdin ledger, output replay, cancellation	3/4 + BE-1.3.3/4; same process across disconnect, no duplicate input	Concurrent sessions, restart, short-write, gap/flood/stop/cleanup; flags off for new admissions.
6. Checker scheduling	DRR, quotas/reservations, task attempts, SQS+gRPC, journal and K-shard aggregation	3/4 + BE-1.3.5; independent Checker pool	Fairness, expiry/claim CAS, retry/settlement/repair/autoscale tests; new admission remains off.
7. Final result/projection	canonical dispositions, legacy adapter, metric capture/effects, history/leaderboard	2/5/6 + BE-1.3.6; independent adjudication and Parent snapshot	Full verdict matrix, duplicate/restart/out-of-order projection, late-createdAt cutover and hidden redaction tests.
8. Frontend integration + progressive rollout	REST/WS UI, public suggestions, Terminal vs Checker, monitoring, end-to-end reconcile/flags	1–7; no correctness blockers, verified deployment/restore	E2E failure injection, canary Playground→Trial→Submit, legacy drain, metric cutover, rollback by new-admission flag.


9. Acceptance criteria
- Every approved execution state/result and cardinality has a durable representation; no Redis/S3/worker-local competing authority.
- Constraints, transaction gates and idempotency prevent duplicate Parent/Submission, task attempt, verdict, counter, reservation release or projection effect.
- New flow uses indexed queries and fixed K-shard aggregation; no unbounded per-event task scan or output-chunk DB writes.
- Migration is additive and preserves all legacy rows/routes/statuses; old in-flight jobs can drain without dual processing.
- Rollback disables new admission or reverts app while retaining additive schema and processors for in-flight work.
- Progress/leaderboard use separate metric-version cutover, exact BE-1.3.6 semantics, idempotent rebuild and explicit incomplete coverage; no historical fabrication/double count.
- Hidden testcase contents never enter public history; Artifact GC waits for all consumers to be SETTLED and no live reference.
Approval: Người dùng đã phê duyệt BE-1.3.7 làm APPROVED — DESIGN BASELINE. BE-1.x Architecture Design hoàn tất; chuyển sang implementation roadmap BE-2.x. Chưa bắt đầu BE-2.1.
