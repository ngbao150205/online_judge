# Phát hành lên EKS theo yêu cầu

Quy trình này dành cho tài khoản AWS `711302834138`, vùng `ap-southeast-1`,
cluster `online-judge-eks-stage-d`. Nó chỉ chạy khi nhóm chủ động chọn một
commit trên `dev`. CI thông thường tiếp tục kiểm tra mọi PR và push lên `dev`.

## 1. Tạo image từ GitHub

Sau khi PR chứa workflow này được merge vào `dev`, mở GitHub → Actions →
**Publish AWS release images** → **Run workflow**, chọn `dev`. Workflow chạy
backend tests, frontend lint/build và worker tests, rồi dùng GitHub OIDC để
nhận quyền AWS tạm thời. Ba image được ghi vào ECR bằng tag bất biến
`sha-<commit SHA>`; digest xuất hiện trong phần Summary của run. Nó không gọi
EKS và không tạo EC2/RDS/ALB.

IAM role `online-judge-github-ecr-publisher` chỉ tin token GitHub của
`ngbao150205/online_judge` trên nhánh `dev`, và chỉ có quyền đẩy/đọc ba repo
ECR. Mẫu cấu hình được lưu riêng tại
`stage_d_rebuild/github-ecr-cd.yaml` trong bản sao trên Mac, vì Terraform
state và DB dump cũng chỉ nằm trên Mac. Không đặt AWS root key trong GitHub
Secrets. Nếu dự án dùng Google đăng nhập, đặt repository variable
`VITE_GOOGLE_CLIENT_ID` trước khi build frontend.

## 2. Triển khai commit đã phát hành

Chạy trên Mac đã đăng nhập profile `online-judge-new` và có context
`stage-d-711302834138`:

```sh
./ops/deploy-release.sh check <40-ky-tu-commit-SHA>
APPLY_RELEASE=YES ACK_DB_COMPATIBLE=YES ./ops/deploy-release.sh apply <40-ky-tu-commit-SHA>
```

Lệnh `check` chỉ đọc trạng thái AWS/Kubernetes và hiển thị image cũ/mới.
Lệnh `apply` cập nhật backend, chờ Ready, rồi frontend, chờ Ready và thử HTTPS
qua ALB hiện tại. ALB có thể cần vài chục giây để chuyển target sau khi Pod
Ready, nên script chờ tối đa khoảng 5 phút cho từng URL. Nếu bước nào lỗi,
script cố gắng đưa hai deployment về image
trước đó. Xem lại trạng thái Pod và health sau lỗi để chắc chắn rollback thành
công. Script **không chạy migration DB**; nếu commit đổi `backend/prisma`, phải
kiểm tra migration và khả năng tương thích trước khi đặt
`ACK_DB_COMPATIBLE=YES`.

Worker image cũng được phát hành theo commit nhưng **ASG worker chưa được cập
nhật bằng script này**. Thay worker yêu cầu kiểm tra queue đã rỗng, đổi digest
trong Terraform và làm instance refresh riêng để tránh cắt bài đang xử lý.

## Khi EKS đã xóa

Workflow trên GitHub vẫn có thể tạo image, nhưng lệnh triển khai sẽ báo cluster
chưa hoạt động. Dùng Terraform và `stage_d_rebuild/reopen.sh` trên Mac để dựng
EKS/RDS/ALB và khôi phục dữ liệu trước. CD không rút ngắn thời gian AWS tạo
cluster. ECR/SQS có thể giữ lại để lần sau còn image phát hành; chúng không giữ
EKS chạy nhưng có thể phát sinh phí lưu trữ/sử dụng.
