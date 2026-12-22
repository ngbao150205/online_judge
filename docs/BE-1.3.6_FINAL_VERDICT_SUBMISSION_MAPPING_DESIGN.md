BE-1.3.6 — Final Verdict, Submission Mapping & Compatibility
Trạng thái: APPROVED — DESIGN BASELINE. Kế thừa BE-1.2–BE-1.3.5 đã APPROVED. Chỉ đặc tả result, projection, progress và compatibility; chưa triển khai code/schema/migration. Đây là tài liệu duy nhất của BE-1.3.6.
1. Hiện trạng và phạm vi thay đổi
Theo khảo sát repository của BE-1.3.6:
Thành phần	Hiện trạng
SubmissionStatus	PENDING, IN_PROGRESS, ACCEPTED, WRONG_ANSWER, TIME_LIMIT_EXCEEDED, MEMORY_LIMIT_EXCEEDED, RUNTIME_ERROR, COMPILE_ERROR, SYSTEM_ERROR.
TestcaseStatus	PENDING, AC, WA, TLE, MLE, RE, CE, SYSTEM_ERROR; chưa có OLE/cancellation.
Aggregation	utils/submission-status.ts: SYSTEM_ERROR > CE > RE > MLE > TLE > WA; all AC => ACCEPTED. submission/result.service.ts đọc lại toàn bộ results sau mỗi event; totalTime là tổng thời gian testcase, maxMemory là peak lớn nhất.
Progress	recordFinalizedAttempt đếm cả SYSTEM_ERROR; ACCEPTED cập nhật solved metadata; chưa có projection marker riêng.
Leaderboard	Không có numeric points. Xếp theo distinct accepted problems giảm dần, tổng submissions tăng dần; accuracy = accepted/all submissions; successfulSubmissions là alias solved problems.
History	PlaygroundRun trong PostgreSQL, Trial trong Redis; submission history dùng legacy IDs/status; detail hiện có thể lộ hidden data khi all AC.


Đích: CheckerTask/counters thay việc scan N results mỗi event; official evaluation độc lập Interactive/Parent. Giữ legacy model/ID và công thức ranking; đổi accuracy và attemptCount sang adjudicated evaluations. Hidden-data redaction bắt buộc cả legacy history. Không khẳng định các thành phần mới đã có trong source.
2. Result axes và authority
Trục	Authority / nội dung
Parent lifecycle	Orchestration theo BE-1.3.1; COMPLETED không đồng nghĩa AC.
Build Outcome	BuildJob outcome, failureKind/failureCode, Artifact state riêng; Compile Error là adjudication trước Checker.
Interactive Outcome	Session lifecycle, termination reason, exit code, metrics và bounded terminal output; không quyết định official verdict.
Checker Outcome	CheckerExecution status + aggregate verdict từ immutable required task set; Task là authority cho testcase verdict.
Official Evaluation	Immutable logical disposition cho PROBLEM_SUBMIT: PENDING cho đến khi commit FINAL hoặc INCOMPLETE; exact verdict/cause riêng.
Submission legacy status	Compatibility projection, không phải nguồn quyết định verdict mới.
Runtime Settlement	PENDING/UNRESOLVED/SETTLED theo attempt; current evidence độc lập logical snapshot.


Mỗi accepted PROBLEM_SUBMIT có đúng một Submission cùng transaction Parent; Playground/Trial không có official evaluation/Submission. Trial có practice Checker result với cùng aggregate rules, nhưng không ảnh hưởng progress/ranking. Checker final commit được persist/notify ngay; không chờ Interactive hay settlement. Build CE là ngoại lệ trước Checker. Stop/deadline sau official final disposition không sửa disposition đã commit.
3. Verdict và aggregate metrics
Precedence khi N > 0 và mọi required task có valid verdict: RE > MLE > TLE > OUTPUT_LIMIT_EXCEEDED (OLE) > WA > AC. Giữ relative order của legacy valid verdict, thêm OLE cao hơn WA và thấp hơn TLE. AC chỉ khi all AC. Không lấy testcase hoàn thành đầu tiên để quyết định verdict; dùng counters theo BE-1.3.5.
Required set / outcome	Checker status	Checker verdict / evaluation
All valid, không fatal trust failure	COMPLETED	AC hoặc highest precedence; đầy đủ evaluation
All logically closed, mixed valid + SYSTEM_ERROR	COMPLETED_WITH_SYSTEM_ERRORS	SYSTEM_ERROR; incomplete, không partial official evaluation
All SYSTEM_ERROR hoặc fatal checker-level trust failure	FAILED	SYSTEM_ERROR; không có evaluation đáng tin cậy
Work/recovery còn hợp lệ	RUNNING/INTERRUPTED	Chưa final verdict
Parent Stop/deadline thắng trước aggregate commit	CANCELLED	INCOMPLETE; giữ task verdict đã commit, kể cả khi đủ task nhưng aggregate chưa commit
Trial zero public	COMPLETED	NOT_EVALUATED; không AC


Official Submit zero required testcase bị từ chối trước tạo Parent. Build CE => COMPILE_ERROR, không Checker; build-specific timeout/infra/config/integrity failure không phải TLE/WA/CE của user. System failure trước full evaluation không trở thành verdict bài làm. Valid task verdict immutable và không retry theo baseline; fatal trust failure trước aggregate commit ngăn công bố official verdict dù còn task results để audit. Không thay đổi verdict đã commit khi có incident muộn.

Aggregate counters: required, terminal, AC, WA, RE, MLE, TLE, OLE, SYSTEM_ERROR, CANCELLED. Counter delta chỉ một lần mỗi logical terminal task; đọc consistent K-shard snapshot và verify all tasks closed/không còn fatal trust failure chưa xử lý trước aggregate CAS. Counter repair và wakeup theo BE-1.3.5, không scan N sau mỗi result.

Metric contract: totalTime = tổng wall-time (ms) của accepted valid logical testcase results (không tính queue/build/retry/Interactive/cleanup); maxMemory = max memory peak của cùng tập, chuyển byte sang đơn vị legacy đã xác minh ở BE-1.3.7. Giữ thêm CPU time riêng nếu có, không đánh đồng tổng thời gian testcase với elapsed execution time khi chạy song song. Full evaluation cung cấp full metrics; incomplete chỉ có partial operational metrics nếu cần, có nhãn rõ ràng, không dùng để xếp hạng. CE/zero-case không có testcase metrics (null ở rich contract; legacy required numeric field có thể giữ 0 với availability=false). Không phát raw hidden metrics từng testcase.
4. Official evaluation và compatibility contract
Canonical fields cho official evaluation: evaluationState=PENDING|FINAL|INCOMPLETE, verdict (exact official verdict hoặc null), incompleteCause (stable safe code hoặc null), scoreAvailable, officialResultId, committedAt. scoreAvailable=true chỉ nghĩa là có adjudication cuối cùng (bao gồm CE), không phải numeric score. FINAL và INCOMPLETE là terminal logical dispositions; không dùng INCOMPLETE cho work còn recovery. Với Playground/Trial, official evaluation không áp dụng; scoreAvailable=false, practice result riêng.
Official outcome	Legacy SubmissionStatus	Canonical public result
Đang build/check/recover	PENDING/IN_PROGRESS	PENDING, verdict=null, scoreAvailable=false
Full AC	ACCEPTED	FINAL / ACCEPTED
Full WA	WRONG_ANSWER	FINAL / WRONG_ANSWER
Full RE	RUNTIME_ERROR	FINAL / RUNTIME_ERROR
Full MLE	MEMORY_LIMIT_EXCEEDED	FINAL / MEMORY_LIMIT_EXCEEDED
Full TLE	TIME_LIMIT_EXCEEDED	FINAL / TIME_LIMIT_EXCEEDED
Full OLE	RUNTIME_ERROR (compatibility only)	FINAL / OUTPUT_LIMIT_EXCEEDED
Build CE đã commit	COMPILE_ERROR	FINAL / COMPILE_ERROR; bounded safe compile diagnostics
Build/Checker infra, timeout, config, integrity hoặc fatal trust failure, recovery đóng	SYSTEM_ERROR	INCOMPLETE / verdict=null; distinct safe failure cause
Stop/deadline trước official adjudication	SYSTEM_ERROR	INCOMPLETE / verdict=null; cause USER_CANCELLED hoặc PARENT_DEADLINE
Unrecoverable interruption trước adjudication, không có cancellation intent	SYSTEM_ERROR	INCOMPLETE / verdict=null; cause INTERRUPTED hoặc classified system cause
Stop/deadline/Parent error sau official disposition	Giữ mapping đã commit	Giữ exact evaluation, Parent/cancellation/settlement riêng


Legacy TestcaseStatus projection: AC/WA/RE/TLE/MLE map trực tiếp; OLE fallback RE; SYSTEM_ERROR/CANCELLED/unassessed closed task fallback SYSTEM_ERROR kèm exact outcome ở rich view, không WA. CE là Build verdict, không tạo testcase CE giả; legacy rows chưa được đánh giá nếu phải đóng thì dùng operational fallback với rich not-evaluated cause. PENDING chỉ khi logical work còn mở. API mới hiển thị exact verdict/cause, không dựa vào fallback. Giữ enum legacy trong giai đoạn tương thích; BE-1.3.7 thiết kế additive storage fields/enum cho canonical result và versioned API trước khi cân nhắc thay enum legacy. Không ghi giá trị mới vào legacy enum mà client cũ không hiểu.

incompleteCause dựa vào committed logical closure/cancellation cause, không đổi USER_CANCELLED thành INTERRUPTED chỉ vì cleanup chưa xác minh. Parent có thể INTERRUPTED với cause user stop; cả hai trục vẫn hiển thị riêng. Checker Verdict=SYSTEM_ERROR/INCOMPLETE là operational outcome ở Checker axis, không phải canonical user verdict. Legacy fallback có thể hiển thị kém chính xác trên client cũ, vì vậy rollout rich-result UI cùng contract mới; không suy diễn fallback thành program error trong analytics mới.
5. Transaction boundaries, finalization và projection
1. Acceptance transaction: Parent + immutable request/snapshot + BuildJob/outbox + đúng một Submission cho Submit theo idempotency. Submission link unique/nullable cho legacy theo BE-1.3.7. Freeze ownership/problem/context dùng cho progress hoặc xác định quy tắc mapping ổn định trước rollout.
2. Adjudication: Build CE commit dưới Parent gate hoặc Checker final aggregate commit dưới cùng Parent gate/CAS. Trong cùng transaction persist immutable official disposition (chỉ Submit), stable officialResultId unique theo Submission, projection intent và notification outbox; Checker dùng consistent shard revision. Task result commit không đồng nghĩa official adjudication. Không đợi Parent terminal. Trial chỉ commit practice result. CE thắng gate được giữ kể cả Stop xảy ra sau đó.
3. Nếu Stop/deadline hoặc unrecoverable failure thắng trước adjudication: đóng acceptance theo baseline; khi logical closure đã được xác định bền vững, persist INCOMPLETE disposition + projection/notification intent nếu chưa có disposition. Không chờ physical settlement vô hạn. Parent terminal transaction phải có official disposition (FINAL/INCOMPLETE) nếu Submit; nếu chưa có, tạo incomplete closure hợp lệ trong transaction đó. Không ghi incomplete chỉ do lease/transport timeout còn recoverable. First valid commit wins; không mở lại disposition hoặc sửa verdict cũ.
4. Projection: outbox at-least-once; key (submissionId, officialResultId) bảo vệ business effect một lần; projectionVersion chỉ version schema/view, không được tăng attemptCount lại khi reproject. Transaction lock theo thứ tự nhất quán, upsert legacy Submission status/metrics, compatibility result rows hoặc durable follow-up intents, apply eligible RoadmapProgress delta, applied marker và notification outbox atomically. Per-task view upsert keyed (submissionId, snapshotTaskIdentity) từ immutable task outcome, không đọc testcase mutable; có thể project theo batch, theo dõi view completion riêng, không scan N mỗi event. Legacy view chỉ báo complete khi các phần required đã project; API rich lấy từ canonical source trong lúc pending. Không tạo task verdict giả khi Build fail.
5. Projector crash/retry: marker và business delta cùng transaction, rollback không để partial increment; duplicate outbox/reprojection không double count. Retry/reconcile durable pending intents, bounded backoff và alert/escalation/DLQ; không phụ thuộc retention message. API vẫn trả committed authoritative disposition dù legacy projection delayed; projectionState=PENDING|APPLIED|ERROR mô tả view, không hạ verdict về SYSTEM_ERROR. Reconciler sửa legacy view idempotently; projection failures không mở lại judging.
6. ExecutionFinalResult được tạo đúng một lần cùng Parent terminalization (unique executionId; version là format version). Snapshot gồm execution type/ID, Parent status, Build/Interactive/Checker logical outcomes, officialResultId/SubmissionId và exact official disposition nếu applicable, bounded safe metrics/output references, committedAt, settlementAtFinalization. Không phụ thuộc legacy projection đã chạy. Current settlement và projection state đọc metadata riêng; late cleanup, replay hoặc projection không rewrite logical snapshot. Không đưa hidden transcript vào snapshot.
Notify ngay khi canonical Checker/Build adjudication commit bằng durable outbox và stable event ID/revision, không hứa exactly-once network delivery. WebSocket/resume/REST snapshot lấy cùng authority theo BE-1.3.3. Không để output streaming hoặc legacy view delay chặn official result.
6. Progress, accuracy và leaderboard
RoadmapProgress: chỉ PROBLEM_SUBMIT có adjudication FINAL (CE hoặc full valid evaluation) tăng attemptCount đúng một lần. PENDING/INCOMPLETE, infra/build timeout/cancellation/interruption chưa có adjudication không tăng. isSolved monotonic true khi có ACCEPTED; non-AC sau đó không xóa. solvedAt = createdAt của earliest ACCEPTED submission theo stable order (createdAt, submissionId); lastSubmissionId = latest ACCEPTED theo cùng order, không phải latest non-AC hoặc latest result event. Dùng immutable ordering key và lock/upsert unique (userId, roadmapId, problemId) (đúng các relation thực tế đã kiểm tra ở BE-1.3.7). Update min/max accepted ordering atomically; simultaneous/out-of-order projection không làm lùi latest AC hoặc tăng count trùng. Nếu context có nhiều progress rows applicable, effect marker scoped từng row hoặc transaction áp đầy đủ các delta; không đếm lại khi replay. Trial/Playground không ảnh hưởng progress.

Leaderboard: giữ ranking hiện tại: distinct accepted problems DESC, tổng official submissions ASC; thêm stable existing user key cho deterministic ties (không thêm points). successfulSubmissions giữ alias solvedProblems, không dùng làm numerator accuracy. totalSubmissions đếm tất cả accepted official requests (kể cả pending/incomplete); ranking tie-break hiện hữu vẫn dùng số này để giữ tương thích, nên lỗi vận hành có thể ảnh hưởng tie-break nhưng không ảnh hưởng accuracy/attemptCount. adjudicatedSubmissions = số FINAL AC/WA/RE/TLE/MLE/OLE/CE; acceptedSubmissions = số FINAL AC. Accuracy = 100 × acceptedSubmissions / adjudicatedSubmissions; denominator 0 => null/N/A (legacy numeric adapter nếu bắt buộc có thể trả 0 kèm accuracyAvailable=false). Đếm theo submission, không theo distinct solved problems. Không dùng fallback SYSTEM_ERROR hoặc RUNTIME_ERROR để suy luận exact verdict của record mới. Leaderboard lấy canonical disposition cho new records, legacy status cho old records, dedupe theo submissionId; projection lag không làm đếm hai lần. Giữ scale/rounding hiển thị legacy khi adapter cần, canonical accuracy là percent 0–100.

Ví dụ: 10 official requests gồm 5 AC, 2 WA, 1 CE, 1 SYSTEM_ERROR, 1 pending => totalSubmissions=10, adjudicatedSubmissions=8, acceptedSubmissions=5, accuracy=62.5%; nếu cùng một progress scope thì 8 attempts. Distinct solved problems phụ thuộc problemId, không mặc định 5.

Cutover: giữ nguyên record lịch sử; legacy terminal ACCEPTED/WA/RE/TLE/MLE/CE đủ adjudication theo status lưu sẵn; legacy SYSTEM_ERROR/pending không tính accuracy/attemptCount đích. Không tự đoán OLE hoặc cancellation từ legacy fallback. BE-1.3.7 phải đặc tả rebuild/reconcile derived progress và leaderboard từ authoritative records với cutoff/watermark, idempotent markers và validation. Không cộng delta mới vào historical attemptCount theo định nghĩa cũ rồi gọi là metric mới; nếu không tái dựng được roadmap scope lịch sử, giữ legacy metric riêng và công bố rõ coverage/cutover, không fabricate historical count hoặc làm mất solved progress. Không thay đổi số liệu sản xuất trong giai đoạn thiết kế này.
7. History và public-safe projection
- Giữ legacy PlaygroundRun/Trial runId/Submission IDs và routes /api/submissions/history, /history/:id, /:id, run-status hiện hữu. Legacy không có Parent relation vẫn đọc được; không tạo Parent giả, không hứa phục hồi Trial Redis đã hết TTL. New execution history dùng executionId; official submissionId là link nullable theo type. Authorization theo owner.
- Giữ legacy response fields/status để adapter cũ hoạt động; thêm executionId, evaluationState, verdict, scoreAvailable, incompleteCause, parentStatus, buildOutcome, interactiveOutcome, checkerStatus, projectionState, current settlement. Old record thiếu canonical field => derive only from supported legacy status; unknown/ambiguous stays unknown, không giả exact rich result. New FE ưu tiên canonical fields, không poll vô hạn nếu official evaluation terminal dù Parent còn RUNNING/legacy projection pending.
- Aggregate progress: total=required, completed=logical terminal task count, passed=AC, failed giữ legacy completed-passed cho adapter; rich evaluated=sum valid verdicts, evaluationFailed=evaluated-passed, operationallyIncomplete=closed non-valid tasks; pending/recovery riêng. Không hiển thị legacy failed như WA count. CE/no Checker có NOT_STARTED/empty task summary, không giả completed testcase. scoreAvailable=false khi incomplete, không hiển thị phần trăm passed như official score.
- Không trả hidden row ID/index/status/visibility, input/expected/actual output, raw metrics hoặc diagnostics liên quan qua REST, WS, history, logs/exports public, kể cả legacy all AC. Public rows chỉ khi xác minh visibility an toàn từ snapshot/legacy evidence; thiếu evidence => redact/fail closed. Aggregate safe progress/verdict theo BE-1.3.3/1.3.5; không suy diễn chi tiết hidden từ error message hoặc per-task event. Bounded safe compile/Interactive diagnostics, transcript có retention/gap, không hứa đầy đủ. Không cấp S3 keys hoặc internal worker/lease data cho browser.
8. Case matrix
Case	Parent	Checker / Build	Official outcome	Progress delta
Build CE	COMPLETED nếu settled; cancellation/interruption theo baseline	CE, no Checker	FINAL CE nếu CE commit thắng gate	+1 attempt
Build-specific timeout/infra	SYSTEM_ERROR nếu settled, INTERRUPTED nếu unresolved, theo baseline	No Checker	INCOMPLETE, distinct cause	0
Interactive RE/INTERRUPTED + Checker AC	Theo lifecycle/settlement	COMPLETED/AC	FINAL ACCEPTED	+1, solved
Interactive COMPLETED + Checker WA	Theo lifecycle	COMPLETED/WA	FINAL WA	+1, không xóa solved
Checker final trước Interactive	Có thể RUNNING	Final aggregate	Commit/notify ngay	Theo adjudication
Mixed valid + SYSTEM_ERROR	Theo baseline	COMPLETED_WITH_SYSTEM_ERRORS	INCOMPLETE	0
All SYSTEM_ERROR/fatal trust failure	Theo baseline	FAILED	INCOMPLETE	0
Stop/deadline trước Checker final/CE commit	STOPPING rồi terminal theo settlement	Cancel remaining work	INCOMPLETE, stable cancel cause	0
Stop sau Checker final/CE commit	Theo baseline	Preserve committed outcome	Preserve FINAL	Theo verdict một lần
Parent INTERRUPTED sau official commit	INTERRUPTED	Preserve outcome	Không thay verdict	Không apply lại
Duplicate result/projection, out-of-order AC	Không đổi	Dedupe/CAS	Immutable disposition	One effect, min/max accepted order
Trial zero public	Theo Interactive/settlement	COMPLETED/NOT_EVALUATED	N/A	0
Full mixed valid	Theo lifecycle	COMPLETED / highest precedence	FINAL exact verdict	+1


9. Acceptance criteria và handoff
- One Submission/accepted Submit; none Playground/Trial. Full verdict precedence đúng mọi permutation; zero case không AC; CE xử lý trước Checker; incomplete không thành WA/partial score.
- Checker/CE final commit serialize với Stop; cả khi all tasks committed nhưng chưa aggregate, Stop thắng => incomplete. Parent/Interactive/late cleanup/projection failure không ghi đè official result; logical closure không chờ runtime settlement vô hạn.
- Duplicate events, crash trước/sau projection commit, schema reproject, concurrent/out-of-order submissions không double count; earliest solvedAt/latest ACCEPTED đúng stable order. Counter aggregation bounded theo K.
- Accuracy loại incomplete/pending; denominator zero rõ ràng; legacy ranking giữ tie-break cũ. Cutover không trộn metric semantics hoặc mất history/solved progress.
- History/REST/WS rich fields phản ánh authority khi legacy lag; không lộ hidden data kể cả legacy all AC; public fallback không giả verdict.
BE-1.3.7 đặc tả Prisma models/enums/indexes, projection markers/constraints, counter storage, retention, legacy adapters, derived metric reconciliation, feature flags, migration/rollback và rollout/test plan. Xác minh repository field types/units/roadmap relations trước implementation. Chưa sửa code/schema/database hoặc chạy tests.

Approval: Người dùng đã phê duyệt BE-1.3.6 làm APPROVED — DESIGN BASELINE, bao gồm OLE precedence, accuracy/attemptCount semantics, latest ACCEPTED metadata, legacy fallback và giữ leaderboard tie-break. Chưa triển khai code/schema/migration.
