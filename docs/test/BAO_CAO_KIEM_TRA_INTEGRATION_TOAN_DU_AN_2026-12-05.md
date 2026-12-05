# Báo cáo kiểm tra integration toàn dự án CameraAI

- **Ngày báo cáo** 05/12/2026
- **Mốc đối chiếu** `origin/main` tại `a80570c`
- **Bản được kiểm tra** `fix/mobile-camera-ai-sensors` tại `9162b2b`, đã chứa `a80570c`

## 1. Kết luận

**Đã kiểm tra tích hợp backend trên local. Chưa đủ bằng chứng để nghiệm thu toàn dự án.** Integration Orchestrator có **163 ca đạt, 1 ca bỏ qua, 0 ca lỗi**. Ca bỏ qua là kiểm thử cháy với video thật. Kiểm tra API bổ sung trên PostgreSQL và Redis riêng có **62/62 lượt trả mã HTTP mong đợi**, cùng **4/4 xác nhận nội dung phản hồi**.

Ba vấn đề cần xử lý trước khi chốt nghiệm thu gồm độ lệch giữa OpenAPI và ứng dụng, phạm vi integration chạy trong CI, và các ca đi xuyên từ camera thật đến dashboard, thông báo và xác nhận trên cùng một bản Staging. Phép đo mở lạnh camera tại local lần lượt là **4,66 s, 4,48 s và 6,06 s**, vượt giới hạn **2 giây** trong kế hoạch audit camera.

Phạm vi báo cáo bao gồm các luồng của cả dự án từ tài khoản, quản trị, camera, AI, sự kiện đến thông báo và vận hành. Bộ test được chạy trên nhánh đã chứa `main`. Số liệu trong báo cáo thuộc các lượt kiểm tra trước khi soạn file này. [Backlog và tiêu chí dự án](../Roadmap_Backlog_UserStory_FR_CameraAI.md) · [CI của commit được kiểm tra](https://github.com/DuongDaiPhat/aws-camera-ai/actions/runs/47387593755)

## 2. Kết quả kiểm thử

| Nhóm kiểm thử            |                                      Kết quả | Phạm vi bằng chứng                                                                                            |
| ------------------------ | -------------------------------------------: | ------------------------------------------------------------------------------------------------------------- |
| Integration Orchestrator |                 **163 đạt, 1 bỏ qua, 0 lỗi** | 12 suite được phát hiện, sử dụng PostgreSQL 16 riêng và Testcontainers.                                       |
| API qua HTTP             | **62/62 mã HTTP**, **4/4 kiểm tra nội dung** | Admin, Caregiver và Viewer bằng JWT local. API chạy cùng PostgreSQL và Redis riêng, trong mạng Docker cô lập. |
| Orchestrator             |                                  **918/918** | 104 suite ngoài nhóm integration ở trên.                                                                      |
| Web                      |                                  **493/493** | 94 file kiểm thử logic và giao diện.                                                                          |
| AI service               |                                  **186/186** | Pytest local cho service Python.                                                                              |
| Frigate bridge           |                                    **24/24** | Xử lý và chuyển tiếp dữ liệu ở bridge.                                                                        |
| Lambda Face              |                                    **19/19** | Bộ test thành phần xử lý khuôn mặt.                                                                           |
| Lambda Sender            |                                    **54/54** | Bộ test thành phần gửi thông báo.                                                                             |

Bốn xác nhận nội dung qua HTTP gồm thành viên xuất hiện sau khi tạo, thành viên biến mất sau khi xóa, camera giữ đúng ID và tên sau khi tạo, và danh sách của Viewer loại camera chưa được cấp quyền. [Workflow notification](https://github.com/DuongDaiPhat/aws-camera-ai/actions/runs/47387593796)

Máy chạy kiểm thử lưu hai log trong thư mục `%TEMP%` với tên `qa-camera-int-1c6170e0e3.json` và `qa-flow-2b382c4c58-http.json`.

### Chi tiết suite integration

| Suite                                                                                                |     Đạt | Bỏ qua |
| ---------------------------------------------------------------------------------------------------- | ------: | -----: |
| [Wellness DB](../../apps/orchestrator/test/wellness-db.integration.spec.ts)                          |      26 |      0 |
| [Kết quả AI và DB](../../apps/orchestrator/test/ai-results-db.integration.spec.ts)                   |      23 |      0 |
| [Telegram DB](../../apps/orchestrator/test/telegram-db.integration.spec.ts)                          |      19 |      0 |
| [MQTT → DB](../../apps/orchestrator/test/mqtt-db.integration.spec.ts)                                |       3 |      0 |
| [Runtime té ngã](../../apps/orchestrator/test/fall-runtime.integration.spec.ts)                      |       4 |      0 |
| [Hàng đợi cloud](../../apps/orchestrator/test/cloud-queue.integration.spec.ts)                       |       5 |      0 |
| [Sự kiện cháy và DB](../../apps/orchestrator/test/fire-db.integration.spec.ts)                       |       5 |      0 |
| [Cháy với video thật](../../apps/orchestrator/test/fire-video.integration.spec.ts)                   |       0 |      1 |
| [Thời gian chờ escalation](../../apps/orchestrator/test/escalation-high-wait-db.integration.spec.ts) |      11 |      0 |
| [Trạng thái camera](../../apps/orchestrator/test/camera-state.repository.integration.spec.ts)        |       3 |      0 |
| [Quy tắc escalation](../../apps/orchestrator/test/escalation-rules.repository.integration.spec.ts)   |       4 |      0 |
| [Notification cloud](../../apps/orchestrator/test/notification-cloud.integration.spec.ts)            |      60 |      0 |
| **Tổng**                                                                                             | **163** |  **1** |

## 3. Độ phủ theo luồng

| Luồng                                              | Bằng chứng đã có                                                                                                                                   | Kiểm thử còn thiếu để nghiệm thu                                                                                                                                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Đăng nhập, tài khoản và phân quyền                 | Đăng nhập, làm mới phiên, đăng xuất, đọc tài khoản bằng cả ba vai trò với JWT local.                                                               | Đăng nhập Cognito trên trình duyệt Staging, khôi phục mật khẩu và kiểm quyền sau khi đổi vai trò hoặc thu hồi quyền trong một phiên đang hoạt động.                                                                         |
| Admin, hộ gia đình, thành viên và liên hệ khẩn cấp | Đọc tổng quan, tài nguyên, audit và cài đặt Admin. Tạo/xóa thành viên, cập nhật quyền camera, tạo/sửa/xóa liên hệ qua API.                         | Thay quota và trạng thái tài khoản bằng Admin, kiểm kết quả bằng tài khoản bị tác động và bản ghi audit. Kiểm cách ly giữa hai hộ qua danh sách, URL chi tiết và media.                                                     |
| Camera, dashboard, Viewer và điện thoại            | Đã tạo camera, đọc cấu hình nguồn/vùng/trạng thái, đo mở lạnh và kiểm giao diện local. Ba mẫu mở lạnh đều vượt 2 giây.                             | Đo lại WHEP, chuyển tab dưới 200 ms, kiểm giải phóng WebRTC khi logout/tắt camera. Chạy WHIP qua HTTPS trên Android Chrome và iPhone Safari với camera trước/sau, xoay màn hình và mất mạng.                                |
| Frigate, MQTT và sự kiện                           | Bridge 24 ca. MQTT → DB 3 ca. Đã gọi API đọc sự kiện và thống kê.                                                                                  | Phát RTSP thật, theo dõi một mã sự kiện xuyên từ Frigate qua MQTT, DB và dashboard kèm ảnh. Đo thời gian từ phát hiện tới hiển thị dưới 5 giây và kiểm trùng lặp khi reconnect.                                             |
| M1 khuôn mặt                                       | Có test Lambda, tích hợp kết quả AI, và bằng chứng 32 lượt replay trên Staging ở bản cũ. Đợt cũ lưu 54/54 snapshot và đạt 23/25 tiêu chí bắt buộc. | Chạy lại hai ca kính/không kính còn trượt, đăng ký và xóa khuôn mặt, kiểm nhãn người quen/lạ và dữ liệu liên quan trên bản nghiệm thu. [Bằng chứng M1](../FACE_STAGING_ACCEPTANCE_HANDOFF.md)                               |
| M2A té ngã và bất động                             | 4 ca đi qua MQTT, PostgreSQL và MinIO. Suite dùng phản hồi AI định trước.                                                                          | Chạy clip ngã và clip nằm nghỉ qua model thật. Kiểm thời gian bất động, vùng nghỉ, ảnh và số cảnh báo phát sinh.                                                                                                            |
| M3 cháy và P0                                      | 5 ca DB đạt. Đã có đợt chạy video thật ở bản cũ. Ca video thật tại `9162b2b` bị bỏ qua trong lượt tổng hợp.                                        | Chạy lại clip cháy gốc và clip khói đơn thuần để đối chiếu P0, ảnh, xác nhận và ca âm tính. Phạm vi đang áp dụng là phát hiện lửa. [Phạm vi M3 và bằng chứng trước đây](../sprint-3/PLAN_US-18_YOLO_FIRE_SMOKE_E2E.md)      |
| M4 vùng cấm                                        | Có integration xử lý kết quả vùng và kết hợp M1/M4.                                                                                                | Vẽ vùng trên UI, xác nhận Frigate nhận cấu hình, cho người đi ngoài rồi vào vùng, kiểm cảnh báo gắn đúng camera và hộ.                                                                                                      |
| M5 wellness                                        | 26 ca DB cho lập lịch, quá hạn và xử lý phản hồi. API đọc lịch và lượt kiểm tra đã chạy.                                                           | Chạy một lịch Staging với cả ca phản hồi và ca bỏ lỡ, đối chiếu cảnh báo và trạng thái trên giao diện Caregiver.                                                                                                            |
| SOS, timeline, playback và media                   | Tạo → đọc → đóng SOS qua HTTP. Đọc danh sách sự kiện, thống kê và danh sách camera playback.                                                       | Lọc timeline và phát/tua clip thật trên trình duyệt. Kiểm ảnh, quyền truy cập clip của hai hộ, hiệu lực URL và chính sách lưu/xóa S3.                                                                                       |
| Escalation và thông báo                            | 11 ca chờ escalation, 19 Telegram DB, 60 notification-cloud và 5 cloud-queue. Các tích hợp này kiểm phần xử lý đã cấu hình trong suite.            | Gửi tới đích QA của từng kênh đang bật gồm Telegram, SNS email/SMS và Connect. Đối chiếu giao nhận, ACK hoặc timeout và trạng thái cuối trong DB.                                                                           |
| Hạ tầng, khôi phục và chất lượng AI                | Có test thành phần, migrations, seed, smoke deploy và công cụ đo model.                                                                            | Diễn tập retry/DLQ, cảnh báo CloudWatch, phục hồi sau gián đoạn và xác nhận bản deploy. Lưu precision, recall và FAR theo model và tập video được nghiệm thu. [Runbook QA AWS](SPRINT4_AWS_REVIEW_TEST_LOCAL_TO_STAGING.md) |

## 4. Hợp đồng API và CI

| Dịch vụ      | Cặp phương thức–đường dẫn trong OpenAPI | Trong ứng dụng | Trùng | Chỉ có trong OpenAPI | Chỉ có trong ứng dụng |
| ------------ | --------------------------------------: | -------------: | ----: | -------------------: | --------------------: |
| Orchestrator |                                     111 |            108 |    95 |                   16 |                    13 |
| AI service   |                                       8 |              8 |     8 |                    0 |                     0 |

Đối chiếu theo phương thức HTTP và mẫu đường dẫn, chuẩn hóa tên biến đường dẫn. Ví dụ, OpenAPI khai báo `POST /cameras` còn tạo camera đã chạy thành công qua `POST /household/cameras`. Các nhóm cần chốt đường dẫn chính thức gồm user/device, liên hệ khẩn cấp, camera, lịch sử sự kiện, media, Admin và SOS. Với mỗi chênh lệch, xác định đường dẫn đang dùng, đặc tả đi kèm và test tương ứng. [OpenAPI Orchestrator](../../api/openapi.yaml) · [OpenAPI AI service](../../api/openapi-ai-service.yaml)

Các workflow hiện hành chọn đích danh `fire-db` và `notification-cloud` trong số các suite integration Orchestrator. Suite đầy đủ đã chạy local bằng lệnh bên dưới. Khi đưa suite đầy đủ vào CI, lưu số ca đạt, trượt, bỏ qua và lý do bỏ qua. [Workflow CI](../../.github/workflows/ci.yml) · [Workflow notification](../../.github/workflows/notification-tests.yml) · [Cấu hình Jest notification](../../apps/orchestrator/jest.notification.config.js)

## 5. Thứ tự kiểm thử để hoàn thành

### Bước 1 — Chốt API và chạy lại bộ tự động

1. Đối chiếu hai hợp đồng API, xử lý chênh lệch đã xác nhận và kiểm lại việc sinh contract bằng `pnpm api:lint` và `pnpm contracts:generate`.
2. Chạy integration backend với Docker hoạt động và lưu báo cáo Jest. Chạy ca cháy thật bằng clip gốc trong stack cô lập do script dựng.

```powershell
pnpm --dir apps/orchestrator run test:integration
node tools/scripts/fire-video-gate.mjs "<đường dẫn clip gốc.mp4>"
```

Ca video dùng script riêng để cấp cấu hình cho DB, MQTT, AI, Frigate và MinIO. Lệnh integration thông thường bỏ qua ca này khi thiếu `FIRE_VIDEO_DATABASE_URL`. [Lệnh integration](../../apps/orchestrator/package.json) · [Script video thật](../../tools/scripts/fire-video-gate.mjs)

### Bước 2 — Chạy từ đầu đến cuối trên Staging

1. Ghi lại commit đang chạy, cấu hình các kênh thông báo, phiên bản model, hai hộ test, ba vai trò và các thiết bị sử dụng.
2. Chạy đăng nhập, Admin/quota, thành viên/quyền, camera RTSP và WHIP từ điện thoại. Đo frame đầu, chuyển tab, kết nối lại và dọn kết nối. Kiểm Viewer trên desktop và mobile.
3. Chạy M1, M2A, M3, M4, M5 và SOS. Dùng đầu vào dương tính và âm tính phù hợp từng luồng. Với mỗi ca có sự kiện, kiểm dashboard, snapshot/clip, quyền, luồng thông báo và trạng thái xác nhận.
4. Kiểm một lần xử lý timeout, một lần ngắt kết nối và một lần dịch vụ phục hồi. Với kênh gửi thật, dùng tài khoản và đích nhận QA. Đối chiếu CloudWatch/DLQ cho ca đi qua AWS.

### Bước 3 — Ghi kết quả và chốt nghiệm thu

| Ca / luồng | Commit và môi trường               | Đầu vào, camera và vai trò              | Kỳ vọng và thực tế                                               | ID sự kiện và bằng chứng                   | Kết quả                 |
| ---------- | ---------------------------------- | --------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------ | ----------------------- |
| Ghi tên ca | SHA, Staging, thiết bị/trình duyệt | Clip hoặc thao tác, camera, hộ, vai trò | Mốc thời gian, trạng thái AI, dashboard, media, thông báo và ACK | Event ID, ảnh/video, log hoặc báo cáo chạy | Đạt / Trượt / Chưa chạy |

Chốt nghiệm thu khi các ca bắt buộc có bằng chứng trên bản dự kiến triển khai, hai chỉ tiêu thời gian đã được đo lại, và mỗi ca chưa đạt hoặc chưa chạy có lý do cùng quyết định xử lý của nhóm.
