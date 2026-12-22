# BE-1.3.2 — Build/Artifact Protocol & Reliability

**Trạng thái: APPROVED — DESIGN BASELINE** — tài liệu thiết kế đã được người dùng phê duyệt; chưa triển khai.

Phạm vi: Build Job/Attempt, artifact, protocol, reliability và dispatch branches. Kế thừa [BE-1.3.1 State Machine Design](./BE-1.3.1_STATE_MACHINE_DESIGN.md) (APPROVED DESIGN BASELINE) và [BE-1.2 Execution Domain Design](./BE-1.2_EXECUTION_DOMAIN_DESIGN.md). Không thay đổi code, schema, API/gRPC, Docker, database hoặc migration.

## 1. Hiện trạng repository và khoảng cách cần xử lý

- Backend hiện gửi `JudgeJob` trực tiếp vào AWS SQS; body chứa `submissionId`, `testcaseId`, loại nghiệp vụ, source code, input, expected output và limits. Official Submit ghi `Submission`/`SubmissionResult`/`OutboxJob` trong PostgreSQL; Playground lưu DB, Trial giữ kết quả tạm ở Redis.
- Go worker hiện đọc một job mỗi lượt, điều phối C++/Python executor, rồi publish result sang SQS. SQS visibility timeout là 120 giây; backend nhận tối đa 10 result messages mỗi poll. Cơ chế hiện tại là at-least-once, không đảm bảo exactly-once.
- Mỗi message hiện tự compile và chạy một testcase trong executor. C++ dùng `gcc:14`, compile trong container riêng, giới hạn compile bằng timeout và RAM, sau đó chép executable sang container chạy; Python dùng `python:3.12-slim`. Docker runtime áp giới hạn CPU/RAM/process/output và xóa container sau khi chạy.
- Chưa có Build Worker Pool độc lập, BuildJob/BuildAttempt, Artifact Store, manifest/checksum contract, hay hai dispatcher Interactive/Checker dùng artifact chung. Đây là target BE-1.3; không phải mô tả tính năng đã có.

## 2. BuildJob, BuildAttempt và Artifact Version

| Khái niệm | Vai trò | Cardinality / invariant |
|---|---|---|
| Parent `InteractiveExecution` | Execution request và cancellation gate. | Một Parent có một logical BuildJob. |
| `BuildJob` | Công việc build logic, giữ yêu cầu build ổn định và trạng thái tổng. | Một BuildJob/Parent; Retry tạo attempt mới, không tạo logical job mới. |
| `BuildAttempt` | Lần worker thực sự claim/build; gồm `buildAttemptId`, `fencingGeneration`, lease và runtime evidence. | BuildJob 1:N attempts; mỗi attempt có ID/generation mới. Attempt cũ không bị ghi đè. |
| `ArtifactVersion` | Immutable metadata/object do đúng một attempt tạo ra. | Một version riêng mỗi BuildAttempt; attempt lỗi có thể chỉ có metadata `FAILED`, không có object. |

BuildJob giữ execution/language/limits/source reference, retry policy reference, deadline, trạng thái và current attempt/generation. Attempt lưu worker/lease, start/end, outcome/failure class, runtime settlement evidence, Artifact ID/key/checksum/manifest, và event IDs đã commit. Source/config và testcase snapshot được cố định khi Parent được tiếp nhận; Build worker không đọc testcase mutable.

### BuildJob flow

1. Backend tiếp nhận Run/Trial/Submit trong transaction: tạo Parent, immutable request/source reference, testcase snapshot (Trial/Submit), BuildJob, initial BuildAttempt và Build outbox intent. Idempotency key unique theo user/request; cùng key và payload khác bị từ chối.
2. Build dispatcher publish command lên Build SQS queue. Nếu send thành công nhưng DB chưa đánh dấu published, dispatcher có thể gửi lại; duplicate là hợp lệ.
3. Build worker nhận message và claim qua authenticated gRPC. PostgreSQL chỉ cấp durable claim nếu Parent gate còn mở, attempt/generation hiện hành, retry đủ điều kiện và capacity được reserve. Worker chỉ launch sau claim hợp lệ; sandbox identity cố định theo attempt ID + generation, nên claim response retry không tạo sandbox trùng.
4. Sau claim, worker lấy source/config bất biến qua gRPC với quyền giới hạn theo attempt và xác minh source digest. Sau durable claim, worker xóa command message; chỉ gia hạn SQS visibility trước khi xóa. Backend lease + Reconciler xử lý worker crash sau khi message đã xóa.
5. Worker upload object và manifest; gửi completion/failure event. Backend xác minh attempt/token, trạng thái Parent, object/manifest/checksum, rồi commit attempt outcome + Artifact state + durable outbox trong transaction.
6. Nếu build thành công, Backend mở dispatch transaction cho branches sau xác minh Artifact READY. Nếu Build thất bại, không dispatch branch; phân loại outcome theo bảng tại mục 3.

```mermaid
sequenceDiagram
  participant API as Backend API
  participant DB as PostgreSQL / Outbox
  participant Q as Build Command SQS
  participant EQ as Build Event SQS
  participant W as Build Worker
  participant D as Docker Build Sandbox
  participant S3 as Private Artifact Store
  participant R as Reconciler / Result Consumer
  participant BQ as Interactive + Checker Outboxes

  API->>DB: TX: Parent + snapshot + BuildJob/Attempt + outbox
  DB-->>Q: Publish BuildRequested (at-least-once)
  Q-->>W: Receive command
  W->>API: Claim attempt (IDs + generation + worker)
  API->>DB: CAS gate/current generation + lease + capacity
  API-->>W: Durable claim + fixed sandbox identity
  W->>API: Fetch immutable source/config (authenticated gRPC)
  API->>DB: Authorize attempt-scoped source reference
  API-->>W: Source/config + expected digest
  W->>W: Verify source digest
  W->>Q: Delete command after durable claim
  W->>D: Build in isolated container
  D-->>W: outcome + output/diagnostics
  W->>S3: Upload immutable payload, then manifest commit marker
  W->>EQ: Publish BuildCompleted/BuildFailed (stable event ID)
  EQ-->>R: Deliver event (at-least-once)
  R->>S3: Verify object bytes/storage-verified checksum, manifest and size
  R->>DB: TX: accept event + settle outcome + Artifact + branch outboxes
  DB-->>BQ: Dispatch required branches independently
```

## 3. Build strategy and outcome contract

### C++

- Compile source exactly once for a successful execution attempt in a Build sandbox; do not compile per testcase or again in Interactive/Checker.
- Preserve source/compiler diagnostics as Build output. Classify deterministic source/compiler diagnostics as `COMPILE_ERROR`; distinguish infrastructure failure, build timeout, artifact write/integrity failure and invalid toolchain configuration. Never represent infrastructure failure as compile error.
- Enforce configurable compile wall-time, CPU, memory, PID, output/diagnostic and artifact-size limits. Current worker has a 10-second compiler timeout, per-container resource limits and a 32 MiB executable-copy cap; these are current implementation observations, not production policy values.
- Successful output is one executable Artifact Version for the selected target platform. Interactive and every CheckerTask use that same version; each still runs in its own sandbox/process.

### Python

- Build prepares one immutable source Artifact; it does not use C++ compilation or create a native executable.
- Validate encoding, request size, language/runtime compatibility and source syntax once. `ast.parse`-style syntax validation is sufficient to detect syntax errors without executing user code; validation does not promise the program will run successfully.
- Interactive and Checker use the same source Artifact and pinned Python runtime image.

### Runtime compatibility

Baseline target is Linux amd64, C++ GCC 14 and Python 3.12. Pin image digests after checking the actual deployment architecture. Artifact manifest binds `language`, target OS/architecture, executable format/ABI where applicable, compiler/runtime image digest, compiler/runtime version, build flags and artifact format. Each Parent selects one target platform/toolchain profile; Build and Runtime pools must match it, including ABI, executable format and runtime dependencies. Do not compile again in Interactive/Checker or silently build separate artifacts for the two branches.

| Build outcome | Attempt / Parent effect | Branch dispatch |
|---|---|---|
| `SUCCEEDED` + Artifact verified `READY` | Commit attempt completion once. | Create required branches. |
| `COMPILE_ERROR` | Terminal build outcome; preserve diagnostics. | None. Parent follows approved Compile Error mapping. |
| Retryable infrastructure error | Attempt records classified failure. Retry only after prior attempt `SETTLED`, Parent open, budget available and no accepted completion. | None until a current attempt produces READY. |
| Build timeout / configuration error | Preserve outcome/failure code; no retry by default under BE-1.3.1. | None. |
| Artifact integrity error before dispatch | Quarantine the invalid artifact. Retry only after the prior attempt is `SETTLED` and retry guards/policy allow it. | None until a valid current attempt produces READY. |
| Artifact integrity error after dispatch | Quarantine artifact and block new consumers; handle affected consumers under their lifecycle. Do not replace the version or rebuild already-dispatched branches automatically. | No new dispatch. |
| Worker loss / uncertain outcome | Attempt `INTERRUPTED`; settlement independently `PENDING`/`UNRESOLVED`. | None; no replacement until old attempt is SETTLED. |
| Parent Stop/deadline wins | Close acceptance and future claims; cancel active build and reconcile. | None, even if late object appears. |

`BuildFailed` preserves BE-1.3.1 classifications. In the protocol envelope, `ARTIFACT_INTEGRITY_ERROR` is represented as `failureKind=SYSTEM_ERROR` with the distinct `failureCode=ARTIFACT_INTEGRITY_ERROR`; it must not be collapsed to an undifferentiated system error. `ARTIFACT_UPLOAD_ERROR` is likewise a `failureCode` under `SYSTEM_ERROR`. Integrity retry follows BE-1.3.1: retry only when transient and all guards pass; otherwise close as `SYSTEM_ERROR` and quarantine the artifact. `COMPILE_ERROR`, `BUILD_TIMEOUT`, `SYSTEM_ERROR` and `CONFIGURATION_ERROR` retain their baseline meanings; Build Timeout and Configuration Error do not retry by default. Include bounded diagnostics/reference and a worker retryability hint. Cancellation acknowledgement is a separate event; `INTERRUPTED` is derived from unresolved attempt state, not reported as a build failure class. Backend validates classification and remains authoritative for retry eligibility and Parent mapping.

Exact retryable failure taxonomy, counts/backoff and numeric resource limits remain configurable/TBD; do not infer safety from a depleted retry budget.

## 4. Artifact storage and lifecycle

### Storage choice

| Option | Fit for independent/autoscaled pools | Main concern |
|---|---|---|
| Worker-local filesystem | Poor: only the worker host sees it. | Cannot reliably hand artifact to another pool/host; host loss loses bytes. |
| Shared filesystem | Possible. | Adds shared mount/availability/permission/throughput coupling and does not suit isolated autoscaling as well. |
| Private Amazon S3 | Good: independent pools fetch the same immutable object across hosts with IAM access. | Requires bucket/KMS/IAM/lifecycle setup and transfer/cost controls. |

**Decision:** a private Amazon S3 bucket in the deployment region is the canonical Artifact Store. PostgreSQL stores metadata, checksum, lifecycle state and references; Redis never stores compiled binaries. Worker-local storage is only a temporary bounded cache keyed by checksum, never durable authority. Bucket, IAM/KMS configuration and retention setup are deployment work.

### Object contract

- Backend generates `artifactId`, version and opaque key, for example `artifacts/{executionId}/{buildAttemptId}/{artifactVersion}/payload`; never allow user-controlled object paths.
- Attempt writes to a unique key with conditional create/no overwrite. READY bytes are immutable. Retrying writes a new attempt/version/key; it never replaces an object consumed by another branch.
- Worker computes SHA-256 and byte size; upload carries the object-store checksum. A manifest is written last as a completion marker and includes execution/build/attempt IDs, generation, artifactId/version, language, platform/toolchain metadata, checksum, size, schema version and stable completion event ID. Event IDs are deterministic per attempt/generation/type so retries reuse the same ID. SQS retention is finite; recovery relies on durable PostgreSQL state, outbox republication and the Artifact manifest/object, never on SQS retention alone.
- Backend accepts READY only after current-attempt/generation checks and object/manifest/size verification. Verify checksum from actual object bytes or a trustworthy checksum verified by S3; a checksum merely self-declared in the manifest is insufficient. An event payload alone is not proof of upload. Consumers verify integrity before use and have read-only access.
- Separate IAM roles/policies: Build may write only its attempt prefix and read required source; Interactive/Checker may read approved READY artifacts; Backend/Reconciler may inspect metadata and clean up only after guards. No public access. Encryption at rest and TLS in transit; KMS key choice is deployment configuration.
- Artifact lifecycle: `BUILDING → READY → EXPIRED → DELETED`, or `BUILDING → FAILED`. `READY → FAILED` only for integrity quarantine, never mutate bytes. Retention duration, bucket lifecycle and audit retention are configurable/TBD.
- GC requires Parent/attempt not accepting new consumers, no active branch/claim/reference, consumer release/terminal evidence, and retention eligibility. Artifact GC is separate from Build/Interactive/Checker runtime cleanup. Unknown consumer/runtime means retain and reconcile, not delete.

## 5. Logical Build protocol and SQS behavior

### Transport recommendation

Use two AWS **Standard SQS** queues: Build Command and Build Event. SQS provides at-least-once delivery; ordering is not relied upon. PostgreSQL is the durable authority for claim, lease, generation and execution state. Use transactional outbox/inbox, CAS/version and idempotency, not exactly-once assumptions. Worker-to-Backend claim, lease and attempt-scoped source/config retrieval use authenticated internal gRPC; protobuf and authentication details are specified in BE-1.3.4. A worker launches only after a valid durable claim.

Build commands should carry identifiers, not testcase secrets or unrestricted source blobs:

| Field | Required | Purpose |
|---|---:|---|
| `schemaVersion`, `eventId`, `eventType=BuildRequested` | Yes | Versioning and command deduplication. |
| `executionId`, `buildJobId`, `buildAttemptId`, `fencingGeneration` | Yes | Parent, logical job, attempt and stale-generation rejection. |
| `sourceRef` / source digest | Yes | Opaque reference/digest only; source/config is immutable at Parent acceptance and retrieved after claim with attempt-scoped authorization. |
| `language`, `targetPlatform`, `toolchainProfile` | Yes | Select matching pinned toolchain. |
| `limits` | Yes | Wall/CPU/memory/PID/output/artifact caps and unit/version. |
| `deadlineAt`, `artifactId`, `artifactVersion`, `artifactKey` | Yes | Deadline and server-reserved immutable output destination. |
| `idempotencyKey` | Yes | Stable logical command identity across republish. |

No worker may choose artifact keys, limits, testcase scope or execution type based on untrusted message content without Backend authorization. Message and event payloads are schema validated and size bounded.

### Claim, lease, ACK and event rules

1. Dispatcher sends the outbox command; after SQS accepts it, mark outbox delivery with lease/CAS. Crash between send and DB update may republish, so consumers dedupe by event ID and claim against current attempt/generation.
2. Worker requests atomic `ClaimBuildAttempt` over authenticated gRPC. Backend checks Parent gate, current attempt/generation, retry eligibility, platform capability and capacity, then durably records one lease and fixed sandbox identity. A retry of the claim returns the same identity; worker inspects/reconciles it and never launches a duplicate. Worker launches only after receiving a valid durable claim.
3. After claim, worker retrieves immutable source/config through attempt-scoped authenticated gRPC and verifies the expected source digest before Build. It cannot read mutable source or source belonging to another execution. Build Command contains a source reference/digest only, no source blob or testcase data. Worker deletes the command after durable claim; SQS visibility may be extended only until deletion. A temporary claim failure or unavailable Backend is not ACKed as successful. Duplicate/stale commands are ACKed only after durable disposition is verified. After deletion, Backend lease and Reconciler own recovery; lease expiry does not prove process termination.
4. `BuildStarted`, `BuildCompleted`, `BuildFailed`, cancellation acknowledgement and `RuntimeSettlementEvidence` include a stable event ID, schema version, all IDs/generation, lease/claim identity, timestamp for observability (not race ordering), and relevant manifest/failure/evidence fields. Re-publishing an event reuses its ID; PostgreSQL inbox deduplicates it. If a completion event cannot be published, durable manifest/object reconciliation remains the recovery path.
5. Build Event consumer commits inbox/dedupe and state/outbox in a durable transaction before deleting the message. Duplicate/stale events are ACKed only after durable disposition is confirmed. Transient DB/storage failures are not ACKed; invalid messages follow configured quarantine/DLQ policy.
6. Completion recovery/acceptance requires the current attempt and generation, no fencing, an open Parent acceptance gate and verified integrity. Active lease validity is not the sole criterion for Reconciler recovery. CAS/state version decides races; timestamps do not. Terminal outcome is not overwritten.

## 6. Reliability and recovery matrix

| Failure | Durable state / transition | Recovery and retry | ACK / duplicate rule |
|---|---|---|---|
| Worker disconnect during Build | Keep BuildAttempt `RUNNING` then `INTERRUPTED`; preserve lease, worker/container identity and settlement evidence. | Reconciler inspects worker/host/container by attempt labels. No migration. Retry only after attempt `SETTLED`, policy eligible and Parent open. Unknown process retains capacity. | Do not treat visibility/lease expiry as completion. Redelivery cannot claim active/stale attempt. |
| Build succeeds, artifact upload fails | Attempt has no READY artifact; record `SYSTEM_ERROR` with `failureCode=ARTIFACT_UPLOAD_ERROR` if known. | Retry only after old sandbox/process is `SETTLED`, the policy permits retry, and all guards pass. Partial objects are unreferenced; clean only under attempt state and GC guard. | No `BuildCompleted`; no READY transition. |
| Upload succeeds, Worker loses connection before publishing completion | Payload and manifest are durable at the immutable attempt key; BuildAttempt remains incomplete. | Reconciler reads/verifies them and can accept completion only if generation remains current, attempt is not fenced, Parent gate is open and integrity passes. Do not require active lease as the only recovery condition; do not blindly rebuild. | Worker retries the same deterministic completion event ID if it can reconnect. Object/manifest reconciliation is fallback if event never arrives. |
| Completion event is delivered more than once | Event ID and attempt/generation disposition are durably deduplicated in PostgreSQL. | Commit the accepted completion once; a stale/fenced/closed-gate event is a durable no-op for business state. | ACK only after inbox/state/outbox commit or durable stale disposition. |
| Backend restarts while Build is completing | Parent, attempt, lease, outbox/inbox and Artifact metadata are durable; S3 object/manifest may already exist. | Reconcile in-flight attempts and manifests. A verified completion can recover after lease expiry only if still current, unfenced and Parent gate open. | Recovery does not depend on in-memory callback or one message. |
| Stop/deadline wins before completion acceptance | Parent cancellation/deadline gate + intent durable; active attempt is cancelled/reconciled. | No new claim/dispatch. Late upload is not accepted for branch creation; retain as orphan until attempt settlement and GC guards pass. | Late completion cannot reopen Parent or create branches. |
| Artifact READY, branches absent | Artifact and Parent state durable. | One transaction validates READY/current attempt/open gate, creates all required branch records/tasks from acceptance-time snapshot and both outboxes. | Unique Parent/branch/task keys make replay idempotent. If gate closed, do not dispatch. |
| Integrity failure before dispatch | Quarantine Artifact; it cannot become READY or be claimed. | Retry may create a fresh Artifact Version only after old attempt is `SETTLED` and retry policy/guards allow it. | Reject completion and durably record disposition before ACK. Preserve evidence. |
| Integrity failure after dispatch | Quarantine Artifact and block new consumers. | Identify and handle affected consumers under their own lifecycle. Do not automatically replace the Artifact Version or rebuild already-dispatched branches. | Persist the integrity incident/disposition; never treat the object as valid. |
| Retry budget exhausted | Logical BuildJob records final classified failure; old attempt settlement remains independent. | No automatic retry; continue reconciliation/capacity reservation for any unsettled attempt. Parent follows BE-1.3.1 failure mapping. | Duplicate exhaustion/failure events are idempotent; exhaustion is not termination proof. |

### Runtime Settlement invariant

For BuildAttempt, `SETTLED` requires process/container termination verified, attempt-scoped resources cleaned, and required logical fencing complete. If termination is verified but cleanup is ongoing, settlement is `PENDING`; if process/resource disposition cannot be verified, it is `UNRESOLVED`. Fencing blocks accepted writes/results but does not stop a process. `UNRESOLVED` attempt continues to consume reserved capacity and is never retried or garbage-collected as if stopped. Reconciliation continues even after Parent terminalization, per BE-1.3.1.

## 7. Artifact READY and branch dispatch transaction

Backend may dispatch only when all guards pass:

1. Parent cancellation/deadline gate remains open and Parent is in a dispatchable lifecycle.
2. BuildAttempt is the current accepted generation and its successful completion is durably committed.
3. Artifact metadata is READY; immutable object, manifest, platform/toolchain, size and checksum verify.
4. Branch set is derived from fixed Execution Type and acceptance-time snapshot: PLAYGROUND→Interactive; Trial→Interactive + Public Checker; Submit→Interactive + Public+Hidden Checker.
5. In one PostgreSQL transaction, mark dispatch decision, create required InteractiveSession/CheckerExecution/CheckerTasks, attach the same `artifactId/version` to each consumer, and write independent Interactive/Checker outbox intents. Playground creates no Checker records. Trial with no public cases follows the approved `NOT_EVALUATED` behavior.
6. Unique constraints/idempotency keys prevent duplicate children/tasks/outboxes. Dispatchers may deliver independently and retry. A stale attempt, closed gate or failed checksum creates no branch.

Artifact cannot be GC'd while a branch has a live reference/claim. Consumer completion/release is recorded durably; cleanup waits for all consumers and retention policy.

## 8. Capacity and cleanup

- Build Pool reserves CPU/RAM/PID/output/disk capacity atomically before launch; limits are distinct from Interactive and Checker pools.
- An attempt reservation remains occupied until its Runtime Settlement is `SETTLED`; worker loss, lease expiry, fence, retry budget exhaustion or scale-out does not free it.
- Build concurrency, limits, lease/visibility extension cadence, retry budgets and autoscaling thresholds are configurable/TBD pending benchmark. Avoid production numeric defaults in this design.
- Build sandbox/container cleanup, Artifact object GC and Parent/history retention are separate operations. Docker container IDs and attempt labels must be durable enough for host reconciliation.
- Scale-down drains Build jobs; do not terminate a worker with live attempts unless cancellation and settlement protocol covers them. No replacement execution may exceed reserved resource budget.

## 9. Handoff and acceptance criteria

Baseline target is Linux amd64, C++ GCC 14 and Python 3.12. Pin concrete image digests after checking the actual deployment architecture. Each Parent selects one target platform/toolchain profile; Build and Runtime must match ABI, executable format and runtime dependencies. Numeric timeout, retry budget, lease/visibility duration, autoscaling thresholds and retention remain configurable/TBD pending benchmark. Protobuf and gRPC authentication details belong to BE-1.3.4.

### Acceptance criteria for later implementation

- One successful C++ BuildAttempt produces one immutable executable version reused by Interactive and all CheckerTasks; Python uses one source Artifact; no per-testcase compile.
- Duplicate Build commands/events and Backend restart do not create duplicate attempts, artifacts, branch records or CheckerTasks.
- Stale generation, closed Parent gate, invalid manifest or checksum never dispatches a branch.
- Upload-success/event-loss is recovered from durable manifest/object without blind recompilation.
- Stop, worker loss and retry respect Runtime Settlement; unresolved attempt retains capacity and is not migrated/replaced.
- SQS ACK occurs only after the relevant durable claim/result decision; transient failures remain recoverable.
- Artifact is not deleted while referenced/claimed and is not treated as runtime cleanup evidence.
- No hidden testcase data is sent in Build messages or exposed by Build/Artifact protocol.

**Phê duyệt:** Người dùng phê duyệt BE-1.3.2 — APPROVED — DESIGN BASELINE. BE-1.3.3 chưa bắt đầu.

BE-1.3.3 (Interactive streaming), BE-1.3.4 (Backend–Go Worker runtime protocol), BE-1.3.5 (Checker scheduling/capacity), BE-1.3.6 (official score projection details) and BE-1.3.7 (Prisma/migration/rollout) are outside this document's implementation scope. This document defines Build/Artifact logical contract only; no code or migration is authorized here.
