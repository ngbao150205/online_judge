BE-1.3.1 — State Machine Design
Trạng thái: APPROVED — DESIGN BASELINE.
Phạm vi: Lifecycle, transition guards, invariants và nghiệp vụ execution. Kế thừa BE-1.2; chưa triển khai code, schema, protocol hay migration.
Nguồn thiết kế duy nhất của BE-1.3.1: tài liệu này thay thế nội dung State Machine cũ và Architecture Decision Proposal. Các policy dưới đây là baseline thiết kế đã được người dùng phê duyệt; không duy trì tài liệu quyết định riêng.
1. Execution contract
Execution Type	Build	InteractiveSession	CheckerExecution	Official Submission
PLAYGROUND	Có	Có	Không	Không
PROBLEM_TRIAL	Có	Có	Public testcases	Không
PROBLEM_SUBMIT	Có	Có	Public + hidden testcases	Có


- Một Run/Submit được tiếp nhận tạo một Parent (InteractiveExecution). Branch requirement và source/config được cố định khi tạo Parent. C++ compile một lần thành công; Python chuẩn bị source một lần; cả hai dùng Artifact bất biến. Retry Build là ngoại lệ phục hồi lỗi hạ tầng, không compile lại theo từng testcase.
- Ba Worker Pool độc lập: Build, Interactive, Checker. Khi Build thành công và Artifact READY, tạo required branches và dispatch intents atomically; Interactive và Checker được lên lịch độc lập, không bắt buộc bắt đầu đồng thời.
- Mỗi CheckerTask chạy trong process/sandbox riêng. Terminal chỉ nhận stdin thủ công và stream stdout/stderr của Interactive; public testcase chỉ là gợi ý nhập liệu, không tự bơm stdin. Checker gửi progress/verdict riêng; không trả hidden input/expected/actual output hoặc diagnostics có thể làm lộ hidden testcase.
- Snapshot testcase bất biến, gồm ID/version, input, expected output, checker configuration, visibility, thứ tự. Cố định snapshot trong transaction tiếp nhận Trial/Submit, sau đó mới build; đây là điểm chụp có chủ đích so với trình tự ví dụ trong BE-1.2, để sửa testcase sau khi submit không đổi bộ dữ liệu đã nhận. Tạo CheckerTask từ snapshot sau Build READY. Playground không có snapshot. Trial không có public testcase vẫn chạy Interactive, Checker ghi NOT_EVALUATED; Submit không có testcase hợp lệ bị từ chối trước khi tạo execution.
- Checker có thể hoàn tất trước Interactive; persist và notify ngay. Lỗi của một branch không tự hủy branch kia. Stop/deadline cấp Parent mới hủy mọi công việc còn lại.
```mermaid
flowchart LR
  P[Parent] --> B[Build]
  B --> A[Artifact READY]
  A --> I[Interactive]
  A --> C[Checker nếu required]
  C --> T[CheckerTasks]
  B -. attempt evidence .-> S[Runtime Settlement]
  I -. attempt evidence .-> S
  T -. attempt evidence .-> S
  I --> F[Parent Aggregator]
  C --> F
  B --> F
  S --> F
  C -. official projection .-> O[Submission nếu SUBMIT]
```
2. Parent lifecycle
State	Ý nghĩa	Terminal
CREATED	Parent đã persist	Không
BUILDING	Build đang chờ, chạy hoặc phục hồi	Không
DISPATCHING	Artifact READY; chuẩn bị child/outbox	Không
RUNNING	Còn required work có thể chạy, đang chạy hoặc còn khả năng phục hồi	Không
FINALIZING	Logical outcomes đã đóng; chờ settlement/aggregate tự nhiên	Không
STOPPING	Stop/deadline đã được chấp nhận; đang đóng/cancel work	Không
COMPLETED	Orchestration hoàn tất và settlement SETTLED; không đồng nghĩa AC	Có
CANCELLED	User Stop hoàn tất và settlement SETTLED	Có
EXPIRED	Parent deadline hết và settlement SETTLED	Có
INTERRUPTED	Không thể tiếp tục đáng tin cậy do runtime interruption; cleanup có thể chưa xác minh	Có
SYSTEM_ERROR	Lỗi hạ tầng/control plane nghiêm trọng ngăn tạo kết quả tin cậy	Có


Transition rules (nguồn chuẩn; sơ đồ chỉ tóm tắt)
From	Event / guard	To
CREATED	Build intent persisted	BUILDING
BUILDING	Current Artifact READY, checksum verified; Parent chưa đóng	DISPATCHING
DISPATCHING	Required child/outbox records committed	RUNNING
BUILDING	Compile Error được ghi nhận, không dispatch branches	FINALIZING
BUILDING/DISPATCHING/RUNNING	Lỗi nghiêm trọng đã phân loại; đóng work còn lại	FINALIZING
RUNNING	Mọi required logical outcome đã đóng; không còn retry/recovery nghiệp vụ	FINALIZING
CREATED/BUILDING/DISPATCHING/RUNNING/FINALIZING	Stop hoặc Parent deadline thắng transaction	STOPPING
FINALIZING	SETTLED; orchestration bình thường hoặc Compile Error	COMPLETED
FINALIZING	SETTLED; lỗi hạ tầng/control plane nghiêm trọng đã phân loại	SYSTEM_ERROR
FINALIZING	Recovery hết khả năng theo policy, settlement UNRESOLVED, acceptance đã đóng	INTERRUPTED
STOPPING	Work đã đóng, SETTLED, cancellation cause=USER_STOP	CANCELLED
STOPPING	Work đã đóng, SETTLED, cancellation cause=DEADLINE	EXPIRED
STOPPING	Work đã đóng, UNRESOLVED sau verification deadline	INTERRUPTED
FINALIZING/STOPPING	Lỗi control plane không thể phục hồi; durable closure được ghi nhận	SYSTEM_ERROR
Any terminal	Duplicate/stale business event	Giữ nguyên lifecycle/verdict


```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> BUILDING
  BUILDING --> DISPATCHING
  DISPATCHING --> RUNNING
  BUILDING --> FINALIZING
  DISPATCHING --> FINALIZING
  RUNNING --> FINALIZING
  CREATED --> STOPPING
  BUILDING --> STOPPING
  DISPATCHING --> STOPPING
  RUNNING --> STOPPING
  FINALIZING --> STOPPING
  FINALIZING --> COMPLETED
  FINALIZING --> SYSTEM_ERROR
  FINALIZING --> INTERRUPTED
  STOPPING --> CANCELLED
  STOPPING --> EXPIRED
  STOPPING --> INTERRUPTED
  STOPPING --> SYSTEM_ERROR
```
- FINALIZING không tự cancel các branch đã hoàn tất. Cleanup đang tiến hành (PENDING) giữ FINALIZING hoặc STOPPING; không chuyển INTERRUPTED chỉ vì cleanup chưa xong. Khi verification thất bại/hết thời hạn reconciliation và thực sự không thể xác minh, dùng UNRESOLVED.
- Stop và deadline serialize với finalization; cancellation cause đầu tiên đã commit được giữ nguyên. Stop lặp lại là idempotent. Parent terminal không nhận Stop mới. Deadline từng process/testcase khác Parent deadline và không tự hủy branch khác.
- Build failure trước dispatch và cancellation trước khi tạo branch: ghi outcome NOT_STARTED/`CANCELLED` phù hợp cho required work chưa tạo; không chờ child record không tồn tại. Branch không required là NOT_APPLICABLE. Các nhãn outcome này không phải lifecycle enum mới.
- Worker mất kết nối: không migrate. Nếu branch khác còn làm việc hoặc Checker/Build còn recovery hợp lệ, Parent tiếp tục BUILDING/RUNNING. Chỉ đóng logical work bị gián đoạn khi recovery không thể tiếp tục theo policy; giữ kết quả đã commit. Sau khi mọi work đóng, dùng FINALIZING; nếu không xác minh được runtime, terminal INTERRUPTED. Nếu chỉ Interactive bị interrupted nhưng Checker hoàn tất và mọi runtime cuối cùng SETTLED trước Parent finalization, Parent có thể COMPLETED, vẫn lưu Interactive interruption.
3. Runtime Settlement, retry và capacity
Settlement theo từng Build Attempt, Interactive Attempt, CheckerTask Attempt, kể cả attempt cũ. Parent tổng hợp: UNRESOLVED nếu có attempt chưa xác minh; nếu không, PENDING nếu còn work/cleanup/fence chưa hoàn tất; SETTLED nếu toàn bộ attempt liên quan đã settled và mọi khả năng launch mới đã đóng tại finalization. Work chưa launch cần bằng chứng claim/start đã bị chặn để ghi nhận không có runtime.
Settlement	Điều kiện
PENDING	Runtime đang hoạt động, đang xác minh với trạng thái đã biết, hoặc cleanup đang thực hiện
UNRESOLVED	Không xác minh được process termination hoặc resource disposition
SETTLED	Process đã xác minh dừng (hoặc chưa từng launch), tài nguyên attempt đã giải phóng, fencing bắt buộc hoàn tất


- Lưu riêng fencing status/generation, termination evidence, cleanup evidence và runtime resource identity. Lease expiry, heartbeat loss, cancellation ACK hoặc fencing không tự chứng minh process đã dừng. Lịch kiểm tra mới không tự đổi UNRESOLVED thành PENDING nếu chưa có bằng chứng trạng thái đã rõ.
- Chỉ retry Build/Checker khi attempt trước đã SETTLED, lỗi thuộc nhóm retryable, còn budget, Parent còn mở và không có verdict hợp lệ đã commit. Tạo attempt ID/generation mới. Không tự retry/migrate Interactive; người dùng có thể tạo execution mới.
- Attempt đã được cấp capacity nhưng chưa SETTLED tiếp tục chiếm reservation tương ứng; slot chỉ giải phóng một lần. Quota áp dụng theo pool/worker, user, execution và global; kiểm tra CPU/RAM thực tế. Scale-out không cấp lại slot chưa settled, không cho phép duplicate logical work.
- Reconciler tiếp tục theo dõi mọi attempt chưa settled kể cả Parent terminal (bao gồm SYSTEM_ERROR); quarantine capacity không xác minh được, áp dụng watchdog/hard runtime limit và escalation theo contract sau. Cleanup hoàn tất sau terminalization chỉ cập nhật settlement metadata, không thay đổi Parent lifecycle hay verdict.
4. Build và Artifact lifecycle
From	Event / guard	To
PENDING	Durable job/outbox persisted	QUEUED
QUEUED	Claim hợp lệ, quota/lease reserved	RUNNING
RUNNING	Artifact READY verified + durable completion	SUCCEEDED
RUNNING	Terminal failure classified, không retry	FAILED
RUNNING	Retryable failure, old attempt SETTLED, budget còn	RETRY_WAIT
RUNNING	Worker loss/timeout, outcome chưa xác minh	INTERRUPTED
INTERRUPTED	Valid completion được chấp nhận, current Artifact READY	SUCCEEDED
INTERRUPTED	Old attempt SETTLED, retry eligible	RETRY_WAIT
INTERRUPTED/RETRY_WAIT	Recovery/budget không cho phép tiếp tục; close acceptance, classify failure	FAILED
RETRY_WAIT	Retry due, Parent open; new attempt/version	QUEUED
Any nonterminal	Cancellation; close claims/results, record logical cancellation	CANCELLED


Terminal Build: SUCCEEDED, FAILED, CANCELLED. INTERRUPTED là recovery state; không tự cho phép retry. Logical cancellation không xác nhận physical settlement.
Build failureKind	Retry / Parent outcome
COMPILE_ERROR	Không retry; Parent COMPLETED sau settlement; official COMPILE_ERROR nếu Submit
CONFIGURATION_ERROR	Không retry mặc định; SYSTEM_ERROR khi đã đóng work
BUILD_TIMEOUT	Không retry mặc định; SYSTEM_ERROR nếu build-specific timeout, không phải Parent deadline
SYSTEM_ERROR / ARTIFACT_INTEGRITY_ERROR	Retry nếu lỗi tạm thời và đủ guard; nếu không, SYSTEM_ERROR; quarantine artifact lỗi


Mọi Build failure terminal chặn dispatch. Parent Stop/deadline đã thắng thì dùng cancellation mapping ở mục 2. Nếu recovery không xác minh được runtime, ưu tiên interruption mapping thay vì báo settled failure.

Artifact: mỗi Build Attempt có một Artifact Version record, có thể không tạo được object nếu build fail. Chỉ một version READY được chọn cho các consumer của Parent.
Transition	Guard
BUILDING → READY	Object immutable, checksum verified, current attempt, durable metadata + completion outbox committed
BUILDING → FAILED	Build/upload/integrity thất bại hoặc attempt bị đóng trước READY
READY → FAILED	Integrity bị phát hiện lỗi; chặn consumer mới, reconcile consumer hiện hữu; không sửa object
READY/FAILED → EXPIRED	Không còn consumer/claim hợp lệ, retention cho phép; atomically chặn reference mới
EXPIRED → DELETED	Xóa object idempotent, xác minh hoàn tất; giữ metadata/audit theo retention


Upload key scoped theo buildAttemptId; không overwrite. Nếu upload thành công nhưng event mất, kiểm tra durable attempt/object/checksum rồi replay completion idempotently. Không ACK trước durable commit. Artifact reference/claim và GC serialize để không xóa khi consumer còn cần; artifact retention không đồng nghĩa runtime cleanup. Không dispatch khi Parent đã đóng hoặc attempt generation stale.
5. InteractiveSession lifecycle
From	Event / guard	To
PENDING	Durable dispatch intent	QUEUED
QUEUED	Current claim, lease/quota reserved	STARTING
STARTING	Process start confirmed	RUNNING
STARTING	Start/system failure confirmed	FAILED
STARTING/RUNNING	Worker loss, outcome unknown	INTERRUPTED
RUNNING	Normal exit confirmed	COMPLETED
RUNNING	Program/runtime limit failure confirmed	FAILED
RUNNING	Session deadline, termination confirmed	EXPIRED
PENDING/QUEUED	Stop trước claim; future claims fenced	CANCELLED
STARTING/RUNNING	Stop/Parent deadline accepted	STOPPING
STOPPING	Termination confirmed	CANCELLED
STOPPING	Termination cannot be verified after reconciliation	INTERRUPTED


Terminal: COMPLETED, FAILED, EXPIRED, CANCELLED, INTERRUPTED. Sau terminal, result đến muộn chỉ audit; evidence hợp lệ vẫn cập nhật settlement. Termination reason riêng: NORMAL_EXIT, RUNTIME_ERROR, TIMEOUT, MEMORY_LIMIT_EXCEEDED, OUTPUT_LIMIT_EXCEEDED, USER_CANCELLED, PARENT_DEADLINE, WORKER_LOST, SYSTEM_FAILURE; exitCode và technicalError riêng. Deadline/Stop reason lấy từ Parent intent nếu có.

Frontend WebSocket disconnect không dừng process. Reconnect cùng Session ID và replay theo sequence; không migrate. WAITING_FOR_INPUT không phải lifecycle; observation stdin_wait tùy khả năng phát hiện, không cam kết phát hiện tổng quát. EOF đóng stdin, process có thể tiếp tục. Stop đóng quyền stdin/commands ngay, kể cả STARTING.
6. CheckerExecution và CheckerTask
CheckerTask
From	Event / guard	To
PENDING	Snapshot/task + durable intent committed	QUEUED
QUEUED	Atomic claim/quota/lease, current generation	RUNNING
RUNNING/INTERRUPTED	Valid result thắng acceptance fence	AC / WA / RE / TLE / MLE / OUTPUT_LIMIT_EXCEEDED
RUNNING	Worker loss hoặc retryable failure cần xử lý attempt	INTERRUPTED
INTERRUPTED	Old attempt SETTLED + retry eligible	QUEUED (new attempt)
RUNNING/INTERRUPTED	Không thể đánh giá do lỗi hệ thống, recovery kết thúc, acceptance đóng	SYSTEM_ERROR
PENDING/QUEUED/RUNNING/INTERRUPTED	Cancellation thắng; logical closure, preserve terminal verdicts	CANCELLED


AC/WA/RE/TLE/MLE/OUTPUT_LIMIT_EXCEEDED là verdict đánh giá hợp lệ, terminal, không retry. SYSTEM_ERROR/CANCELLED là terminal operational outcome, không phải WA; INTERRUPTED chưa terminal. Retryable system failure nằm ở attempt outcome, không commit terminal SYSTEM_ERROR của task trước khi quyết định retry. Logical closure không thay thế physical settlement.
CheckerExecution
From	Event / guard	To
PENDING	Snapshot/tasks + dispatch intents committed	QUEUED
QUEUED	First task claimed	RUNNING
QUEUED	Trial không có public testcase	COMPLETED (NOT_EVALUATED)
RUNNING	Worker loss để lại task cần recovery	INTERRUPTED
INTERRUPTED	Recovery/eligible tasks tiếp tục	RUNNING
RUNNING/INTERRUPTED	All required tasks logically terminal; aggregate theo bảng dưới	COMPLETED / COMPLETED_WITH_SYSTEM_ERRORS / FAILED
PENDING/QUEUED/RUNNING/INTERRUPTED	Cancellation wins; logical work closed	CANCELLED


Terminal: COMPLETED, COMPLETED_WITH_SYSTEM_ERRORS, FAILED, CANCELLED. INTERRUPTED còn recovery; task khác vẫn có thể chạy nếu Parent mở. Fatal Checker failure đóng các task còn lại bằng SYSTEM_ERROR, fence claims/results, giữ verdict đã commit; physical settlement theo mục 3.
Tập kết quả	Checker status	Checker Verdict / official evaluation
Tất cả required tasks có verdict hợp lệ, ít nhất một task	COMPLETED	AC nếu tất cả AC; nếu không dùng legacy verdict precedence trên verdict hợp lệ
Có verdict hợp lệ và có SYSTEM_ERROR, tất cả task đã đóng	COMPLETED_WITH_SYSTEM_ERRORS	SYSTEM_ERROR (evaluation incomplete); không cấp partial official score
Không có verdict đáng tin cậy do system failure, hoặc aggregate không đáng tin	FAILED	SYSTEM_ERROR; không cấp score
Có task chưa đóng, còn recovery hợp lệ	RUNNING / INTERRUPTED	Chưa có final verdict
Stop/deadline thắng trước Checker final commit	CANCELLED	INCOMPLETE; giữ task results, không cấp official score
Trial không có public testcase	COMPLETED	NOT_EVALUATED; không AC mặc định


Không biến task chưa chạy, lỗi hệ thống hoặc unresolved thành WA. Không gán 0 điểm như kết quả đánh giá bài làm vì lỗi hạ tầng. Exact legacy precedence (WA/RE/TLE/MLE/OLE) và score mapping phải được xác nhận tại BE-1.3.6, không thay đổi scoring hiện hữu trong tài liệu này.
7. FinalResult và Official Submission
- Parent Status, Build Outcome, Interactive Outcome, CheckerExecution Status, Checker Verdict, Runtime Settlement và Official Submission Status là các trục độc lập. FinalResult là logical snapshot được commit idempotently cùng Parent terminalization; settlement tại thời điểm đó là snapshot, current settlement lấy từ metadata riêng. Không ghi đè logical outcome khi cleanup đến muộn.
- Mỗi PROBLEM_SUBMIT được chấp nhận tạo đúng một Parent + Submission trong cùng transaction (idempotency key scoped theo user/request, unique; reuse với payload khác phải bị từ chối). Đề xuất một FK unique Submission.executionId cho luồng mới; giữ legacy records chưa có FK. Playground/Trial không tạo official Submission.
- Sau Build thành công, chỉ Checker quyết định official evaluation. Compile Error được projection từ Build Outcome. Infrastructure failure hoặc cancellation trước Checker final commit không phải điểm bài làm; lưu outcome không được đánh giá, đóng history thay vì treo pending vô hạn. Legacy enum chưa có CANCELLED/OLE riêng: mapping UI/status chính xác phải chốt BE-1.3.6 trước migration; không gán WA giả hoặc tự thêm enum ở đây.
- Checker final verdict được persist/notify ngay khi aggregate commit, không chờ Interactive/Parent. Cùng transaction ghi durable projection intent; projection Submission/RoadmapProgress/leaderboard idempotent, không cộng điểm/progress lặp. Stop/deadline sau Checker final commit không đảo kết quả. Chỉ kết quả đánh giá đầy đủ được cập nhật điểm/solved; chính sách đếm attempt và mapping chi tiết giữ tương thích legacy ở BE-1.3.6.
- Ví dụ: Interactive RE/TLE/INTERRUPTED + Checker AC vẫn giữ official AC; Parent status theo mục 2. Stop trước Checker final commit giữ task verdict đã commit nhưng không công bố partial official score. Parent COMPLETED có thể chứa Compile Error, Checker WA hoặc Checker SYSTEM_ERROR; COMPLETED chỉ là orchestration completion.
8. Atomicity, Stop và reconciliation
- Mọi claim/result/retry/cancel/aggregate kiểm tra stateVersion, attemptId, fencingGeneration và Parent acceptance guard; serialize bằng CAS/row lock. Dedupe eventId bằng durable inbox/unique key; persist state + side-effect outbox cùng transaction; ACK sau commit. Không dùng timestamp phân định race.
- Transaction chấp nhận Stop/deadline đóng acceptance gate cấp Parent cho work chưa commit, chặn claim/launch/retry/dispatch mới và ghi durable cancellation intent. Các child cancellation có thể fan-out bất đồng bộ, nhưng mọi transaction nhận result/claim/Checker final commit phải kiểm tra cùng gate một cách atomic. Worker đã claim trước gate phải nhận cancel/reconcile; không được xác nhận launch mới hợp lệ sau gate.
- Result/Checker final commit thắng gate được giữ; gate thắng thì late business result audit-only. CheckerTask result thắng không đồng nghĩa Checker aggregate đã commit. Retry fence thắng thì old generation stale; valid verdict thắng thì không retry. Terminal Parent/branch không nhận business result mới; settlement evidence và projection intent đã commit vẫn xử lý được.
- Backend restart: scan nonterminal work, durable inbox/outbox, READY Artifact chưa dispatch và mọi unsettled attempts kể cả Parent terminal. Reissue cancel idempotently, verify runtime evidence, recover valid completion trước retry, quarantine orphaned resources và GC artifact theo mục 4. Không tự khởi tạo lại execution từ memory.
- PostgreSQL lưu durable history, logical outcomes, attempts/fences và projection intents. Redis quản lý session runtime/event buffer/replay/lease cache và TTL; không mặc định ghi từng stdin/stdout/stderr chunk vào PostgreSQL. Redis TTL mất không phải bằng chứng process chết; durable authority và recovery phải nhất quán. WebSocket frontend–backend, gRPC bidirectional backend–worker cho Interactive; durable Build/Checker transport contract thuộc BE-1.3.2/5.
9. Handoff và acceptance criteria
Giai đoạn	Nội dung còn cần đặc tả (không mở lại policy lifecycle nếu không có mâu thuẫn thực tế)
BE-1.3.2	Build/Artifact protocol, storage/integrity, durable transport, retry/evidence contract
BE-1.3.3	Interactive WebSocket, stdin/EOF, replay/retention, authorization
BE-1.3.4	Backend–Go Worker gRPC, generation/ACK, runtime evidence, watchdog
BE-1.3.5	Checker scheduling, retry taxonomy/budgets, lease/timeout, capacity/autoscaling, DLQ
BE-1.3.6	Final verdict precedence, legacy status/score/progress projection, cancellation/history semantics
BE-1.3.7	Prisma schema/indexes, additive migration, compatibility/rollout, preserve legacy in-flight jobs


Tiêu chí kiểm thử thiết kế trước implementation (chưa phải test đã chạy):
- Playground không chờ Checker; Trial không lộ hidden data; Submit tạo đúng một Submission; snapshot không đổi khi đề được sửa.
- Stop trong CREATED/BUILDING/DISPATCHING/STARTING/RUNNING/FINALIZING, Stop vs deadline/result/retry/dispatch, duplicate events và backend restart không tạo duplicate work hoặc ghi đè verdict.
- Checker AC trước Interactive failure/Stop giữ AC; Stop trước Checker final commit, mixed SYSTEM_ERROR, zero testcase không sinh AC/WA giả hoặc partial score.
- Worker loss không migrate; không retry trước SETTLED; capacity không giải phóng sớm; terminal Parent UNRESOLVED vẫn reconcile; Artifact không bị GC khi consumer còn cần.
Approval: Người dùng đã phê duyệt thiết kế này làm baseline BE-1.3.1. BE-1.3.2 là giai đoạn tiếp theo và chưa được bắt đầu trong lượt này. Không duy trì tài liệu Architecture Decision riêng.
