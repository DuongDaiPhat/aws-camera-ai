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

## US-27 trên Staging

CameraAI giữ mã kênh nội bộ `CONNECT_CALL` cho cuộc gọi khẩn cấp. Chọn eVoice
trên cả orchestrator và Sender bằng cấu hình dưới đây. Khi hai bên cấu hình khác
nhau, luồng không chuyển sang một nhà cung cấp khác để gọi lại.

| Cấu hình                                                  | Nơi đặt                | Giá trị                                                                            |
| --------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------- |
| `APP_ENV`                                                 | Orchestrator và Sender | `staging`                                                                          |
| `NOTIFICATION_VOICE_PROVIDER`                             | Orchestrator và Sender | `evoice`                                                                           |
| `EVOICE_TEMPLATE_ID`                                      | Orchestrator và Sender | Mã mẫu thoại thuộc tài khoản eVoice Staging                                        |
| `ESMS_OTP_ENABLED`                                        | Orchestrator           | `true` để bật gửi OTP thật qua eSMS, mặc định `false`                              |
| `ESMS_OTP_API_KEY`, `ESMS_OTP_SECRET_KEY`                 | Orchestrator           | Khóa SMS eSMS, dùng khóa eVoice cùng tài khoản nếu bỏ trống                        |
| `ESMS_OTP_BRANDNAME`, `ESMS_OTP_TEMPLATE`                 | Orchestrator           | Brandname và nội dung đã được nhà cung cấp duyệt, một placeholder `{OTP}`          |
| `PHONE_OTP_HMAC_SECRET`, `PHONE_OTP_DAILY_CAP`            | Orchestrator           | Khóa bí mật tối thiểu 32 ký tự và ngân sách SMS OTP trong 24 giờ (mặc định 30)     |
| `EVOICE_API_KEY`, `EVOICE_SECRET_KEY`                     | Orchestrator và Sender | Khóa riêng cùng tài khoản eVoice Staging                                           |
| `EVOICE_HTTP_TIMEOUT_SECONDS`                             | Orchestrator và Sender | Từ 1 đến 4 giây, mặc định 4 giây                                                   |
| `EVOICE_CALLBACK_URL`                                     | Sender Lambda          | URL HTTPS công khai của Staging kết thúc bằng `/api/v1/webhooks/evoice` (tùy chọn) |
| `EVOICE_RESULT_POLL_SECONDS`, `EVOICE_RESULT_TTL_SECONDS` | Orchestrator           | Chu kỳ tra cứu, mặc định 10 giây, và hạn theo dõi, mặc định 180 giây               |

Sender sử dụng Region của release Staging, hiện là `ap-southeast-1`. Lambda cần
kết nối HTTPS ra `voiceapi.esms.vn` và dùng cùng cơ chế claim nội bộ, SQS job
và Results Queue hiện có. eVoice xác thực bằng khóa riêng, luồng này không cần
thêm IAM action. Cần chạy migration `0031_evoice_call_results.sql` và
`0032_evoice_personal_recipients.sql`, `0033_phone_alert_otp.sql` trước khi
triển khai orchestrator mới. Khi đổi nhà cung cấp hoặc
quay lại phiên bản trước, tạm dừng gửi cuộc gọi, đối chiếu các job chưa rõ kết quả
rồi đồng bộ cấu hình hai bên trước khi bật lại.

Chuẩn bị mẫu thoại tiếng Việt với ba biến theo thứ tự loại sự kiện, vị trí,
thời điểm xảy ra theo giờ Việt Nam. Ví dụ mẫu cho kịch bản thử có thể đọc
“Đây là cảnh báo thử nghiệm CameraAI. Phát hiện [loại sự kiện] tại [vị trí] lúc
[thời điểm]. Vui lòng bấm phím 1 để xác nhận tiếp nhận.” Cấu hình mẫu tương tác
để eVoice trả phím bấm qua API tra cứu, tắt tự gọi lại trong mẫu. Xác minh mẫu và số thử bằng tài khoản eVoice
trước khi bật gửi thật. Tài liệu provider mô tả
[`MakeCallTemplate_V2` và `GetSendStatus`](https://esms.vn/SMSApi/ApiDetail).

SMS xác minh số điện thoại dùng API POST của [eSMS SMS OTP/CSKH](https://developers.esms.vn/esms-api/ham-gui-tin/tin-nhan-sms-otp-cskh).
Đăng ký Brandname và nội dung SMS không dấu có đúng một `{OTP}` với eSMS trước khi bật `ESMS_OTP_ENABLED`.
Tạo khóa HMAC ngẫu nhiên cho `PHONE_OTP_HMAC_SECRET` và giữ trong secret của Orchestrator.
Mã có 6 chữ số, dùng một lần trong 5 phút; cooldown gửi lại 60 giây, tối đa 5 lượt gửi và 5 lần nhập sai
theo tài khoản hoặc số trong 24 giờ. Ngân sách SMS toàn môi trường trong 24 giờ mặc định là 30 lượt.
Migration 0033 buộc các số điện thoại đã lưu trước đó xác minh OTP lại vì trạng thái cũ chưa chứng minh quyền sở hữu số.
Giữ `ESMS_OTP_ENABLED=false` trên môi trường chưa được phép gửi SMS thật.

1. Dùng các tài khoản thành viên cùng hộ và dữ liệu sự kiện thử trên Staging.
   Mỗi thành viên đăng nhập, mở Cài đặt > Kênh nhận cảnh báo cá nhân > Cuộc gọi và SMS,
   bật nhận cuộc gọi và lưu số của mình, bấm Gửi mã OTP và xác minh mã nhận qua SMS.
   Dùng tài khoản và số điện thoại có sự đồng ý trong đợt nghiệm thu. Các thành viên phải có quyền xem camera.
   Backend lấy tối đa ba số di động Việt Nam đã xác minh OTP từ `user_phone_alert_settings`,
   lọc trùng số và kiểm tra lại đăng ký khi claim. Không cần khai báo route hoặc danh sách số thử.
   Sender chỉ gọi số cá nhân được cấp quyền trong claim có xác thực của backend.
   Cấp ít nhất ba lượt thực thi Sender đồng thời và
   batch size 1 cho SQS mapping, xác nhận eVoice có ba kênh thoại.
2. Triển khai orchestrator và ZIP Sender, chạy thử luồng với dry-run trước.
   Giữ giới hạn gửi và thời gian chờ hiện tại. Khi có tài khoản, đầu số, mẫu và
   số thử hợp lệ, dành một đợt nghiệm thu riêng, bật gửi thật ở hai bên và kiểm
   tra mỗi đường vào `ESCALATED` gồm hết hạn chờ và người dùng chọn cần giúp đỡ.
   Tạo sự kiện thử mới sau khi bật gọi thật vì thông báo dry-run đã kết thúc.
   Bắt đầu bằng một số. Mở rộng tới ba số sau khi xác minh phím 1 trên cuộc gọi
   thật. Hạn mức đợt nghiệm thu tối đa 30 lượt, chi phí theo kế hoạch đã duyệt.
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

Lệnh chỉ tra cứu cuộc gọi và in JSON để lưu cùng bằng chứng nghiệm thu.
Orchestrator tự tra cứu trạng thái các cuộc eVoice được chấp nhận. Callback
chỉ là tín hiệu để tra cứu từ API có xác thực, không tự quyết định đóng sự kiện.
Dữ liệu kết quả nằm trong `evoice_call_results`. Phím 1 từ cuộc gọi hợp lệ
đóng sự kiện đang ESCALATED trong một giao dịch. Người xác nhận đầu tiên được
ghi vào confirmations và lịch sử cùng liên hệ khẩn cấp tương ứng.

Khi có nhiều liên hệ đủ điều kiện, ba job độc lập được tạo và phân phối qua SQS
trong cùng đợt, không chờ kết quả cuộc trước. Job chưa claim sẽ bị bỏ qua nếu
sự kiện đã đóng. Cuộc gọi đã được cấp quyền hoặc được eVoice nhận có thể tiếp tục
vì chưa xác minh API hủy cuộc gọi của provider. Nếu cả ba không xác nhận,
sự kiện vẫn ESCALATED. Số 114 chỉ được nhắc trong demo.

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
