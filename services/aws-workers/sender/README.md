# Notification Sender

The Lambda consumes the notification jobs queue, matches each job to its durable
backend envelope, and claims the attempt before requesting a provider send. It
stores the outcome through the internal API before publishing it to the shared
Results queue. When SQS delivery retries, a cached outcome is republished
unchanged. A backend `NO_OP` completes the job. A busy claim or a failed result
write or publication is returned to the event source mapping for retry.

## Build and configure

Run from the repository root.

```sh
python services/aws-workers/build.py --worker sender
```

The build writes `services/aws-workers/.build/sender.zip`. Deploy with Python
3.12 on x86_64, handler `handler.lambda_handler`, and a 30-second timeout. Configure
the notification jobs event source mapping with a batch size of 1 and enable
`ReportBatchItemFailures`. An existing function configured for a stub handler
needs the handler setting updated when this ZIP is deployed.

| Setting                                                                         | Value                                                                                                             |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `AWS_REGION`                                                                    | Lambda runtime Region.                                                                                            |
| `APPLICATION_RESULTS_QUEUE_URL`                                                 | Shared Results queue URL for the same environment.                                                                |
| `INTERNAL_API_BASE_URL`                                                         | Reachable HTTPS backend URL ending in `/api/v1`.                                                                  |
| `INTERNAL_SERVICE_TOKEN`                                                        | Internal API token with at least 32 characters.                                                                   |
| `APP_ENV`                                                                       | `dev`, `staging`, or `production`. The worker checks the matching `[ArgusAI][ENV]` prefix before a provider call. |
| `SENDER_DRY_RUN`                                                                | Defaults to `true`. Set to `false` for a deployment authorized for real sends by the backend.                     |
| `SNS_TOPIC_ARN`                                                                 | Exact email topic authorized by the backend.                                                                      |
| `CONNECT_INSTANCE_ID`, `CONNECT_CONTACT_FLOW_ID`, `CONNECT_SOURCE_PHONE_NUMBER` | Required for real Connect calls. Values must match the claim. The source phone number uses E.164 format.          |

SNS SMS uses the E.164 destination issued by the backend. Connect provides the
backend message as the `message` contact attribute and uses the notification ID
as the Connect client token. Configure the contact flow to consume that attribute.

The SNS and Connect clients use one SDK attempt. A request that might have
reached the provider without a confirmed response produces an `UNCERTAIN`
outcome. If the process lost its result before persisting it, the backend claim
fence governs a subsequent job delivery. `PROVIDER_ACCEPTED` means the provider
accepted the request. Confirming delivery or acknowledgement is a separate action.

## US-27 giai đoạn 1 trên Staging

CameraAI giữ mã kênh nội bộ `CONNECT_CALL` cho cuộc gọi khẩn cấp. Chọn eVoice
trên cả orchestrator và Sender bằng cấu hình dưới đây. Khi hai bên cấu hình khác
nhau, luồng không chuyển sang một nhà cung cấp khác để gọi lại.

| Cấu hình                              | Nơi đặt                | Giá trị                                                |
| ------------------------------------- | ---------------------- | ------------------------------------------------------ |
| `APP_ENV`                             | Orchestrator và Sender | `staging`                                              |
| `NOTIFICATION_VOICE_PROVIDER`         | Orchestrator và Sender | `evoice`                                               |
| `EVOICE_TEMPLATE_ID`                  | Orchestrator và Sender | Mã mẫu thoại thuộc tài khoản eVoice Staging            |
| `EVOICE_TEST_PHONE`                   | Orchestrator và Sender | Một số di động thử dạng `+84`, đã đồng ý nhận cuộc gọi |
| `EVOICE_API_KEY`, `EVOICE_SECRET_KEY` | Sender Lambda          | Khóa riêng của tài khoản eVoice Staging                |
| `EVOICE_HTTP_TIMEOUT_SECONDS`         | Sender Lambda          | Từ 1 đến 4 giây, mặc định 4 giây                       |

Sender sử dụng Region của release Staging, hiện là `ap-southeast-1`. Lambda cần
kết nối HTTPS ra `voiceapi.esms.vn` và dùng cùng cơ chế claim nội bộ, SQS job
và Results Queue hiện có. eVoice xác thực bằng khóa riêng, luồng này không cần
thêm IAM action. Giai đoạn 1 không cần migration. Khi đổi nhà cung cấp hoặc
quay lại phiên bản trước, tạm dừng gửi cuộc gọi, đối chiếu các job chưa rõ kết quả
rồi đồng bộ cấu hình hai bên trước khi bật lại.

Chuẩn bị mẫu thoại tiếng Việt với ba biến theo thứ tự loại sự kiện, vị trí,
thời điểm xảy ra theo giờ Việt Nam. Ví dụ mẫu cho kịch bản thử có thể đọc
“Đây là cảnh báo thử nghiệm CameraAI. Phát hiện [loại sự kiện] tại [vị trí] lúc
[thời điểm]. Vui lòng kiểm tra.” Xác minh mẫu và số thử bằng tài khoản eVoice
trước khi bật gửi thật. Tài liệu provider mô tả
[`MakeCallTemplate_V2` và `GetSendStatus`](https://esms.vn/SMSApi/ApiDetail).

1. Dùng hỗ trợ viên và dữ liệu sự kiện thử trên Staging. Đặt số thử làm liên hệ
   khẩn cấp ưu tiên đầu tiên, xác minh và bật liên hệ, rồi khai báo route
   `CONNECT_CALL` cho đúng chủ thiết bị, liên hệ và số đó. Đặt `topic_arn` của
   route bằng `NULL`. Sender dùng mẫu cấu hình sẵn, chỉ gọi số được cấp quyền
   trong claim và trùng khớp với cấu hình Staging.
2. Triển khai orchestrator và ZIP Sender, chạy thử luồng với dry-run trước.
   Giữ giới hạn gửi và thời gian chờ hiện tại. Khi có tài khoản, đầu số, mẫu và
   số thử hợp lệ, dành một đợt nghiệm thu riêng, bật gửi thật ở hai bên và kiểm
   tra mỗi đường vào `ESCALATED` gồm hết hạn chờ và người dùng chọn cần giúp đỡ.
   Tạo sự kiện thử mới sau khi bật gọi thật vì thông báo dry-run đã kết thúc.
   Không gọi quá sáu lượt trong đợt nghiệm thu giai đoạn 1 theo kế hoạch.
3. Sau khi eVoice chấp nhận yêu cầu, đối chiếu
   `notifications.provider_message_id` với cuộc gọi trên thiết bị. Để lưu bằng
   chứng trạng thái, chạy lệnh đọc bên dưới bằng môi trường có khóa eVoice,
   điền mã cuộc gọi lấy từ notification. `SENT` là đã gửi yêu cầu. Kết quả
   `ANSWERED` xác nhận bắt máy. `NOT_ANSWERED_OR_FAILED` phản ánh trạng thái
   gộp của provider và cần đối chiếu trên điện thoại để phân biệt.
4. Gửi lại cùng job thử và kiểm tra chỉ có một cuộc gọi trên eVoice. Nếu kết quả
   gửi không rõ, lưu `UNCERTAIN` và đối chiếu nhật ký provider trước khi
   cân nhắc tạo một yêu cầu mới. Sau đợt thử, tắt gửi thật cho môi trường thử
   hoặc khôi phục cấu hình đã lưu từ trước đợt thử.

```powershell
python services/aws-workers/sender/evoice.py <provider-id>
```

Lệnh chỉ tra cứu cuộc gọi và in JSON để lưu cùng bằng chứng nghiệm thu. Giai
đoạn 1 lưu mã cuộc gọi và trạng thái gửi trong CameraAI. Việc xác nhận bằng phím
và nhận callback tự động thuộc giai đoạn 2. Gọi đồng thời thuộc giai đoạn 3.

Khi bàn giao kết quả Staging, ghi release ID, commit SHA và Lambda version, cùng
event ID, notification ID, mã eVoice, thời điểm gọi và trạng thái thiết bị nhận.
Đối chiếu cước của lượt thử theo tài khoản eVoice và che số điện thoại trong bằng
chứng chia sẻ. Xem [quy trình bàn giao cloud](../../../docs/conventions/DEV_STAGING_PRODUCTION.md#4-mẫu-bàn-giao-trong-pr-và-kiểm-tra-phát-hành).

## Verify locally

Use a Python 3.12 virtual environment.

```sh
python -m pip install -r services/aws-workers/sender/requirements.txt coverage
python services/aws-workers/verify_sender.py
```

The gate requires both metrics to exceed 90% and writes the split counts to
`services/aws-workers/.build/sender-coverage.json`. The unit
tests stub the internal API and AWS clients.
