BE-1.3.3 — Interactive WebSocket Contract
Trạng thái: APPROVED — DESIGN BASELINE. Bản thiết kế đã được người dùng phê duyệt, chưa triển khai.

Phạm vi: Frontend–Backend WebSocket cho PLAYGROUND, PROBLEM_TRIAL, PROBLEM_SUBMIT. Kế thừa [BE-1.2](./BE-1.2_EXECUTION_DOMAIN_DESIGN.md), [BE-1.3.1](./BE-1.3.1_STATE_MACHINE_DESIGN.md) và [BE-1.3.2](./BE-1.3.2_BUILD_ARTIFACT_PROTOCOL_DESIGN.md). Không thay đổi lifecycle, Build/Artifact hoặc scoring baseline.
1. Connection, REST và authorization
Hiện trạng khảo sát: Frontend polling REST qua useCodeExecution/`useSubmission`; Backend chưa có WebSocket, Interactive gRPC stream hay Redis replay buffer. Cookie judge_session (HttpOnly, SameSite=Lax, Path=/api) được kiểm tra cùng AuthSession, token version, expiry/revocation; Nginx /api/ cần cấu hình Upgrade khi triển khai.

Contract đích: same-origin wss://<host>/api/ws/executions (local HTTP dùng ws://), JSON v1, cookie authentication hiện có. Không truyền JWT qua URL/query/message. REST tạo Parent; WebSocket chỉ subscribe và điều khiển execution đã tồn tại.
REST route	Contract đích
POST /api/submissions/run	Playground; trả 202, executionId.
POST /api/submissions/run-problem	Trial; snapshot public testcase tại acceptance; trả 202, executionId.
POST /api/submissions	Submit; snapshot public+hidden; tạo Parent và Submission cùng transaction; trả 202, executionId, submissionId.
GET /api/executions?page&limit&type	History của owner, phân trang.
GET /api/executions/:executionId	Snapshot hiện tại, không phải transcript đầy đủ.
POST /api/executions/:executionId/stop	Fallback, cùng cancellation service và command identity với WS.


- REST create dùng Idempotency-Key scoped theo owner/request type; cùng key/payload trả cùng execution; khác payload trả 409 IDEMPOTENCY_CONFLICT. Không stdin trong create; adapter mới từ chối customInput khác rỗng bằng INPUT_MUST_BE_SENT_AFTER_SESSION_START. Legacy routes/aliases giữ tương thích theo BE-1.3.7; không âm thầm bỏ input của client cũ.
- Upgrade kiểm tra cookie/session và Origin allowlist chính xác; CORS middleware không thay thế Origin check. Từ chối thiếu Origin ở browser endpoint. TLS production; REST mutations có CSRF protection phù hợp. Kiểm tra ownership cho mọi subscribe/replay/command; Admin không mặc định đọc execution người khác.
- Recheck auth trước subscribe/mutation, định kỳ khi socket mở và tại JWT expiry; revoke/expiry được phát hiện thì đóng socket, ngừng delivery. Application heartbeat và timeout cấu hình; quota connection/subscription theo user. Một socket subscribe nhiều execution của owner; nhiều tab observer, chỉ một stdin controller/session (mục 5).
- Close codes: 4400 invalid protocol, 4401 auth invalid/expired, 4403 forbidden, 4408 heartbeat timeout, 4413 frame too large, 1013 overload/slow consumer. Parent terminal không tự đóng socket.
2. Execution và subscription flow
- Subscribe bằng executionId ngay khi Parent còn CREATED/BUILDING; sessionId có thể chưa tồn tại. Subscribe/resume/unsubscribe không tạo work, không tự gửi stdin, không đóng stdin hoặc dừng process.
- Sau Build thành công và Artifact READY, tạo required branches theo baseline. Interactive và Checker chạy độc lập; Checker có thể hoàn tất trước Interactive. Build fail trước dispatch: Interactive outcome NOT_STARTED, không có session/process giả.
- Backend–Interactive Worker dùng gRPC bidirectional stream; Frontend không kết nối Worker trực tiếp. WebSocket disconnect không ảnh hưởng process. Không migrate hoặc auto-rerun Interactive khi Worker mất.
```mermaid
sequenceDiagram
  participant F as Frontend
  participant B as Backend REST / WS
  participant P as PostgreSQL
  participant R as Redis replay
  participant W as Interactive Worker
  F->>B: POST Run / Trial / Submit (no stdin)
  B->>P: Parent + snapshot + outbox
  B-->>F: 202 executionId
  F->>B: WS upgrade + subscribe(executionId, cursor)
  B->>P: Authorize + durable snapshot
  B->>R: Replay / live handoff
  B-->>F: Subscription ACK + snapshot + ordered events
  Note over B,W: Build READY; dispatch Interactive independently of Checker
  W-->>B: Session started / stdout bytes via gRPC
  B->>R: Dedupe + append sequenced event
  B-->>F: Interactive output
  F->>B: stdin.write(commandId, exact bytes)
  B->>P: Admit command under Parent gate / controller fence
  B-->>F: stdin.received
  B->>W: Ordered stdin command
  W-->>B: Write disposition
  B-->>F: stdin.written / partial / unknown
  Note over F,W: WS reconnect never resends stdin or starts process
```
3. Message contract (v1)
UTF-8 JSON text frames, schema/size validated. Client request có v, type, requestId; execution scope có executionId; stdin scope có thêm sessionId. Mutations dùng stable commandId. Server có hai nhóm: (A) connection/subscription/command ACK/error không thuộc execution sequence, (B) sequenced execution events có eventId, executionId, streamEpoch, sequence, occurredAt (observability, không phân định race), sessionId nếu applicable. ACK có requestId/`commandId` tương ứng; ACK bất đồng bộ có thể đến sau request gốc. Unknown required version/type bị từ chối; chỉ bỏ qua event được protocol đánh dấu optional.
{"v":1,"type":"execution.subscribe","requestId":"r1","executionId":"e1","payload":{"streamEpoch":null,"afterSequence":"0"}}
{"v":1,"type":"interactive.output","eventId":"ev1","executionId":"e1","sessionId":"s1","streamEpoch":"epoch-uuid","sequence":"104","occurredAt":"2026-12-09T07:00:00Z","payload":{"channel":"stdout","dataBase64":"SGVsbG8K","byteLength":6}}
Client → Backend
Type	Payload/guard	Response
connection.heartbeat	nonce	connection.heartbeat_ack
execution.subscribe	executionId, optional sessionId, cursor (streamEpoch, afterSequence)	execution.subscription_ack + snapshot/replay/live
execution.resume	Cùng scope, last contiguous cursor, optional pendingCommandIds	Như subscribe + command statuses; không retransmit
execution.unsubscribe	executionId	execution.unsubscribe_ack
stdin.control.claim	sessionId, commandId, controllerId	stdin.control_ack hoặc INPUT_CONTROL_HELD
stdin.control.renew / stdin.control.release	Current controlLeaseId, controlGeneration, controllerId, commandId	stdin.control_ack hoặc STALE_CONTROL
stdin.write	Current control credentials, commandId, data (exact UTF-8 text)	stdin.received, sau đó stdin.written hoặc stdin.command_status
stdin.eof	Current control credentials, commandId	stdin.received, sau đó stdin.eof_ack hoặc stdin.command_status
execution.stop	executionId, commandId	execution.stop_ack sau durable cancellation decision


Backend → Frontend
Type	Nhóm	Payload/semantics
connection.ready, connection.heartbeat_ack	A	Connection ID, version, heartbeat interval/nonce.
execution.subscription_ack	A	Subscription ID, current epoch, earliest sequence, high-watermark, session ID nếu có, control role.
execution.unsubscribe_ack	A	Subscription đã được gỡ.
execution.snapshot	A	Durable Parent/Build/Interactive/Checker/settlement, committed result, state revisions và replay boundary; không hứa transcript đầy đủ.
execution.replay_gap	A	Old/requested cursor, current epoch, earliest retained sequence và reset boundary; transcript incomplete.
stdin.control_ack	A	Role, lease ID/generation/expiry khi có quyền; không lộ credential của controller khác.
stdin.received, stdin.written, stdin.eof_ack, stdin.command_status	A	Command ID, input sequence nếu admitted, delivery state, written byte count nếu biết, safe code.
execution.stop_ack	A	Cancellation disposition/cause, current Parent status/revision; không phải settlement proof.
protocol.error, execution.error	A	Stable code, safe message, request/command ID nếu applicable.
parent.state, build.state, build.diagnostics	B	Lifecycle/revision; bounded safe diagnostics.
interactive.session.started, interactive.session.state	B	Session ID, lifecycle/revision và safe metrics.
interactive.output	B	`channel=stdout
interactive.stdin_wait	B	Optional best-effort observation; không phải lifecycle hoặc điều kiện gửi stdin.
interactive.session.finished	B	Terminal status/revision, termination reason, exit code, safe technical error/metrics.
checker.progress, checker.result	B	Coarse aggregate progress, committed verdict/status; không có per-hidden-task details.
runtime.settlement	B	Current settlement/revision; có thể đến sau Parent terminal.


Lifecycle enums theo BE-1.3.1; WAITING_FOR_INPUT không phải state. State-bearing messages mang durable monotonic revision theo entity/axis (hoặc equivalent common revision) để replay cũ không ghi đè snapshot/state mới. ACK/error không tăng replay sequence và không được dùng để nhảy cursor.
4. Stdin semantics, ACK và recovery
- Chỉ nhận write/EOF khi session RUNNING, Parent gate còn mở, control lease hợp lệ và stdin chưa đóng. Không buffer input trước RUNNING. data giữ nguyên UTF-8, whitespace, newline và multiline; UI Enter gửi newline tường minh. Public testcase chỉ điền editor; phải có hành động Send/Enter mới gửi. Checker dùng snapshot riêng.
- Giới hạn frame/input bytes, tổng input bytes, command count/rate và queued bytes. Không ghi input transcript vào PostgreSQL mặc định. Backend giữ metadata command ledger có giới hạn (ID, digest, input sequence, controller generation, disposition/byte count; không payload) trong durable session state, Redis chỉ cache/queue. Admission transaction serialize với Parent gate, controller fence và stdin sequence; enqueue/forward chỉ sau commit. Không dùng hai thao tác PG/Redis độc lập để giả định atomic admission. Payload được giữ bounded trong memory/queue để forward; mất payload không tự khôi phục hoặc gửi lại.
- Dedupe write/EOF theo (sessionId, commandId) và digest gồm type/payload; Stop theo (executionId, commandId) dùng chung REST/WS. Control mutations có namespace/dedupe riêng. Cùng ID/digest trả disposition cũ, khác digest trả COMMAND_ID_CONFLICT. Auth/ownership luôn được kiểm tra kể cả duplicate. Không reuse ID đã nhận; giữ dedupe metadata suốt thời gian process có thể nhận lệnh, sau đó retention hữu hạn.
- Backend cấp input sequence tăng dần theo session, không reset khi đổi tab. Chỉ một writer logic tới Worker, gửi FIFO, không cho command sau vượt command trước chưa có disposition an toàn. Worker dedupe ID/sequence trong suốt đời process; ghi pipe có xử lý short write, không interleave giữa commands. Worker ACK phân biệt nhận command với ghi bytes thực tế.
Delivery state	Ý nghĩa
RECEIVED	Admission đã commit; chưa đảm bảo bytes được ghi.
WRITTEN	Toàn bộ bytes đã ghi vào stdin pipe; không chứng minh chương trình đã đọc.
PARTIALLY_WRITTEN	Biết chính xác chỉ một phần bytes được ghi; trả written byte count.
REJECTED	Xác nhận không ghi bytes (hoặc EOF chưa thực hiện).
DELIVERY_UNKNOWN	Không thể xác định kết quả ghi/đóng pipe an toàn; không giả định zero bytes.


- stdin.received trả sau durable admission; stdin.written chỉ khi WRITTEN; partial/rejected/unknown trả stdin.command_status. EOF có command ID/sequence riêng, serialize sau các write đã admitted; stdin.eof_ack xác nhận pipe đã đóng (không có byte payload). EOF admission đóng quyền nhận write mới; EOF lặp lại không đóng lần nữa. Process có thể tiếp tục sau EOF.
- Backend restart/Redis loss/gRPC reconnect: freeze stdin admission nếu chưa biết ledger/ordering; đối chiếu pending IDs, sequence watermark, EOF/control state với đúng Worker/attempt. Không tự động replay command payload, kể cả RECEIVED chưa rõ kết quả. Khi an toàn, đóng disposition còn thiếu, đồng bộ watermark và mở input mới; nếu chưa chứng minh không còn command cũ in-flight thì tiếp tục khóa input. UI hiển thị unknown/partial; user không bị dẫn tới việc resend mù quáng. Worker mất ledger khi process còn sống: không mở stdin cho đến khi xác minh được; xử lý interruption nếu không thể phục hồi. Không tạo process thay thế.
- Stop đóng admission ngay. Command admitted trước Stop có thể đã ghi; chặn forward work chưa gửi khi biết gate đóng, Worker đóng input/cancel khi nhận fence. Late ACK chỉ cập nhật delivery evidence, không mở lại work. Không hứa rollback bytes đã ghi.
5. Multi-tab stdin control
- Một controller/session, nhiều observer. Controller identity gắn với tab đã authenticate; lease gắn (sessionId, controllerId, controlLeaseId, controlGeneration, expiresAt). Lease ID không phải quyền thay thế authentication. Subscriber có thể chủ động claim; không tự takeover lease đang hiệu lực. Claim/renew/release được dedupe; renewal không đổi generation.
- Claim khi chưa có controller hoặc lease đã release/expire; cấp generation mới tăng đơn điệu, persist cùng session control metadata. Reconnect có thể renew lease còn hợp lệ với cùng identity sau auth; không tự cấp lại quyền nếu lease đã chuyển. Server time quyết định expiry; CAS/transaction phân định claim/renew/admission.
- Admission kiểm tra lease/generation/current session/Parent gate trong cùng atomic boundary. Generation mới chặn command chưa admitted từ tab cũ; các command đã admitted vẫn giữ FIFO/disposition, không reset sequence hay tự replay. Observer không write/EOF nhưng mọi owner tab được Stop.
6. Output streaming, sequence và replay
- Worker stream raw stdout/stderr bytes ngay khi nhận, không chờ newline; Python chạy unbuffered theo runtime profile, C++ phụ thuộc flush/buffering của chương trình. Không hứa truyền byte chưa flush. Base64 bảo toàn byte/whitespace/split UTF-8; Frontend decode incremental riêng từng channel. Ordering là thứ tự Backend tiếp nhận hợp lệ, không khẳng định total order của source writes ở hai OS pipes.
- Worker event identity/sequence theo attempt để dedupe và nhận biết upstream gap; Backend serialize accepted events theo execution. sequence là decimal-string tăng liên tục trong một streamEpoch; Redis Stream ID là storage cursor nội bộ, không phải public sequence. Append + event dedupe + cấp sequence là atomic; nhiều Backend instance dùng cùng sequencer/epoch guard. Durable business state/event intents commit trước publish; không ghi mỗi output chunk vào PostgreSQL.
- Redis Streams giữ bounded replay; epoch ID duy nhất, được quản lý/fence bằng durable metadata. Buffer recreation, Redis rollback/loss hoặc không chứng minh continuity: rotate epoch, fence publisher cũ, báo execution.replay_gap. Không reuse cursor trong cùng epoch sau reset; không so sequence giữa epochs. Nếu upstream output mất, phát gap rõ ràng (với boundary mới nếu continuity không thể giữ), không giả transcript đầy đủ. Chỉ dữ liệu còn retained mới replay được. TTL/retention/count/bytes và event dedupe horizon cấu hình; trim không tạo silent holes cho client.
- Handoff subscribe/resume: authorize, attach live listener, lấy current epoch/high-watermark H và earliest retained, lấy durable snapshot với revision. Replay (cursor,H], buffer events >H, rồi flush ordered/dedupe; nếu epoch đổi, buffer overflow hoặc thiếu event thì restart handoff/gap. Snapshot có thể bao gồm state commit chưa publish; Frontend apply state theo revision, không overwrite bằng replay cũ, vẫn render output theo cursor. Snapshot/ACK không tự advance cursor.
- Cursor dùng (streamEpoch,lastContiguousSequence). Ignore duplicate trong cùng epoch; khi thấy gap, request resume từ last contiguous. Nếu cursor hết retention/epoch sai, gửi gap + snapshot + reset boundary (earliest retained minus one, hoặc H nếu không có replay), client xác nhận transcript incomplete, reset incremental decoder, replay retained suffix nếu có. Initial subscribe cũng báo thiếu prefix nếu không còn full history. Không dựng lại output từ PG snapshot.
- Backend restart/WS reconnect giữ cùng execution/session; replay events, không tạo process/auto-inject stdin. Nếu Redis unavailable, chỉ bounded buffering; không gửi unsequenced execution events. Khi không thể phục hồi continuity thì explicit gap + snapshot, không block Worker vô hạn. BE-1.3.4 chốt upstream ACK/replay/bounded buffer và final-output barrier: accepted output cuối phải precede session.finished hoặc có explicit output-loss indication; không phát thêm business output sau terminal fence.
- Giới hạn combined output bytes, chunk size, event rate và queue bytes. Vượt runtime output limit: terminate Interactive theo OUTPUT_LIMIT_EXCEEDED, Checker độc lập. Slow subscriber không dừng process. A-group ACK/control ưu tiên trước B-group, nhưng B-group luôn FIFO theo sequence; không compact/drop/reorder sequenced events âm thầm. Frame/queue bounded; nếu subscriber không theo kịp, đóng connection 1013 để resume. Không hứa preempt frame đang gửi; cancellation service độc lập socket/output queue.
7. Stop, races và settlement
Stop là Parent-scoped cancellation, cùng REST/WS idempotent transaction. ACK chỉ xác nhận durable disposition, không phải process termination/cleanup proof.
Race	Required behavior
Stop trước dispatch/launch	Đóng Parent gate, chặn claims/launch mới, cancel/reconcile work đã claim. Không tạo Session/process mới.
Stop trong STARTING/RUNNING	Đóng stdin gate; cancel Interactive và Checker còn work. STOPPING và settlement tách biệt.
Stop trong FINALIZING	Serialize với Parent terminalization; giữ outcome đã commit. Terminal thắng thì trả snapshot, không mutate.
Stop vs stdin/EOF	Gate thắng thì reject chưa admitted; admission thắng thì có thể đã ghi. Late ACK không mở lại work.
Stop vs SessionFinished	First valid commit thắng; terminal outcome bất biến.
Stop vs Checker final commit	Bảo toàn Checker verdict đã commit; nếu Stop thắng, giữ task results, không partial official score.
Duplicate Stop/deadline	Giữ cancellation cause đầu tiên, không tạo logical cancellation trùng.
Worker loss / late event	Không migrate/rerun Interactive. Late business event audit-only nếu fenced/terminal; settlement evidence vẫn được reconcile.
Checker hoàn tất trước Interactive	Persist/notify aggregate ngay; không dừng Interactive hoặc chờ Parent.


CANCELLED/EXPIRED của Parent yêu cầu SETTLED theo baseline; INTERRUPTED có thể UNRESOLVED. WebSocket hiển thị từng trục, không suy diễn Parent COMPLETED thành AC.
8. Frontend integration và security
- Playground/Trial/Submit dùng chung contract: REST create → subscribe → Build/session status → Interactive Terminal. Input editor luôn có thể dùng khi session RUNNING và controller hợp lệ, không phụ thuộc stdin_wait; public suggestion chỉ là dữ liệu người dùng chủ động gửi. UI tách Build diagnostics, stdout/stderr, Checker result, Parent state, reconnect/gap, command dispositions và settlement.
- Chỉ safe aggregate Checker progress/result; không hidden testcase ID/input/expected/actual output/diagnostics, không Checker stdout vào Terminal. Không gửi internal token, S3 key, Worker address hoặc credentials ra browser. Diagnostics/error bounded và sanitized. Render output dạng text; không thực thi HTML/ANSI control sequence; safe SGR allowlist chỉ khi được thiết kế sau.
- Auth, Origin, ownership, frame/command limits, per-user quotas, bounded queue/ledger/retention áp dụng cho replay và live. Không để browser chậm hoặc output flood khóa cancellation/control plane. Numeric limits và heartbeat/lease/retention durations configurable, benchmark trước production.
9. Acceptance criteria và handoff
- Subscribe khi BUILDING; Build fail không tạo session giả; REST retries không tạo Parent trùng.
- Print/flush 1–10 hiển thị từng chunk; whitespace và split UTF-8 giữ nguyên; không đợi Checker/Parent.
- Nhiều write FIFO, multiline, explicit newline/EOF; public input 21 chỉ gửi khi user yêu cầu. Duplicate command không ghi lần hai; partial/unknown không auto-resend.
- Đổi controller, renew/expire, reconnect và old generation race không cấp hai quyền stdin; observer vẫn Stop được.
- Replay/live race, Redis trim/loss/rollback, backend restart và upstream gap: đúng epoch/cursor, không duplicate hoặc regress state, gap rõ ràng; không tạo process mới.
- Stop vs input/result/finalization, duplicate Stop và late events tuân thủ BE-1.3.1; Checker committed verdict được giữ, settlement riêng.
- Output flood/slow browser bounded; ACK không phá execution ordering; hidden data không đến Frontend; Worker loss không migrate.
Handoff: BE-1.3.4 đặc tả protobuf/gRPC bidi, Worker identity/auth, routing multi-backend, claim/lease/source retrieval (BE-1.3.2), command reconciliation/dedupe, output ACK/replay/final barrier, cancellation fencing và runtime evidence. BE-1.3.5 chốt Checker progress/capacity; BE-1.3.6 verdict/projection; BE-1.3.7 persistence schema/legacy rollout. Không mở lại policy baseline nếu không có mâu thuẫn cụ thể. Chưa triển khai code/schema/migration.

Approval: Người dùng đã phê duyệt BE-1.3.3 làm APPROVED — DESIGN BASELINE. Chưa triển khai code.
