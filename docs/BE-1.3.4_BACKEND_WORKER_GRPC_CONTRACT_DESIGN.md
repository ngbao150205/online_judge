BE-1.3.4 — Backend–Go Worker gRPC Contract
Trạng thái: APPROVED — DESIGN BASELINE. Được người dùng phê duyệt; chưa triển khai.

Phạm vi: Worker identity, routing, Build RPC, Interactive runtime/I/O và recovery. Kế thừa [BE-1.2](./BE-1.2_EXECUTION_DOMAIN_DESIGN.md), [BE-1.3.1](./BE-1.3.1_STATE_MACHINE_DESIGN.md), [BE-1.3.2](./BE-1.3.2_BUILD_ARTIFACT_PROTOCOL_DESIGN.md), [BE-1.3.3](./BE-1.3.3_INTERACTIVE_WEBSOCKET_CONTRACT_DESIGN.md). Checker scheduling thuộc BE-1.3.5.
1. Kiến trúc và trust boundary
Hiện trạng theo khảo sát repository: Go coordinator poll SQS tuần tự, compile theo job, stdin một lần, gom output cuối process; heartbeat qua SQS/Redis. Backend Express chưa có gRPC server/connection directory; Docker executor chưa có session supervisor hoặc persistent I/O. Đây là thiết kế đích, không phải chức năng đã triển khai.
- Worker chủ động kết nối private Backend qua mTLS. Một Worker thuộc đúng pool provisioned BUILD, INTERACTIVE hoặc CHECKER. Control bidi stream dùng connection HTTP/2 riêng với Runtime bidi stream; Runtime chỉ cần cho Interactive. Control mang registration, heartbeat, start/cancel, lifecycle, reconciliation; Runtime multiplex stdin/output theo session. Build tiếp tục Standard SQS Command/Event; gRPC unary claim/renew/source retrieval theo BE-1.3.2. Checker RPC bổ sung ở BE-1.3.5.
- Một Interactive Worker quản lý nhiều session, mỗi session có sandbox/process riêng, resource reservation và bounded FIFO writer/output readers. Không compile lại: download Artifact READY, verify size/SHA-256, platform/image/ABI; dùng executable C++ hoặc Python source. TTY tắt, stdin pipe mở tới EOF/exit/Stop; Python unbuffered, C++ phụ thuộc application flush.
- Trusted session supervisor chạy ngoài sandbox của code người dùng (host-side service/process độc lập với Go Worker coordinator). Supervisor giữ runtime identity, I/O handles, command ledger, output spool và watchdog; code người dùng không được truy cập supervisor socket, spool, journal, Docker socket, AWS/gRPC credentials hoặc host filesystem. Supervisor IPC chỉ dành cho Worker đã xác thực cục bộ. Runtime adapter phải chứng minh giữ được pipes và containment qua coordinator restart; không giả định docker exec hiện tại tự reattach được. Không tăng quyền sandbox để thực hiện điều này.
- WS/gRPC disconnect không tự dừng process. Go coordinator restart có thể reattach đúng supervisor/runtime còn sống. Supervisor/host mất hoặc journal/pipe identity không thể xác minh: freeze input, reconcile, interrupt/cancel theo policy; không reconstruct pipe, migrate hay rerun Interactive. Watchdog và sandbox limits vẫn hoạt động khi Backend/coordinator mất kết nối.
2. Identity, routing và authorization
- Certificate SAN map tới provisioned workerId/pool; kiểm tra capability, version và identity ở mọi stream/unary RPC. workerId ổn định trong phạm vi host identity, không tái cấp cho host khác để nhận runtime cũ; bootId mới mỗi coordinator boot. Control Register cấp connectionEpoch monotonic và backendInstanceId qua PostgreSQL CAS; owner lease và directory bền vững. Runtime mở sau RegisterAck, tới đúng owner/epoch. TLS endpoint được xác minh; không gửi credential xuống FE.
- API/WS replica tra directory và route qua internal mTLS relay; chỉ current owner ghi stream. Relay ACK chỉ xác nhận routing disposition, không phải worker delivery hoặc process start. Stale owner/epoch bị từ chối ở Backend và supervisor; epoch mới fence local command lane trước khi mở nhận lệnh. Không dùng heartbeat timestamp làm business ordering.
- Reconnect: register, freeze mutations, inventory toàn bộ active/unsettled runtimes + tombstones/ledgers, đối chiếu durable attempt/gate/lease, output cursor và pending command IDs; xử lý cancel trước khi enable input/start. RuntimeReady không tự cho phép launch. Owner failover không chuyển runtime host. Old connection mất không chứng minh runtime chết.
- Heartbeat/capacity chỉ là observation; DB reservation là authority. Kiểm tra capability/slot/resource tại Backend lẫn Worker; không overcommit vì heartbeat/lease expiry. Drain ngừng nhận work mới, tiếp tục work hiện tại hoặc cancel/reconcile theo policy; không giải phóng reservation khi chưa SETTLED.
- Identity domains độc lập: connection (workerId,bootId,connectionEpoch,backendInstanceId) để authorize transport; attempt (executionId,attemptId,fencingGeneration) để authorize work; sessionId/inputSequence/outputEpoch để order I/O. Reconnect không reset attempt hoặc input/output identity. Historical evidence được gửi lại qua current authenticated connection hoặc trusted Reconciler, không cho stale connection mutate business state.
3. Protobuf contract v1
Khối dưới là schema thiết kế thống nhất, chưa đưa vào source. Dùng proto3; validate presence/UUID/digest/limits/enum UNSPECIFIED theo message type. Frame đầu Control/Runtime là Register/Open, không mang session scope giả. Build/Checker không cần mở Runtime. Minor version thương lượng khi register; không tái sử dụng field tags; unknown required capability phải reject. All sizes bounded; timestamps chỉ telemetry/deadline, không phân định race.
syntax = "proto3";
package judge.worker.v1;

service WorkerGateway {
  rpc Control(stream WorkerControlFrame) returns (stream BackendControlFrame);
  rpc Runtime(stream WorkerRuntimeFrame) returns (stream BackendRuntimeFrame);
  rpc ClaimBuildAttempt(BuildClaimRequest) returns (ClaimResponse);
  rpc RenewBuildLease(RenewLeaseRequest) returns (LeaseResponse);
  rpc FetchBuildInput(BuildInputRequest) returns (BuildInputResponse);
  rpc ClaimInteractiveSession(InteractiveClaimRequest) returns (ClaimResponse);
  rpc RenewInteractiveLease(RenewLeaseRequest) returns (LeaseResponse);
}
service BackendWorkerRelay {
  rpc RouteCommand(RouteCommandRequest) returns (RouteCommandResponse);
}
enum WorkerPool { POOL_UNSPECIFIED = 0; BUILD = 1; INTERACTIVE = 2; CHECKER = 3; }
enum ClaimDisposition { CLAIM_UNSPECIFIED = 0; CLAIMED = 1; ALREADY_CLAIMED = 2; STALE = 3; GATE_CLOSED = 4; NO_CAPACITY = 5; CONFLICT = 6; }
enum SessionState { SESSION_UNSPECIFIED = 0; SESSION_PENDING = 1; SESSION_QUEUED = 2; SESSION_STARTING = 3; SESSION_RUNNING = 4; SESSION_STOPPING = 5; SESSION_COMPLETED = 6; SESSION_FAILED = 7; SESSION_EXPIRED = 8; SESSION_CANCELLED = 9; SESSION_INTERRUPTED = 10; }
enum TerminationReason { TERM_UNSPECIFIED = 0; NORMAL_EXIT = 1; RUNTIME_ERROR = 2; TIMEOUT = 3; MEMORY_LIMIT_EXCEEDED = 4; OUTPUT_LIMIT_EXCEEDED = 5; USER_CANCELLED = 6; PARENT_DEADLINE = 7; WORKER_LOST = 8; SYSTEM_FAILURE = 9; }
enum StdinDisposition { STDIN_UNSPECIFIED = 0; RECEIVED = 1; WRITTEN = 2; PARTIALLY_WRITTEN = 3; REJECTED = 4; DELIVERY_UNKNOWN = 5; }
enum OutputChannel { OUTPUT_UNSPECIFIED = 0; STDOUT = 1; STDERR = 2; }
enum Settlement { SETTLEMENT_UNSPECIFIED = 0; PENDING = 1; UNRESOLVED = 2; SETTLED = 3; }
message Connection { string worker_id = 1; string boot_id = 2; uint64 connection_epoch = 3; string backend_instance_id = 4; }
message AttemptRef { string execution_id = 1; string attempt_id = 2; uint64 fencing_generation = 3; string session_id = 4; string build_job_id = 5; }
message CapacityReport { uint32 max_slots = 1; uint32 active_slots = 2; uint32 reserved_slots = 3; uint32 available_slots = 4; uint64 cpu_available_millis = 5; uint64 memory_available_bytes = 6; uint64 disk_available_bytes = 7; uint64 spool_available_bytes = 8; bool draining = 9; }
message RegisterWorker { WorkerPool pool = 1; uint32 min_minor = 2; uint32 max_minor = 3; repeated string capability_profiles = 4; string platform = 5; repeated string image_digests = 6; CapacityReport capacity = 7; }
message RegisterAck { Connection connection = 1; string runtime_endpoint = 2; uint32 negotiated_minor = 3; uint32 heartbeat_interval_seconds = 4; uint32 max_frame_bytes = 5; }
message WorkerHeartbeat { uint64 heartbeat_sequence = 1; CapacityReport capacity = 2; }
message RuntimeStreamOpen { uint32 negotiated_minor = 1; }
message RuntimeStreamReady { bool reconciliation_required = 1; }
message WorkerEventAck { string event_id = 1; string disposition = 2; }
message ArtifactRef { string artifact_id = 1; string artifact_version = 2; string object_key = 3; bytes sha256 = 4; uint64 size_bytes = 5; string platform_profile = 6; string image_digest = 7; }
message ResourceLimits { uint64 wall_time_limit_ms = 1; uint64 cpu_time_limit_ms = 2; uint64 memory_limit_bytes = 3; uint64 max_output_bytes = 4; uint64 hard_deadline_unix_ms = 5; uint32 pid_limit = 6; uint64 disk_limit_bytes = 7; uint64 max_input_bytes = 8; uint32 max_input_commands = 9; }
message StartInteractiveSession { AttemptRef attempt = 1; uint64 parent_cancel_generation = 2; string start_command_id = 3; ArtifactRef artifact = 4; string language = 5; ResourceLimits limits = 6; }
message SessionAccepted { AttemptRef attempt = 1; string start_command_id = 2; ClaimDisposition disposition = 3; string runtime_identity = 4; }
message SessionStarted { AttemptRef attempt = 1; string start_command_id = 2; string runtime_identity = 3; }
message CancelAttempt { AttemptRef attempt = 1; uint64 parent_cancel_generation = 2; string cancellation_id = 3; TerminationReason reason = 4; }
message CancellationAck { AttemptRef attempt = 1; string cancellation_id = 2; string disposition = 3; }
message SessionFinished { AttemptRef attempt = 1; SessionState state = 2; TerminationReason reason = 3; oneof exit { int32 exit_code = 4; } string technical_error_code = 5; uint64 wall_time_ms = 6; uint64 cpu_time_ms = 7; uint64 memory_peak_bytes = 8; string output_epoch = 9; uint64 final_output_sequence = 10; bool final_sequence_known = 11; }
message RuntimeEvidence { AttemptRef attempt = 1; string runtime_identity = 2; bool fencing_verified = 3; bool process_termination_verified = 4; bool container_cleanup_verified = 5; bool attempt_resources_released = 6; Settlement reported_settlement = 7; string evidence_code = 8; string observed_at = 9; string evidence_id = 10; }
message StdinWrite { uint64 input_sequence = 1; uint64 control_generation = 2; uint64 parent_cancel_generation = 3; bytes data = 4; bytes payload_digest = 5; }
message StdinEOF { uint64 input_sequence = 1; uint64 control_generation = 2; uint64 parent_cancel_generation = 3; bytes payload_digest = 4; }
message StdinAcknowledgement { string command_id = 1; uint64 input_sequence = 2; StdinDisposition disposition = 3; uint64 written_bytes = 4; bool written_bytes_known = 5; bool eof_closed = 6; string safe_error_code = 7; bytes payload_digest = 8; }
message OutputChunk { OutputChannel channel = 1; bytes data = 2; }
message OutputGap { uint64 first_missing_sequence = 1; uint64 last_missing_sequence = 2; bool end_known = 3; string reason = 4; }
message SessionOutputBarrier { uint64 final_output_sequence = 1; }
message OutputAck { string output_epoch = 1; uint64 resolved_through_sequence = 2; string replay_stream_epoch = 3; }
message ResumeOutput { string output_epoch = 1; uint64 replay_after_sequence = 2; string replay_stream_epoch = 3; }
message ReconcileSession { AttemptRef attempt = 1; string reconcile_id = 2; uint64 parent_cancel_generation = 3; repeated string pending_command_ids = 4; uint64 admitted_input_sequence = 5; }
message SessionReconcileReport { AttemptRef attempt = 1; string reconcile_id = 2; SessionState observed_state = 3; string runtime_identity = 4; string output_epoch = 5; uint64 earliest_output_sequence = 6; uint64 latest_output_sequence = 7; uint64 resolved_input_sequence = 8; bool stdin_eof = 9; repeated StdinAcknowledgement command_statuses = 10; bool input_ledger_complete = 11; bool output_spool_complete = 12; bool old_writer_fenced = 13; }
message InventoryComplete { string inventory_id = 1; }
message ResumeSession { AttemptRef attempt = 1; string reconcile_id = 2; uint64 parent_cancel_generation = 3; uint64 resolved_input_sequence = 4; bool enable_input = 5; }
message SkipUnforwardedInput { uint64 input_sequence = 1; string original_command_id = 2; bytes payload_digest = 3; }
message DrainWorker { string drain_id = 1; uint64 deadline_unix_ms = 2; }
message WorkerDrained { string drain_id = 1; uint32 unsettled_attempts = 2; }
message WorkerControlFrame { uint32 protocol_major = 1; Connection connection = 2; string event_id = 3;
  oneof body { RegisterWorker register = 10; WorkerHeartbeat heartbeat = 11; SessionAccepted session_accepted = 12; SessionStarted session_started = 13; SessionFinished session_finished = 14; RuntimeEvidence runtime_evidence = 15; SessionReconcileReport reconcile = 16; InventoryComplete inventory_complete = 17; WorkerDrained drained = 18; CancellationAck cancel_ack = 19; }
}
message BackendControlFrame { uint32 protocol_major = 1; Connection connection = 2; string command_id = 3;
  oneof body { RegisterAck registered = 10; StartInteractiveSession start_session = 11; CancelAttempt cancel_attempt = 12; ReconcileSession reconcile = 13; WorkerEventAck event_ack = 14; DrainWorker drain = 15; ResumeSession resume_session = 16; }
}
message WorkerRuntimeFrame { uint32 protocol_major = 1; Connection connection = 2; AttemptRef attempt = 3; string event_id = 4; string output_epoch = 5; uint64 output_sequence = 6;
  oneof body { RuntimeStreamOpen open = 10; StdinAcknowledgement stdin_ack = 11; OutputChunk output = 12; OutputGap gap = 13; SessionOutputBarrier barrier = 14; }
}
message BackendRuntimeFrame { uint32 protocol_major = 1; Connection connection = 2; AttemptRef attempt = 3; string command_id = 4;
  oneof body { RuntimeStreamReady ready = 10; StdinWrite stdin_write = 11; StdinEOF stdin_eof = 12; OutputAck output_ack = 13; ResumeOutput resume_output = 14; SkipUnforwardedInput skip_input = 15; }
}
message BuildClaimRequest { Connection connection = 1; AttemptRef attempt = 2; string request_id = 3; string idempotency_key = 4; string target_profile = 5; }
message InteractiveClaimRequest { Connection connection = 1; AttemptRef attempt = 2; string request_id = 3; string idempotency_key = 4; string start_command_id = 5; uint64 parent_cancel_generation = 6; }
message ClaimResponse { ClaimDisposition disposition = 1; string lease_id = 2; string lease_token = 3; string runtime_identity = 4; uint64 lease_until_unix_ms = 5; uint64 fencing_generation = 6; string safe_error_code = 7; }
message RenewLeaseRequest { Connection connection = 1; AttemptRef attempt = 2; string request_id = 3; string lease_id = 4; string lease_token = 5; uint64 renewal_sequence = 6; }
message LeaseResponse { ClaimDisposition disposition = 1; uint64 lease_until_unix_ms = 2; uint64 fencing_generation = 3; }
message BuildInputRequest { Connection connection = 1; AttemptRef attempt = 2; string request_id = 3; string lease_id = 4; string lease_token = 5; string source_ref = 6; }
message BuildInputResponse { bytes source = 1; bytes expected_sha256 = 2; string language = 3; string immutable_config_json = 4; }
message RouteCommandRequest { string request_id = 1; oneof frame { BackendControlFrame control = 2; BackendRuntimeFrame runtime = 3; } }
message RouteCommandResponse { string disposition = 1; string safe_error_code = 2; }
Semantic guards
- AttemptRef: Build dùng build_job_id, không session_id; Interactive dùng session_id, không build_job_id. Connection bắt buộc cho RPC và frame sau registration; initial Register epoch/owner chưa được cấp. Lifecycle events/evidence và command IDs ổn định qua reconnect/boot; ACK lifecycle theo event ID sau durable inbox/state/outbox commit (không dùng cumulative sequence chung qua boot). Supervisor/trusted runtime journal lưu terminal outcome/evidence đến durable ACK hoặc recovery closure; heartbeat không cần durable ACK. Build outcome/evidence chính thức theo SQS contract, Control cancellation ACK không thay Build Event.
- Register inventory có thể chunk bằng report giới hạn frame; InventoryComplete chỉ đóng inventory đã xác minh đủ phạm vi, không suy diễn absence thành termination. Reconcile reports gồm command dispositions requested và watermarks; thiếu report/ledger không bật input. ResumeSession chỉ re-enable same runtime sau reconciliation, không launch. Runtime frames open/ready connection-level; output sequence chỉ áp dụng output/gap/barrier, không áp dụng stdin ACK.
- RPC deadline bounded; auth/invalid schema dùng gRPC status, business disposition có code rõ. Idempotency scoped theo authenticated identity/attempt/operation, cùng key khác payload conflict. ALREADY_CLAIMED chỉ trả grant cho same authorized claimant (reattach được xác minh), không cấp quyền launch lại cho claimant khác. Renewal monotonic, no resurrection sau fence/expiry nếu chưa reconcile; claim token secret không log.
4. Dispatch, claim, lease và cancellation
```mermaid
sequenceDiagram
  participant B as Backend owner
  participant P as PostgreSQL
  participant W as Go Worker
  participant S as Trusted supervisor
  W->>B: Control Register (mTLS)
  B->>P: CAS owner / connection epoch
  B-->>W: RegisterAck
  W->>B: Runtime Open + inventory/reconcile
  B-->>W: Ready / resume allowed sessions
  B->>W: Start intent
  W->>B: Claim attempt
  B->>P: Gate + generation + capacity + durable lease
  B-->>W: Claim grant / fixed runtime identity
  W->>S: Verify grant, start once or inspect existing
  S-->>W: Started / journal
  W-->>B: SessionStarted
  B->>W: stdin commands on Runtime
  W-->>B: stdout/stderr chunks on Runtime
  B->>W: CancelAttempt on Control
  W->>S: Fence input, terminate runtime
  W-->>B: Outcome + output barrier + evidence
```
- Start intent durable/outbox và assignment theo owner; verify Parent gate, current generation, immutable Artifact READY, capability và quota tại claim. Reserve capacity một lần; fixed runtime identity theo attempt/generation. Claim chưa phải process started. Supervisor serialize launch/cancel với local fence, kiểm tra grant/lease/deadline còn hiệu lực ngay trước launch, reject stale epoch và duplicate launch; giữ durable local launch marker/tombstone. Không relaunch khi không chứng minh được runtime chưa từng launch. SessionAccepted xác nhận claim, SessionStarted xác nhận process thực sự start.
- Build: SQS command → authenticated ClaimBuildAttempt → FetchBuildInput immutable source/config, verify digest → build → upload immutable payload + manifest-last → SQS Build Event. Delete command sau durable claim; visibility renewal chỉ trước delete. RenewBuildLease và RenewInteractiveLease kiểm tra same claimant/generation/gate; lease expiry kích hoạt reconcile, không phải termination. Build cancel dùng CancelAttempt trên Control với build attempt scope; durable cancellation intent/reissue và local watchdog cover mất connection. Build failure/READY/retry/GC giữ BE-1.3.2, kể cả retention SQS hữu hạn.
- Stop/deadline transaction đóng Parent gate và cấp cancellation generation trước route. Không nhận claim/admission mới. Distributed race: grant đã cấp trước Stop có thể đang in-flight; không hứa chặn tức thời mọi physical launch/write ở Worker chưa nhận fence. Supervisor chặn khi nhận fence, cancel/reconcile runtime đã claim, watchdog giới hạn mất kết nối. Backend không công nhận business start/result sau gate; giữ reservation cho tới termination/cleanup verified. Không đổi attempt identity chỉ để cancel; fence acceptance/claim riêng, evidence attempt cũ vẫn hợp lệ.
- CancellationAck chỉ xác nhận local disposition/intent, không phải process stopped. Supervisor terminate toàn process group/container, verify termination, cleanup resources, persist evidence; Backend/Reconciler quyết định SETTLED sau đủ fencing + termination + cleanup. Evidence/ACK cập nhật riêng kể cả Parent terminal. Deadline per-session/process khác Parent deadline; Interactive limit/failure không hủy Checker.
5. Stdin contract và recovery
- Backend stdin.received theo BE-1.3.3 là durable admission (ID, digest, sequence, control generation, Parent gate). Không đồng nhất với Worker RECEIVED (đã vào supervisor ledger/queue). Payload bounded, không lưu transcript PostgreSQL mặc định. Một logical writer/session gửi FIFO; controller generation mới không hủy command đã admitted; supervisor kiểm tra attempt/epoch/cancel fence, sequence và trusted admission. Không dùng generation mới để reset input sequence.
- Supervisor ledger ghi command ID/digest/sequence và write intent trước write; dedupe suốt đời runtime. Short write tiếp tục phần còn lại trong cùng writer đang sở hữu pipe; không interleave. WRITTEN toàn bộ bytes; PARTIALLY_WRITTEN biết số bytes đã ghi khi command kết thúc lỗi; REJECTED chứng minh zero bytes; DELIVERY_UNKNOWN không biết offset. Crash giữa pipe write và journal update không có exactly-once guarantee: không suy đoán offset hoặc resend, freeze nếu FIFO chưa an toàn. ACK không chứng minh user program đã đọc.
- EOF có ID/sequence riêng, đóng pipe sau các writes đã admitted; xác nhận EOF thực sự đóng, không giả byte count. EOF admission đóng write mới. Duplicate trả prior disposition; same ID khác payload conflict. Late ACK chỉ cập nhật delivery evidence, không mở lại gate.
- Reconnect đối chiếu durable admission và supervisor ledger/pending IDs, fence writer cũ trước resume. Không tự gửi lại payload RECEIVED/partial/unknown. Nếu mất payload trước forward và chứng minh không có write in-flight, SkipUnforwardedInput ghi zero-byte rejection/tombstone theo sequence đã admitted (authenticated reconciliation, supervisor xác minh sequence chưa nhận và writer cũ fenced); không skip một command có thể đã ghi. Unknown chỉ mở input tiếp khi đã đóng command cũ và chứng minh không còn write in-flight, watermark/EOF nhất quán; nếu không freeze input, theo interruption policy. Không tạo process khác để thử lại.
6. Output, replay và terminal barrier
- Supervisor gán stable outputEpoch/sequence từ 1, event ID cố định cho từng raw chunk; giữ qua Go boot/connection changes. Backend validate transport epoch trước, dedupe theo (sessionId,attemptId,fencingGeneration,outputEpoch,outputSequence) và stable event ID, không dùng bootId/connectionEpoch làm dedupe key. Stdout/stderr channel giữ riêng, thứ tự quan sát không phải total source-write order. Không wait newline. WS mapping theo BE-1.3.3 dùng public execution streamEpoch/sequence riêng; không trộn hai cursor domains.
- Append + dedupe + cấp public sequence atomically vào Redis replay stream hiện hành, chỉ ACK prefix đã append hoặc explicit bounded gap đã được ghi nhận. OutputAck.resolved_through_sequence nghĩa là prefix resolved, không có nghĩa mọi byte còn tồn tại. ACK không phải durable PostgreSQL transcript. Supervisor giữ unacknowledged chunks bounded RAM/disk, release sau ACK; Redis trim/loss/rollback sau ACK có thể làm history mất. Rotate public streamEpoch, báo replay_gap/snapshot theo BE-1.3.3; replay retained worker chunks nếu có, không hứa khôi phục byte đã release. Dedupe horizon phải cover outstanding replay; không append lại cùng event âm thầm khi không chứng minh continuity.
- Reconnect ResumeOutput với stable outputEpoch và resolved watermark của replay epoch hiện hành; nếu continuity không chắc chắn, khai báo gap/reset trước khi tiếp tục, không reuse old sequence cho byte khác. OutputGap có range hoặc unknown tail. Spool overflow/delivery gap ghi rõ loss; hard combined runtime output limit terminate với OUTPUT_LIMIT_EXCEEDED. Bounded per-session spool, per-worker aggregate memory/disk, bounded writer queues, fair session multiplexing; không block toàn worker vì một stdin/slow subscriber. Runtime stdin ACK/control of output có scheduling ưu tiên giữa frames, không phá FIFO cùng input hay ordering output. Control connection và execution cancellation độc lập output; không hứa preempt frame đã gửi hoặc network outage.
- Normal exit: supervisor drain pipes theo bounded policy, journal barrier(final_output_sequence) và SessionFinished cùng final cursor; hai lanes có thể đảo thời điểm đến. Backend giữ pending terminal outcome, resolve prefix (chunks hoặc explicit gap) trước publish terminal WS event. Không phát thêm business output sau final barrier/fence. Durable terminal commit vẫn serialize Parent gate; Stop thắng thì không nhận normal outcome muộn, dùng approved cancellation/interruption disposition. Không đợi browser ACK để terminalize.
- Worker lost, barrier absent hoặc replay không thể hoàn tất: sau bounded verification, đóng output admission, ghi explicit output loss (unknown tail nếu chưa biết final cursor), rồi publish terminal/cancellation/interruption theo BE-1.3.1. Redis outage không giữ durable terminal commit vô hạn: lưu loss/terminal intent bền vững và khi sequencer phục hồi publish gap/reset trước terminal notification hoặc snapshot; không bịa full transcript. Physical settlement độc lập barrier. Stop/result đã commit trước gate giữ nguyên; cleanup evidence không bị output fence chặn.
7. Failure/recovery matrix
Sự cố	Quy tắc bắt buộc
Backend restart/owner failover	New epoch; fence old writer, inventory/reconcile same runtime, resume output/commands sau guards; no rerun.
gRPC disconnect	Runtime/watchdog tiếp tục; bounded spool; reconnect cùng worker/attempt, stable IDs.
Go Worker restart	Trusted supervisor còn sống: reattach same runtime/journal; không reset I/O sequence. Thiếu bằng chứng: freeze/interruption, không launch thay thế.
Supervisor/host mất	Fence, mark interruption theo BE-1.3.1, explicit output gap, reconcile physical resources; UNRESOLVED giữ capacity.
Duplicate Start/claim	Same ID/hash trả disposition/grant hợp lệ; inspect launch marker, không spawn lại.
Stale epoch/generation	Reject mutating command/result; trusted historical evidence có thể reconcile đúng attempt.
Stdin ACK/payload mất	Query ledger, partial/unknown hoặc proven zero-byte rejection; không retransmit mù quáng.
Output gap/Redis loss	Resolve explicit gap, public epoch reset nếu cần; no silent duplicate or complete-transcript claim.
Stop vs claim/start/result	DB gate serialize acceptance; local fence/cancel/watchdog xử lý in-flight work; không hứa rollback bytes.
Terminal nhưng cleanup pending	Outcome không đổi, evidence reconciliation tiếp tục; chỉ release reservation khi SETTLED.
Build SQS event/command mất	Durable state/outbox + manifest recovery, retry chỉ khi old attempt SETTLED và policy đủ điều kiện.


8. Acceptance criteria và handoff
- Một Worker chạy nhiều session trong quota; stdin blocked/output flood không chặn session khác hoặc Stop. User code không truy cập supervisor/host/control data; runtime limits và watchdog độc lập coordinator.
- Duplicate start/claim, old owner và Stop race không tạo duplicate runtime hoặc nhận business result sai. Build SQS/gRPC claim/source/ACK giữ BE-1.3.2.
- Reattach supervisor qua Go restart giữ đúng pipe và command/output ledger; nếu không chứng minh được, interrupt an toàn. Không migrate/rerun Interactive.
- stdin FIFO/multiline/EOF, short-write, lost ACK, old controller và crash giữa write/journal: không auto-resend hoặc duplicate bytes; unknown hiển thị rõ.
- Output raw bytes/sequence, replay qua boot/owner change, Redis loss sau ACK, lost barrier, missing tail: dedupe/gap đúng, terminal không treo vô hạn. No hidden testcase data tới Interactive/FE.
- Settlement evidence xác minh riêng; cancellation ACK/lease expiry không giải phóng capacity. Restart reconciliation bao gồm terminal Parent có unsettled attempts.
BE-1.3.5 đặc tả Checker transport/task claim, snapshot retrieval, lease/retry/capacity/autoscaling/DLQ và isolation. BE-1.3.6 verdict/projection; BE-1.3.7 persistence/migration/rollout. Numeric limits, lease/watchdog, reconciliation deadlines, journal/spool retention, certificate provisioning và runtime adapter implementation cần benchmark/kiểm thử. Chưa tạo .proto trong repository, chưa triển khai code/schema/migration. Không mở lại baseline nếu không có mâu thuẫn correctness cụ thể.

Approval: Người dùng đã phê duyệt BE-1.3.4 làm APPROVED — DESIGN BASELINE. Chưa triển khai code.
