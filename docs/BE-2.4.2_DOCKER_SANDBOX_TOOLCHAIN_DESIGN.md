BE-2.4.2 — Docker Sandbox & Extensible Toolchain Design
Trạng thái: APPROVED — DESIGN BASELINE / CONTROLLED IMPLEMENTATION. Thiết kế được chấp thuận để triển khai có kiểm soát theo các milestone BE-2.4.2.1–BE-2.4.2.4. Việc phê duyệt này không đồng nghĩa production security verification hoặc production rollout đã được thông qua.

Phạm vi: Toolchain Registry, language-specific Build Strategy, generic Docker Sandbox và artifact handoff tạm. Kế thừa BE-1.3.2 Artifact Protocol và BE-2.4.1 Build Executor Core. Không đổi gRPC/protobuf, Prisma, S3 protocol, retry, Parent finalization, quota settlement hoặc Legacy Coordinator.
1. Hiện trạng đã khảo sát
Chữ ký hiện tại:
type BuildSandbox interface {
    RunBuild(context.Context, Input) SandboxResult
}
Input chứa attempt/execution/job ID, generation, language, profile, policy version, deadline, time/memory/output limits, artifact platform/ABI/digests, source và source SHA-256. SandboxResult chứa process TerminationEvidence, stdout/stderr ProcessOutput, CompilerRejected và mã lỗi cấu hình/hạ tầng. BuildResult mang attempt, disposition, failure kind/code, diagnostics và process evidence.

Tìm kiếm toàn bộ sandbox/worker cho thấy BuildSandbox chỉ được khai báo tại internal/build/executor.go; không có implementation hoặc production constructor. BuildExecutor được gọi trong test với fakeSandbox; Docker chưa được inject. worker-control chỉ đăng ký, heartbeat và drain. fake-build-worker chỉ kiểm tra claim/lease/fetch, không thực thi source. cmd/worker là Legacy Coordinator riêng.

Các test hiện có nằm trong internal/build/input_test.go, executor_test.go, supervisor_test.go. ProcessSupervisor giám sát process group cục bộ đáng tin cậy; nó không chứng minh Docker container đã dừng hoặc tài nguyên daemon đã được dọn.
2. Tương thích interface và thay đổi nhỏ nhất
Giữ nguyên chữ ký BuildSandbox.RunBuild(context.Context, Input) SandboxResult; không thêm method theo ngôn ngữ. Interface hiện thiếu executable/args, environment, working directory, mounts, CPU/PID/disk policy, runtime identity, container cleanup evidence và artifact handle.

Các giá trị này không nên thêm vào tham số tùy ý của Docker adapter. Đề xuất mở rộng DTO nội bộ theo hướng additive:
- Input thêm Plan BuildPlan đã được Strategy tạo từ Registry tin cậy.
- SandboxResult thêm ContainerEvidence và StagedArtifact (opaque handle + metadata).
- BuildResult truyền tiếp container evidence và staged artifact cho caller.
Chữ ký interface và quy tắc RunBuild(ctx, Input) được giữ nguyên. Phần mở rộng DTO nội bộ nêu trên đã được chấp thuận cho controlled implementation. Implementation/fake hiện tại có thể trả zero-value cho field mới khi chưa sử dụng. Các struct hiện được khởi tạo bằng keyed literals trong repository; package internal giới hạn phạm vi consumer. Không đổi protobuf, gRPC hoặc Artifact Protocol.

TerminationEvidence tiếp tục mô tả process supervision. ContainerEvidence riêng phải ghi runtime identity, container created/started/stopped/removed, scratch release và cleanup error. Chỉ xác nhận container termination khi Docker inspect chứng minh container không còn chạy; chỉ xác nhận cleanup khi các tài nguyên thuộc adapter đã được dọn hoặc có evidence tương ứng. Worker không tự đặt Runtime Settlement thành SETTLED.
2.1. Các quyết định đã chốt
1. Giữ nguyên BuildSandbox.RunBuild(context.Context, Input) SandboxResult; không tạo interface riêng cho từng ngôn ngữ.
2. Chấp thuận mở rộng Go DTO nội bộ: Input.Plan, SandboxResult.ContainerEvidence, SandboxResult.StagedArtifact và các trường truyền tiếp tương ứng trong BuildResult.
3. BuildPlan chỉ được tạo bởi Build Executor từ Toolchain Registry và Strategy đã đăng ký. Không nhận Docker image, executable, argv, host path, environment hoặc security options tùy ý từ request/nguồn không tin cậy.
4. Docker Adapter là generic; không chứa logic riêng cho C++, Python, Java, Rust hoặc Go.
5. Adapter không triển khai retry, settlement, Parent finalization, quota release hoặc S3 upload.
6. Chưa có production host/digest thì không được giả lập bằng giá trị giả; profile thiếu digest hợp lệ phải fail closed.
3. Kiến trúc
Backend immutable Build input
        |
        v
BuildExecutor Core --validate identity/source/deadline/policy--+
        |                                                    |
        v                                                    v
Toolchain Registry --> Build Strategy --> immutable BuildPlan
                                             |
                                             v
                                  BuildSandbox interface
                                             |
                                             v
                                  Generic Docker Adapter
                                   |               |
                             isolated container   bounded staging
                                   |               |
                                   +---- result ---+
                                             |
                                             v
                               BE-2.4.3 Artifact uploader
Build Executor Core xác minh immutable input, attempt/generation, digest source, deadline và giới hạn. Nó điều phối registry/strategy/sandbox, tổng hợp kết quả và ánh xạ failure taxonomy chung. Không chứa compiler command hoặc Docker option theo ngôn ngữ.

Toolchain Registry chỉ trả profile đã duyệt. Key: language + profile + platform + toolchainVersion; trong baseline hiện tại profile version hóa GCC 14/Python 3.12, còn image digest là định danh bất biến được kiểm tra khớp immutable input. Registry là nguồn duy nhất cho image repository/reference, digest, runtime metadata và resource policy. Không nhận image, argv, environment hay security option tùy ý từ request.

Build Strategy chuyển source và profile thành BuildPlan khai báo; không gọi Docker, shell host hoặc bỏ qua BuildSandbox. BuildPlan được tạo nội bộ từ Registry profile đã duyệt, được validate và đóng băng trước khi gọi adapter. Không có trường nào trong request được phép ghi đè executable, argv, environment, mount, image hoặc security policy. Adapter nhận plan chung, thi hành đúng plan và không có nhánh C++/Python.
4. Toolchain Registry và BuildPlan
Profile bất biến sau phê duyệt cần chứa tối thiểu:
Nhóm	Nội dung
Identity	language/version, profile, linux/amd64, toolchain version và profile revision.
Image	registry reference tin cậy, immutable SHA-256 digest, compiler/runtime version. Digest input phải khớp Registry; tag không thay thế digest.
Source	format single-file, canonical filename, input mapping. Không chấp nhận user path.
Strategy	stable strategy ID, approved executable/argv, controlled environment allowlist, working directory và expected exit semantics.
Output	artifact type, allowlisted output paths/layout, platform, architecture, ABI, runtime requirements, maximum bytes.
Resources	wall timeout, CPU quota và cumulative CPU budget, memory/swap, PID, disk/scratch, stdout/stderr. Các giá trị configurable; giới hạn request không được vượt host policy.


BuildPlan là snapshot bất biến, đã validate, không chứa shell string. Adapter truyền executable và từng argument riêng. C++ strategy hiện tại dùng canonical main.cpp và GCC 14 compile. Python strategy dùng canonical main.py, syntax validation không thực thi source và khai báo source artifact. Các argv chính xác được đóng băng trong profile/test; không hardcode trong Docker adapter.

Java/JDK, Rust/Cargo và Go/module bundles là profile/strategy tương lai. BE-2.4.2 không triển khai chúng. Input hiện chỉ hỗ trợ một source string; multi-file project, Cargo project và Go module bundle cần một source-input extension riêng, không suy diễn hoặc giải nén path do user chỉ định.
5. Generic artifact handoff
BE-1.3.2 vẫn quy định S3 riêng tư là canonical Artifact Store, object/manifest immutable theo attempt, SHA-256 và manifest-last. BE-2.4.2 không upload S3 hay sửa protocol đó.

Docker adapter chỉ thu đúng các output path đã khai trong BuildPlan, kiểm tra file type/size, tính SHA-256 và đưa bytes vào bounded private staging. StagedArtifact là opaque reader/handle, kèm type, size, digest, target platform, architecture, ABI/toolchain metadata và runtime requirements; không lộ host path ra API/log.

Caller nhận ownership của handle và chịu trách nhiệm Close/cleanup sau khi uploader BE-2.4.3 xác nhận đã tiêu thụ. Nếu upload thất bại, bị hủy hoặc caller không nhận được kết quả, staging phải được dọn theo lifecycle có giới hạn. Worker restart không được làm staging tồn tại vô thời hạn: cần owner identity, creation time, bounded TTL và một orphan-cleanup path trong phạm vi staging. Cleanup chỉ xóa object thuộc namespace/owner của Build Worker này; không xóa artifact đã được uploader xác nhận.

Workspace container và artifact staging là hai tài nguyên khác nhau: container/scratch chỉ được thu hồi sau khi artifact được copy an toàn ra staging; staging có hạn mức riêng và lifecycle hữu hạn. Local staging chỉ là tạm thời, không phải durable authority hay artifact store.
6. Docker Sandbox và bảo mật
Chọn Docker CLI đã có trong docker:29-cli, gọi bằng executable/argv cố định, không qua shell và không dùng user input để tạo lệnh. Đóng gói việc gọi Docker trong một runner có thể fake ở unit tests. Không thêm Go dependency ở thiết kế này. Docker CLI process được ProcessSupervisor giám sát; container phải có evidence lifecycle riêng.

Container policy bắt buộc: non-root; root filesystem read-only; không privileged; network none; cap-drop ALL; no-new-privileges; seccomp mặc định hoặc profile được duyệt; AppArmor khi host hỗ trợ và yêu cầu deployment; cgroup CPU/memory/swap/PID; wall timeout; bounded stdout/stderr; không Docker socket, credentials hay unrestricted host mounts bên trong container.

Disk là blocker hạ tầng chưa được xác minh. tmpfs size chỉ đặt giới hạn vùng RAM-backed, không chứng minh disk quota riêng. Chọn một scratch filesystem/volume có quota thật theo attempt (đề xuất Linux host với XFS project quota hoặc backend quota tương đương đã kiểm chứng), mount duy nhất thư mục attempt do worker tạo vào container; không mount thư mục host rộng. Cấu hình Docker log rotation/bound cũng phải có vì log daemon nằm ngoài writable layer container. Không tuyên bố disk isolation thành công cho đến khi Docker Engine, filesystem/quota và cách dọn đã test trên host đích.

Docker socket hiện được mount vào trusted sandbox-worker trong Compose local; socket không được truyền tiếp vào sandbox code. Production yêu cầu Build Worker chạy trên compute Linux chuyên dụng, Docker daemon do host/operator quản lý, không colocate dữ liệu ứng dụng quan trọng. Quyền socket là ranh giới host đặc quyền; Compose local không xác minh mô hình production.

Disk quota chỉ được coi là enforced khi mọi vùng writable có thể tiêu thụ dung lượng đều được giới hạn hoặc bị vô hiệu hóa: workspace, /tmp, /dev/shm, home, writable layer, artifact staging và Docker/container logs. XFS project quota hoặc backend quota tương đương phải được kiểm chứng trên host đích; tmpfs size không thay thế disk quota. Không được mount host path rộng hoặc để container truy cập Docker socket, host credentials hay dữ liệu ứng dụng.
7. Runtime identity và cleanup
Runtime identity lấy từ durable claim: build:<buildAttemptId>:<generation>. Adapter tạo tên và labels ổn định từ identity, attempt ID và generation. Identity là idempotency key cho container lifecycle. docker create conflict không được tự sinh tên khác: inspect labels/config/image digest, profile revision và generation; nếu mọi identity/evidence khớp thì reconcile trạng thái container hiện hữu, nếu không khớp hoặc không xác minh được thì fail closed. Claim replay không tạo container thứ hai. Không retry hoặc release reservation tại adapter.

CPU quota là ceiling/rate theo CFS; nó không giới hạn tổng CPU time. BuildPlan giữ riêng quota và cumulative CPU-time budget. Trusted supervisor theo dõi cumulative cgroup usage và dừng attempt khi vượt budget; nếu host không cung cấp metric tin cậy thì không được báo resource enforcement thành công. Wall timeout độc lập với CPU time.

Cancel/timeout: gửi stop rồi kill theo policy, inspect cho đến khi container được xác nhận dừng, lấy output cuối có giới hạn, remove container, xác minh scratch/log cleanup. Docker daemon unavailable hoặc trạng thái không rõ tạo ContainerEvidence chưa xác minh; không báo settled, không giải phóng capacity/reservation và không cho retry. Runtime settlement persistence/reconciliation thuộc các giai đoạn sau.
8. Failure classification
Điều kiện	Classification
Strategy xác định compiler/syntax checker từ chối source sau exit đáng tin cậy	COMPILE_ERROR
Build wall timeout	BUILD_TIMEOUT
Docker daemon lỗi, create/start lỗi hạ tầng, OOM/PID exhaustion, output overflow, termination/cleanup không xác minh	SYSTEM_ERROR + failure code cụ thể
Profile/image/digest/argv/resource config không được Registry cho phép hoặc không khớp	CONFIGURATION_ERROR
User/Parent cancellation	Disposition cancellation; không tự đổi thành Build failure hoặc settlement


Image không có hoặc pull thất bại: digest/config mismatch là CONFIGURATION_ERROR; lỗi registry/daemon tạm thời là SYSTEM_ERROR. Không pull mutable tag lúc chạy. Chỉ Strategy được phân biệt compile rejection; Docker adapter trả process exit/output/evidence chung, không biết ngôn ngữ.
9. Kiểm thử và acceptance
- Unit: Registry resolution/version/digest, BuildPlan/path/argv validation, C++/Python Strategy, language/profile không hỗ trợ, failure mapping, artifact metadata/checksum/size, identity replay.
- Docker integration: C++ build, Python syntax/artifact, compile rejection, timeout/cancel, output overflow, OOM/PID, digest mismatch, daemon unavailable, duplicate identity, concurrent attempts, inspect/remove/scratch cleanup, worker shutdown.
- Security: non-root, network off, read-only filesystem, writable scratch quota, no socket/host secret, no privileged/container capabilities, seccomp/AppArmor applicability, CPU quota và cumulative CPU budget riêng.
- Docker tests phải báo SKIP riêng khi daemon không khả dụng; không tính skip là PASS. Unit tests dùng fake Docker runner và không chạy source tùy ý trên host. Integration/security chạy trên Linux Docker host đúng storage/cgroup profile.
Acceptance: một generic adapter dùng cho mọi Strategy; registry chỉ nhận immutable approved profile/digest; output C++/Python đi qua cùng bounded artifact handoff; cancellation/cleanup evidence phân biệt process CLI, container và scratch; không báo settlement/release từ worker adapter; các test integration/security chứng minh isolation trên target host.
10. Kế hoạch file implementation
- sandbox/worker/internal/build/input.go: thêm BuildPlan/profile-bound validated input; giữ source identity/digest validation.
- sandbox/worker/internal/build/executor.go: inject Registry, Strategy resolver và BuildSandbox; giữ chữ ký RunBuild(context.Context, Input) SandboxResult; truyền artifact/evidence về caller.
- sandbox/worker/internal/build/toolchain_registry.go (mới): trusted immutable profile lookup/validation.
- sandbox/worker/internal/build/strategy.go (mới): Strategy interface, BuildPlan và initial C++/Python implementations.
- sandbox/worker/internal/build/docker_sandbox.go (mới): generic Docker create/run/attach/inspect/stop/remove và bounded transfer.
- sandbox/worker/internal/build/artifact.go (mới): opaque staging handle/metadata/cleanup ownership.
- sandbox/worker/internal/build/*_test.go: unit/fake Docker tests; Docker integration/security tests opt-in và riêng Linux.
- sandbox/worker/cmd/build-worker/main.go (mới, composition root only): inject dependencies after existing durable claim/fetch; không đặt Build execution trong Legacy Coordinator hoặc registration-only control loop. Claim/dispatch lifecycle cần tích hợp theo milestone riêng, không tái triển khai tại đây.
- sandbox/build-images/Dockerfile.cpp, Dockerfile.python (mới): build toolchain images tách biệt Legacy images; digest cụ thể chỉ pin sau xác minh target architecture.
- sandbox/worker/Dockerfile và deployment Compose chỉ sửa nếu cần đóng gói adapter/config/image provisioning; không đổi hành vi Legacy hoặc bật feature flags.
11. Điều kiện triển khai và giới hạn phê duyệt
Các quyết định kiến trúc đã được chốt; những mục dưới đây là điều kiện kỹ thuật/production verification, không còn là blocker để bắt đầu phần implementation độc lập:
1. Linux host/Docker daemon: hiện chưa có host đích để xác minh cgroup, seccomp/AppArmor, filesystem quota, log bounds, container cleanup và socket boundary. Unit tests/fake runner có thể triển khai trước; Docker integration/security tests phải chạy trên Linux host phù hợp. Test bị SKIP vì daemon không khả dụng không được tính là PASS.
2. Go DTO: phần mở rộng Input.Plan, SandboxResult/`BuildResult` với ContainerEvidence và StagedArtifact đã được chấp thuận. Giữ nguyên method signature; không đổi protobuf, gRPC hoặc Artifact Protocol.
3. Toolchain image digest: chưa có production repository/digest được xác minh. Không điền digest giả hoặc dùng mutable tag. Profile chỉ được resolve để thực thi khi image reference và SHA-256 digest đã được cấu hình/allowlist hợp lệ; nếu thiếu hoặc mismatch phải fail closed.
4. Build composition root: hiện chưa có production Build composition root. Tạo entrypoint riêng khi đến phần tích hợp runtime; không đưa Build execution vào Legacy Coordinator hoặc registration-only control loop. Claim/dispatch wiring không được tái triển khai trong BE-2.4.2.1.
5. Disk quota: chưa xác minh được filesystem quota thực tế trên host đích. Không tuyên bố disk isolation/security acceptance PASS trước khi kiểm chứng tất cả writable storage và Docker logs.
12. Implementation sequence và acceptance gates
BE-2.4.2.1 — Toolchain Registry & Build Strategy
- Thêm immutable profile model/registry và validation key language + profile + platform + toolchainVersion.
- Thêm Strategy interface và C++ GCC 14/Python 3.12 strategy tạo BuildPlan.
- BuildPlan chỉ được tạo nội bộ; argv là mảng argument, không phải shell command string.
- Không triển khai Docker Adapter, S3 uploader, retry, settlement hoặc worker claim/dispatch.
- Acceptance: unit tests cho profile resolution, digest validation, unsupported profile, BuildPlan validation, strategy mapping và failure/configuration paths; go test, go test -race, go vet và gofmt trong phạm vi package đạt.
BE-2.4.2.2 — Generic Docker Sandbox Adapter
- Triển khai adapter chung cho mọi Strategy; Docker runner có thể fake trong unit tests.
- Thực thi container identity idempotent, security policy, bounded output, cancellation, inspect/stop/kill/remove và cleanup evidence.
- Không báo cleanup/termination đã xác minh khi Docker daemon không xác nhận được trạng thái.
BE-2.4.2.3 — Artifact Staging
- Thu output theo allowlist, kiểm tra type/size, SHA-256 và ownership lifecycle.
- Staging bounded, private, có cleanup cho failure/cancel/restart; handoff cho BE-2.4.3 uploader.
BE-2.4.2.4 — Integration & Security Verification
- Chạy Docker integration/security tests trên Linux host có Docker Engine và filesystem quota thực.
- Xác minh non-root, read-only rootfs, network isolation, capabilities, seccomp/AppArmor, cgroup, PID, disk, logs, concurrent builds và worker shutdown.
- Không có production approval nếu host/storage/digest chưa được xác minh.
13. Approval record
BE-2.4.2 DESIGN — APPROVED FOR CONTROLLED IMPLEMENTATION.

Đã chốt: generic Docker Adapter; Toolchain Registry; Strategy theo ngôn ngữ; giữ nguyên BuildSandbox.RunBuild(context.Context, Input) SandboxResult; chấp thuận DTO extension nội bộ; container identity theo attempt/generation; BuildPlan chỉ sinh từ trusted Registry; staging artifact có ownership/cleanup; adapter không làm retry, settlement, Parent finalization, quota release hoặc S3 upload.

Chưa phê duyệt: production rollout, production Docker security, production disk quota, production image digest và bật canonical execution. Các feature flag tiếp tục OFF cho đến khi các acceptance gates tương ứng được kiểm chứng.

BE-1.3.2 protocol, BE-2.4.1 source và các thay đổi working tree có sẵn phải được giữ nguyên.