# Độ phủ kiểm thử các chức năng Phạm Đức Anh

Ngày kiểm tra **05/12/2026**.

Nguồn truy vết là workbook `BAO_BTL_KIEM_THU_TUNG_TRUONG_HOP.xlsx`, vùng dòng 32–322 của `04_Test_cases` và `03_RTM`. Phạm vi gồm **291 mã PDA** trên nền `fix/mobile-camera-ai-sensors` tại `9162b2b`, cùng các test bổ sung ở workspace.

**Kết luận.** Đã bổ sung và chạy UT và IT, đồng thời đối chiếu đủ 291 mã. Các ca còn thiếu bằng chứng được ghi riêng theo từng dòng. Phạm vi M2a và M4 ở đây là cờ cấu hình hộ, các điểm nối runtime và giữ polygon, theo danh sách chức năng đã xác nhận.

## 1. UI và integration đã có trước khi bổ sung

| Luồng                                | UI/component đã có                                                                              | Integration đã có                                                                                               |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Phiên đăng nhập và quản lý tài khoản | [Cleanup phiên][web-auth], [Cognito login][web-cognito] và giao diện quản lý tài khoản.         | Auth controller với fixture và [verifier JWT offline][verify-cognito].                                          |
| Sự kiện, SSE và quyền xem            | [Dashboard][dashboard], [client SSE][web-event].                                                | [MQTT → PostgreSQL][mqtt] và các suite xử lý kết quả AI vào DB.                                                 |
| Camera, WebRTC, WHIP và khung bám    | [List/grid][camera-ui], [WHEP][reader], [WHIP][whip], [continuity][webcam], [tracker][tracker]. | [Camera state repository][camera-state].                                                                        |
| AWS, email và số cá nhân             | [Notification UI][web-notify], [cài đặt cảnh báo][web-settings].                                | [Notification cloud với PostgreSQL][notify], [Sender với fixture][sender], [settings HTTP fixture][prefs-http]. |
| Bật/tắt AI theo hộ                   | [AI modules settings][web-ai].                                                                  | Các suite pipeline kiểm DB và luồng xử lý AI. [Guard AI theo cờ hộ][ai-guard] chạy với fixture.                 |

## 2. Kết quả mới và kết quả hồi quy

| Bộ chạy                        | Kết quả                                            | Môi trường                                                                                                                                                 |
| ------------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orchestrator Jest thông thường | **973 đạt**, 0 lỗi                                 | 105 file. Có [DTO, Argon2, E.164 và WebRTC TTL][validator] cùng [biên mở khóa JWT][auth].                                                                  |
| Web Vitest                     | **496 đạt**, 0 lỗi                                 | 94 file. Có ba ca [lệch đồng hồ camera][clock]. Các ca component dùng jsdom và browser API fixture.                                                        |
| Integration đã có              | **158 đạt**, 6 bỏ qua, 0 lỗi                       | Lượt mặc định bỏ qua 5 ca Fire DB và 1 ca Fire video do thiếu cấu hình gate tương ứng.                                                                     |
| Fire DB gate                   | **5 đạt**, 0 lỗi                                   | Lượt riêng với PostgreSQL 16 cô lập. Ca video thật vẫn chưa chạy trong đợt này. [Fire DB suite](../../apps/orchestrator/test/fire-db.integration.spec.ts)  |
| PDA HTTP integration           | **33 đạt**, **1 lỗi đã biết**, 0 lỗi ngoài dự kiến | Nest HTTP, JWT/guard thật và PostgreSQL 16 chạy migrations. Biên Frigate API, Cognito claims, SNS registration và archive dùng fixture. [Suite HTTP][http] |
| PDA RTSP integration           | **5 đạt, 0 lỗi**                                   | FFmpeg/ffprobe thật và MediaMTX/Frigate Docker với nguồn video tổng hợp. [Suite RTSP][rtsp]                                                                |
| Python Sender                  | **54 đạt**, 0 lỗi                                  | Lambda Sender dùng fixture. [Suite Sender][sender]                                                                                                         |
| TypeScript                     | Orchestrator và Web đều đạt                        | Typecheck toàn package.                                                                                                                                    |

Một phép thử của runner có thể kiểm nhiều mã workbook. Ca MP4 rỗng dùng `it.failing` và được tách khỏi số đạt thực tế.

| Loại trong workbook | Tổng mã | Đã phủ theo tầng nêu ở ma trận | Một phần | Cần môi trường | Sai khác | Chưa phủ trực tiếp | Ngoài vòng |
| ------------------- | ------: | -----------------------------: | -------: | -------------: | -------: | -----------------: | ---------: |
| Unit                |      31 |                             25 |        6 |              0 |        0 |                  0 |          0 |
| Integration         |      58 |                             25 |       26 |              6 |        0 |                  1 |          0 |
| UI/E2E              |      50 |                              5 |       32 |             11 |        2 |                  0 |          0 |
| API                 |     144 |                             97 |       15 |              0 |        1 |                 31 |          0 |
| Performance         |       8 |                              0 |        0 |              0 |        0 |                  0 |          8 |

## 3. Sai khác và ca cần thêm bằng chứng

- **PDA-CAM-016-02** gửi MP4 0 byte và quan sát HTTP **201**. Workbook yêu cầu **400**. Ca `it.failing` giữ kỳ vọng 400 để theo dõi sai khác. Hai ca thiếu file và sai đuôi đã được kiểm riêng trong cùng suite. [Suite HTTP][http]
- **PDA-AWS-015 / PDA-AWS-015-02** yêu cầu mở đúng chi tiết sự kiện từ email. Formatter hiện gửi mã sự kiện, ảnh có thời hạn khi có và URL gốc của app. Bằng chứng nội dung email được tính theo hành vi đã kiểm. [Formatter email](../../apps/orchestrator/src/notification-cloud/notification-email.ts)
- Với webcam USB, iOS/Android, Cognito và SNS thật, Edge HTTPS, viewport và số đo frame đầu, xem từng mã được đánh dấu **Cần môi trường** hoặc **Một phần**. Test component và provider fixture xác nhận các chặng được kiểm trong môi trường local.
- Workbook vẫn là tài liệu thiết kế. Báo cáo này là nơi ghi kết quả đối chiếu; các sheet lịch sử thực thi vẫn giữ nguyên.

## 4. Lệnh chạy lại

```powershell
pnpm --dir apps/orchestrator run test --runInBand
pnpm --dir apps/web run test
pnpm --dir apps/orchestrator run test:integration
node tools/scripts/fire-db-gate.mjs
$env:PDA_RTSP_INTEGRATION = "1"
pnpm --dir apps/orchestrator run test:integration --runTestsByPath test/pda-rtsp.integration.spec.ts
Remove-Item Env:PDA_RTSP_INTEGRATION
```

IT cần Docker. Suite RTSP cần `ffmpeg` và `ffprobe` trên PATH. Các suite mới dùng container riêng, fixture `example.test` và cấu hình ghi file video trong thư mục tạm của ca.

## 5. Truy vết từng mã workbook

**Một phần** nghĩa là mới kiểm một chặng hoặc thay điều kiện nghiệm thu bằng fixture. **Chưa phủ trực tiếp** nghĩa là chưa gắn được test đã chạy với đầu vào và kết quả đủ cụ thể của dòng đó.

### UT đã thiết kế

| Mã ca              | Trường hợp                                 | Trạng thái | Bằng chứng và phần còn thiếu                                                                                           |
| ------------------ | ------------------------------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `PDA-JWT-008`      | Argon2 đối chiếu password đúng             | UT đã phủ  | Argon2 dùng hash thật và đối chiếu mật khẩu đúng/sai. [validator][validator]                                           |
| `PDA-JWT-003`      | Chuẩn hóa khoảng trắng ở lớp service       | UT đã phủ  | Chuẩn hóa email, ngưỡng khóa và mốc mở khóa chính xác. [auth][auth]                                                    |
| `PDA-JWT-008-02`   | Argon2 đối chiếu password sai              | UT đã phủ  | Argon2 dùng hash thật và đối chiếu mật khẩu đúng/sai. [validator][validator]                                           |
| `PDA-JWT-009`      | Khóa sau ngưỡng đăng nhập sai              | UT đã phủ  | Chuẩn hóa email, ngưỡng khóa và mốc mở khóa chính xác. [auth][auth]                                                    |
| `PDA-JWT-010`      | Thử đăng nhập ngay trước thời điểm mở khóa | UT đã phủ  | Chuẩn hóa email, ngưỡng khóa và mốc mở khóa chính xác. [auth][auth]                                                    |
| `PDA-JWT-010-02`   | Thử đăng nhập đúng thời điểm mở khóa       | UT đã phủ  | Chuẩn hóa email, ngưỡng khóa và mốc mở khóa chính xác. [auth][auth]                                                    |
| `PDA-LIVE-003`     | Dùng lại token khi còn 31 giây             | UT đã phủ  | Đồng hồ giả kiểm đúng TTL và cửa sổ giữ session. [validator][validator]                                                |
| `PDA-LIVE-003-02`  | Cấp token mới khi còn 30 giây              | UT đã phủ  | Đồng hồ giả kiểm đúng TTL và cửa sổ giữ session. [validator][validator]                                                |
| `PDA-LIVE-002`     | Token đọc ngay trước khi hết hạn           | UT đã phủ  | Đồng hồ giả kiểm đúng TTL và cửa sổ giữ session. [validator][validator]                                                |
| `PDA-LIVE-002-02`  | Token đọc đúng thời điểm hết hạn           | UT đã phủ  | Đồng hồ giả kiểm đúng TTL và cửa sổ giữ session. [validator][validator]                                                |
| `PDA-BOX-002`      | Giữ box qua khoảng trống ngắn              | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-006`      | Theo người di chuyển nhanh rồi dừng        | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-007`      | Đổi track ID của cùng một người            | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-009-03`   | Bỏ sự kiện cũ ngoài cửa sổ                 | UT đã phủ  | React hook và đồng hồ giả kiểm gọi chi tiết cũng như nội dung hiển thị. [clock][clock]                                 |
| `PDA-BOX-005`      | Box ổn định khi người đứng yên             | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-003`      | Box hết hạn theo thời điểm quan sát        | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-004`      | Bỏ qua frame trùng timestamp               | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-004-02`   | Bỏ qua frame cũ đến muộn                   | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-007-02`   | Hai người đi sát vẫn có hai track          | UT đã phủ  | Chuỗi timestamp/box kiểm giữ track, hết hạn, jitter, frame trùng và đổi ID. [tracker][tracker]                         |
| `PDA-BOX-009`      | Đồng hồ trình duyệt chạy trước nguồn       | UT đã phủ  | React hook và đồng hồ giả kiểm gọi chi tiết cũng như nội dung hiển thị. [clock][clock]                                 |
| `PDA-BOX-009-02`   | Đồng hồ trình duyệt chạy sau nguồn         | UT đã phủ  | React hook và đồng hồ giả kiểm gọi chi tiết cũng như nội dung hiển thị. [clock][clock]                                 |
| `PDA-AWS-002`      | Nội dung email sự kiện cháy                | Một phần   | Đã kiểm nhãn, mã sự kiện và ảnh có/không có. Yêu cầu mở thẳng sự kiện chưa khớp code hiện hành. [formatter][formatter] |
| `PDA-AWS-003`      | Nội dung email sự kiện té/ngã              | Một phần   | Đã kiểm nhãn, mã sự kiện và ảnh có/không có. Yêu cầu mở thẳng sự kiện chưa khớp code hiện hành. [formatter][formatter] |
| `PDA-AWS-004`      | Nội dung email sự kiện vùng cấm            | Một phần   | Đã kiểm nhãn, mã sự kiện và ảnh có/không có. Yêu cầu mở thẳng sự kiện chưa khớp code hiện hành. [formatter][formatter] |
| `PDA-AWS-005`      | Nội dung email sự kiện người lạ            | Một phần   | Đã kiểm nhãn, mã sự kiện và ảnh có/không có. Yêu cầu mở thẳng sự kiện chưa khớp code hiện hành. [formatter][formatter] |
| `PDA-AWS-006`      | Tạo email khi thiếu ảnh                    | Một phần   | Đã kiểm nhãn, mã sự kiện và ảnh có/không có. Yêu cầu mở thẳng sự kiện chưa khớp code hiện hành. [formatter][formatter] |
| `PDA-AWS-006-02`   | Email có ảnh khi media chỉ có snapshot     | Một phần   | Đã kiểm nhãn, mã sự kiện và ảnh có/không có. Yêu cầu mở thẳng sự kiện chưa khớp code hiện hành. [formatter][formatter] |
| `PDA-PHONE-003`    | Số E.164 có 7 chữ số                       | UT đã phủ  | Bốn biên độ dài E.164. [validator][validator]                                                                          |
| `PDA-PHONE-003-02` | Số E.164 có 8 chữ số                       | UT đã phủ  | Bốn biên độ dài E.164. [validator][validator]                                                                          |
| `PDA-PHONE-003-03` | Số E.164 có 15 chữ số                      | UT đã phủ  | Bốn biên độ dài E.164. [validator][validator]                                                                          |
| `PDA-PHONE-003-04` | Số E.164 có 16 chữ số                      | UT đã phủ  | Bốn biên độ dài E.164. [validator][validator]                                                                          |

### IT đã thiết kế

| Mã ca              | Trường hợp                                             | Trạng thái         | Bằng chứng và phần còn thiếu                                                                                                                                  |
| ------------------ | ------------------------------------------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PDA-RTSP-001`     | Phát webcam lên MediaMTX                               | Một phần           | Luồng thật với FFmpeg và H.264 sinh từ testsrc2. Webcam DirectShow riêng chưa chạy. [rtsp][rtsp]                                                              |
| `PDA-RTSP-002`     | Frigate đọc được webcam RTSP                           | Cần môi trường     | Cần webcam Windows thật cho detect person, sai tên, tháo thiết bị hoặc giữ webcam độc quyền. [rtsp][rtsp]                                                     |
| `PDA-RTSP-002-02`  | Frigate đọc video khi detector tắt                     | IT đã phủ          | Frigate Docker đọc frame khi detector tắt. [rtsp][rtsp]                                                                                                       |
| `PDA-RTSP-003-02`  | Phát bằng webcam đã rút khỏi máy                       | Cần môi trường     | Cần webcam Windows thật cho detect person, sai tên, tháo thiết bị hoặc giữ webcam độc quyền. [rtsp][rtsp]                                                     |
| `PDA-RTSP-005`     | Đọc đúng path RTSP                                     | IT đã phủ          | MediaMTX Docker, ffprobe thật, so đúng path và path chưa publish. [rtsp][rtsp]                                                                                |
| `PDA-RTSP-003`     | Chọn sai tên thiết bị                                  | Cần môi trường     | Cần webcam Windows thật cho detect person, sai tên, tháo thiết bị hoặc giữ webcam độc quyền. [rtsp][rtsp]                                                     |
| `PDA-RTSP-005-02`  | Đọc sai path RTSP                                      | IT đã phủ          | MediaMTX Docker, ffprobe thật, so đúng path và path chưa publish. [rtsp][rtsp]                                                                                |
| `PDA-RTSP-004`     | Webcam đang bị ứng dụng khác giữ                       | Cần môi trường     | Cần webcam Windows thật cho detect person, sai tên, tháo thiết bị hoặc giữ webcam độc quyền. [rtsp][rtsp]                                                     |
| `PDA-RTSP-006`     | Ngắt publisher rồi phát lại                            | IT đã phủ          | Dừng rồi phát lại nguồn QA, kiểm camera đối chứng. [rtsp][rtsp]                                                                                               |
| `PDA-RTSP-007`     | MediaMTX khởi động lại khi có publisher                | IT đã phủ          | Restart MediaMTX Docker và tái lập cả hai publisher FFmpeg; kiểm Frigate nhận frame. [rtsp][rtsp]                                                             |
| `PDA-JWT-013`      | Hai yêu cầu refresh cùng token                         | IT đã phủ          | Hai HTTP refresh song song trên cùng cookie. PostgreSQL chỉ cho một rotation thành công. [http][http]                                                         |
| `PDA-EVT-012`      | SSE cách ly theo hộ và quyền camera                    | IT đã phủ          | SSE bằng token Viewer, sự kiện từ camera hộ khác không tới stream. [http][http]                                                                               |
| `PDA-CAM-011`      | Lưu RTSP rồi đồng bộ Frigate                           | Một phần           | Các chặng sync, relay RTSP và thay runner đã có test riêng. Chưa đi trọn thao tác lưu RTSP qua Frigate thật trong cùng ca. [ffmpeg][ffmpeg]                   |
| `PDA-CAM-012`      | Giữ polygon khi đổi nguồn                              | IT đã phủ          | HTTP → PostgreSQL → Frigate API fixture; kiểm polygon, trạng thái FAILED và retry về SYNCED. [http][http]                                                     |
| `PDA-CAM-015`      | Phát video một lần                                     | Một phần           | Lưu videoLoop=false và kiểm file cô lập. Chưa xác minh EOF bằng video đang phát. [http][http]                                                                 |
| `PDA-CAM-011-03`   | Thiếu dữ liệu nguồn video                              | Một phần           | Đã kiểm UI placeholder và runner từ chối thiếu video. Chưa có ca HTTP xuống runtime đầy đủ. [runner-ui][runner-ui]                                            |
| `PDA-CAM-007`      | Lặp thao tác tắt camera đã tắt                         | Một phần           | Có tính lặp cập nhật repository và khóa đồng bộ. Chưa gửi hai HTTP bật đồng thời để kiểm số runner. [camera-state][camera-state] [frigate-sync][frigate-sync] |
| `PDA-CAM-007-02`   | Hai thao tác đồng thời cùng trạng thái                 | Một phần           | Có tính lặp cập nhật repository và khóa đồng bộ. Chưa gửi hai HTTP bật đồng thời để kiểm số runner. [camera-state][camera-state] [frigate-sync][frigate-sync] |
| `PDA-CAM-011-02`   | Đổi ngược từ video sang RTSP                           | Một phần           | Các chặng sync, relay RTSP và thay runner đã có test riêng. Chưa đi trọn thao tác lưu RTSP qua Frigate thật trong cùng ca. [ffmpeg][ffmpeg]                   |
| `PDA-CAM-012-02`   | Giữ polygon khi retry đồng bộ Frigate                  | IT đã phủ          | HTTP → PostgreSQL → Frigate API fixture; kiểm polygon, trạng thái FAILED và retry về SYNCED. [http][http]                                                     |
| `PDA-CAM-013`      | Frigate không sẵn sàng rồi retry sync                  | IT đã phủ          | HTTP → PostgreSQL → Frigate API fixture; kiểm polygon, trạng thái FAILED và retry về SYNCED. [http][http]                                                     |
| `PDA-CAM-018`      | Xóa file đang làm nguồn                                | Một phần           | Xóa file và nguồn qua HTTP khi camera đã tắt. Ca dọn runner đang phát chưa chạy. [http][http]                                                                 |
| `PDA-LIVE-007`     | Nguồn HEVC được chuyển để browser phát được            | Một phần           | Kiểm nhánh lệnh FFmpeg transcode/copy. Chưa dựng HEVC qua browser thật. [ffmpeg][ffmpeg]                                                                      |
| `PDA-LIVE-008`     | Nguồn H.264 chạy đúng nhánh                            | Một phần           | Kiểm nhánh lệnh FFmpeg transcode/copy. Chưa dựng HEVC qua browser thật. [ffmpeg][ffmpeg]                                                                      |
| `PDA-LIVE-004`     | Thu hồi quyền xem trong lúc token còn hạn              | IT đã phủ          | Phiên đọc còn hạn, cập nhật grant qua API, callback local từ chối token cũ. [http][http]                                                                      |
| `PDA-LIVE-005`     | Callback HTTPS MediaMTX Edge tới backend               | Cần môi trường     | Callback localhost đã có. Cần Edge và backend HTTPS trên môi trường QA. [http][http]                                                                          |
| `PDA-BOX-001`      | Metadata MQTT tới khung bám đúng người                 | Một phần           | Có MQTT → DB và frontend render cùng lớp box; chưa nối metadata thật đến pixel của live trong một ca. [mqtt][mqtt] [layer][layer] [tracker][tracker]          |
| `PDA-RBAC-007`     | Gỡ grant và đọc lại tài nguyên bằng phiên sẵn có       | Một phần           | Thu hồi grant và thử callback, chi tiết camera, chi tiết event. Chưa đóng đủ mọi route trong một ca duy nhất. [http][http]                                    |
| `PDA-AWS-001`      | Theo dõi cảnh báo từ Orchestrator đến Sender           | Một phần           | Outbox, claim/outcome và Sender chạy ở hai suite. Cần AWS SQS/Lambda thực để đối chiếu một correlation ID xuyên suốt. [notify][notify] [sender][sender]       |
| `PDA-AWS-013-02`   | Sender xử lý job đã bị hủy                             | IT đã phủ          | PostgreSQL với provider fixture. Kiểm dry-run, claim lặp, giới hạn retry, stale/cancel và replay outcome. [notify][notify]                                    |
| `PDA-AWS-014`      | Consumer nhận outcome thành công trùng                 | IT đã phủ          | PostgreSQL với provider fixture. Kiểm dry-run, claim lặp, giới hạn retry, stale/cancel và replay outcome. [notify][notify]                                    |
| `PDA-AWS-013`      | Sender xử lý job phiên bản sự kiện đã cũ               | IT đã phủ          | PostgreSQL với provider fixture. Kiểm dry-run, claim lặp, giới hạn retry, stale/cancel và replay outcome. [notify][notify]                                    |
| `PDA-AWS-007`      | Gửi thật trong QA và hiển thị trạng thái web           | Cần môi trường     | Cần AWS QA có SNS và hộp thư QA đã xác nhận để kiểm giao nhận thật. [notify][notify]                                                                          |
| `PDA-AWS-008`      | Dry-run giữ đúng trạng thái và không gửi thật          | IT đã phủ          | PostgreSQL với provider fixture. Kiểm dry-run, claim lặp, giới hạn retry, stale/cancel và replay outcome. [notify][notify]                                    |
| `PDA-AWS-009`      | SQS giao lặp một công việc                             | IT đã phủ          | PostgreSQL với provider fixture. Kiểm dry-run, claim lặp, giới hạn retry, stale/cancel và replay outcome. [notify][notify]                                    |
| `PDA-AWS-010`      | Provider lỗi tạm thời rồi phục hồi                     | Một phần           | Có xử lý lỗi/retry và outcome ở từng biên. Chưa chứng minh đầy đủ trạng thái web và thứ tự lease của ca gốc. [notify][notify] [sender][sender]                |
| `PDA-AWS-011`      | Đạt số lần thử tối đa                                  | IT đã phủ          | PostgreSQL với provider fixture. Kiểm dry-run, claim lặp, giới hạn retry, stale/cancel và replay outcome. [notify][notify]                                    |
| `PDA-AWS-012`      | Lỗi provider không retryable                           | Một phần           | Có xử lý lỗi/retry và outcome ở từng biên. Chưa chứng minh đầy đủ trạng thái web và thứ tự lease của ca gốc. [notify][notify] [sender][sender]                |
| `PDA-AWS-014-02`   | Consumer nhận thất bại từ lease cũ                     | Một phần           | Có xử lý lỗi/retry và outcome ở từng biên. Chưa chứng minh đầy đủ trạng thái web và thứ tự lease của ca gốc. [notify][notify] [sender][sender]                |
| `PDA-EMAIL-004`    | Xác nhận đăng ký SNS                                   | Một phần           | HTTP + PostgreSQL chuyển trạng thái bằng SNS fixture. Xác nhận qua hộp thư SNS thật chưa chạy. [http][http]                                                   |
| `PDA-EMAIL-008`    | Tắt email khi địa chỉ thay thế đang chờ                | IT đã phủ          | Có ca lặp, biên ba ngày, hủy yêu cầu chờ, khôi phục SNS fixture. [http][http] [notify][notify]                                                                |
| `PDA-EMAIL-006`    | Gửi lại xác nhận ngay trước mốc 3 ngày                 | IT đã phủ          | Có ca lặp, biên ba ngày, hủy yêu cầu chờ, khôi phục SNS fixture. [http][http] [notify][notify]                                                                |
| `PDA-EMAIL-006-02` | Gửi lại xác nhận đúng mốc 3 ngày                       | IT đã phủ          | Có ca lặp, biên ba ngày, hủy yêu cầu chờ, khôi phục SNS fixture. [http][http] [notify][notify]                                                                |
| `PDA-EMAIL-007-02` | Đổi lại về địa chỉ đã xác nhận khi địa chỉ mới còn chờ | IT đã phủ          | Có ca lặp, biên ba ngày, hủy yêu cầu chờ, khôi phục SNS fixture. [http][http] [notify][notify]                                                                |
| `PDA-EMAIL-005`    | Không tạo đăng ký trùng khi bấm lưu nhiều lần          | IT đã phủ          | Có ca lặp, biên ba ngày, hủy yêu cầu chờ, khôi phục SNS fixture. [http][http] [notify][notify]                                                                |
| `PDA-EMAIL-007`    | Đổi địa chỉ đang VERIFIED sang email mới               | Một phần           | HTTP + PostgreSQL chuyển trạng thái bằng SNS fixture. Xác nhận qua hộp thư SNS thật chưa chạy. [http][http]                                                   |
| `PDA-EMAIL-010`    | SNS lỗi đăng ký và phục hồi                            | IT đã phủ          | Có ca lặp, biên ba ngày, hủy yêu cầu chờ, khôi phục SNS fixture. [http][http] [notify][notify]                                                                |
| `PDA-AI-007`       | Tắt M2a chặn đánh giá té ngã mới                       | Một phần           | Kiểm admission/runtime guard và cấu hình bằng fixture. Chưa phát tín hiệu camera thật qua model. [ai-guard][ai-guard]                                         |
| `PDA-AI-008`       | Tắt M3 chặn đánh giá và sự kiện cháy mới               | Một phần           | Kiểm admission/runtime guard và cấu hình bằng fixture. Chưa phát tín hiệu camera thật qua model. [ai-guard][ai-guard]                                         |
| `PDA-AI-009`       | Tắt M4 chặn cảnh báo vùng mới, giữ polygon             | Một phần           | Kiểm cờ commit tới query runtime và polygon giữ nguyên. Chưa chứng minh chạy lại model/cảnh báo đầy đủ. [http][http] [ai-guard][ai-guard]                     |
| `PDA-AI-010`       | Tắt M5 chặn quan sát tự động từ camera                 | Một phần           | Kiểm admission/runtime guard và cấu hình bằng fixture. Chưa phát tín hiệu camera thật qua model. [ai-guard][ai-guard]                                         |
| `PDA-AI-012`       | Mẫu tới sát thời điểm tắt module                       | Chưa phủ trực tiếp | Chưa có ca điều phối mẫu tới đúng lúc PUT commit để kiểm đầu vào cả hai phía.                                                                                 |
| `PDA-AI-014`       | Audit cấu hình AI và bảo toàn dữ liệu                  | IT đã phủ          | Lưu độc lập theo hộ, kiểm audit và đọc lại sự kiện lịch sử. [http][http]                                                                                      |
| `PDA-AI-005`       | Tắt AI ở hộ A độc lập với hộ B                         | IT đã phủ          | Lưu độc lập theo hộ, kiểm audit và đọc lại sự kiện lịch sử. [http][http]                                                                                      |
| `PDA-AI-006`       | Tắt M1 chặn xử lý nhận diện khuôn mặt mới              | Một phần           | Kiểm admission/runtime guard và cấu hình bằng fixture. Chưa phát tín hiệu camera thật qua model. [ai-guard][ai-guard]                                         |
| `PDA-AI-006-02`    | M1 xử lý lại sau khi bật                               | Một phần           | Kiểm cờ commit tới query runtime và polygon giữ nguyên. Chưa chứng minh chạy lại model/cảnh báo đầy đủ. [http][http] [ai-guard][ai-guard]                     |
| `PDA-AI-008-02`    | M3 xử lý lại sau khi bật                               | Một phần           | Guard đã có test. Cần fixture chạy mẫu mới sau khi bật lại đúng module. [ai-guard][ai-guard]                                                                  |
| `PDA-AI-010-02`    | Camera có thể gửi quan sát M5 sau khi bật lại          | Một phần           | Guard đã có test. Cần fixture chạy mẫu mới sau khi bật lại đúng module. [ai-guard][ai-guard]                                                                  |

### UI và E2E đã thiết kế

| Mã ca             | Trường hợp                                       | Trạng thái          | Bằng chứng và phần còn thiếu                                                                                                                             |
| ----------------- | ------------------------------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PDA-JWT-015`     | Giữ phiên sau tải lại trang                      | Một phần            | Có logic session/callback. Chưa reload phiên JWT trên browser thật của app. [web-auth][web-auth]                                                         |
| `PDA-JWT-016`     | Đăng xuất và mở lại dashboard                    | Một phần            | Có cleanup logout và API thu hồi refresh. Chưa mở lại trang bảo vệ từ browser thật. [web-auth][web-auth] [http][http]                                    |
| `PDA-EVT-008`     | SSE thêm sự kiện vào dashboard                   | Một phần            | Có fixture EventSource, cập nhật, resume và cleanup. SSE local HTTP không thay cho ca browser mất mạng. [web-event][web-event] [http][http]              |
| `PDA-EVT-009`     | SSE cập nhật dòng có sẵn                         | Một phần            | Có fixture EventSource, cập nhật, resume và cleanup. SSE local HTTP không thay cho ca browser mất mạng. [web-event][web-event] [http][http]              |
| `PDA-EVT-010`     | SSE mất mạng và trở lại                          | Một phần            | Có fixture EventSource, cập nhật, resume và cleanup. SSE local HTTP không thay cho ca browser mất mạng. [web-event][web-event] [http][http]              |
| `PDA-EVT-013`     | SSE ngừng khi đăng xuất                          | Một phần            | Có fixture EventSource, cập nhật, resume và cleanup. SSE local HTTP không thay cho ca browser mất mạng. [web-event][web-event] [http][http]              |
| `PDA-EVT-007`     | Dashboard hộ chưa từng có sự kiện                | Một phần            | Suite dashboard có hành vi danh sách, thử lại và duyệt lịch sử. Chưa có assertion riêng cho từng lý do trống nêu trong workbook. [dashboard][dashboard]  |
| `PDA-EVT-007-02`  | Dashboard có dữ liệu nhưng bộ lọc không khớp     | Một phần            | Suite dashboard có hành vi danh sách, thử lại và duyệt lịch sử. Chưa có assertion riêng cho từng lý do trống nêu trong workbook. [dashboard][dashboard]  |
| `PDA-EVT-011`     | Đổi tab rồi trở lại sau SSE                      | Một phần            | Có fixture EventSource, cập nhật, resume và cleanup. SSE local HTTP không thay cho ca browser mất mạng. [web-event][web-event] [http][http]              |
| `PDA-CAM-001`     | Danh sách và lưới hiển thị cùng tập camera       | Một phần            | Chuyển list/grid, chọn tile hoặc vào màn camera có test component. Chưa đổi nhanh camera trong browser có luồng thật. [camera-ui][camera-ui]             |
| `PDA-CAM-019`     | Xem một camera rồi chuyển sang ca khác           | Một phần            | Chuyển list/grid, chọn tile hoặc vào màn camera có test component. Chưa đổi nhanh camera trong browser có luồng thật. [camera-ui][camera-ui]             |
| `PDA-CAM-002`     | Hộ chưa có camera                                | UI component đã phủ | Test component kiểm empty state của danh sách và lưới. [camera-empty][camera-empty]                                                                      |
| `PDA-MOB-001`     | Phát webcam sau trên iPhone qua HTTPS            | Cần môi trường      | Cần iPhone/Android thật qua HTTPS và Frigate nhận nguồn thật. [whip][whip]                                                                               |
| `PDA-MOB-001-02`  | Phát webcam trước trên iPhone                    | Cần môi trường      | Cần iPhone/Android thật qua HTTPS và Frigate nhận nguồn thật. [whip][whip]                                                                               |
| `PDA-MOB-002`     | Phát webcam trước trên Android qua HTTPS         | Cần môi trường      | Cần iPhone/Android thật qua HTTPS và Frigate nhận nguồn thật. [whip][whip]                                                                               |
| `PDA-MOB-002-02`  | Phát webcam sau trên Android                     | Cần môi trường      | Cần iPhone/Android thật qua HTTPS và Frigate nhận nguồn thật. [whip][whip]                                                                               |
| `PDA-MOB-003`     | Đổi webcam trước sang sau                        | Một phần            | Test component/media fixture cho đổi track, retry, pause/start và cleanup. Không dùng điện thoại thật. [webcam][webcam] [whip][whip]                     |
| `PDA-MOB-003-02`  | Xoay điện thoại dọc sang ngang khi phát          | Một phần            | Test component/media fixture cho đổi track, retry, pause/start và cleanup. Không dùng điện thoại thật. [webcam][webcam] [whip][whip]                     |
| `PDA-MOB-005`     | Mở webcam ở địa chỉ LAN qua HTTP                 | Một phần            | Có fixture quyền/capture và cleanup phần phiên. Chưa chạy hộp thoại hệ điều hành hoặc ngữ cảnh LAN HTTP thật. [webcam][webcam]                           |
| `PDA-MOB-007`     | ICE khi STUN/TURN không trả candidate            | UI component đã phủ | RTCPeerConnection fixture kiểm phát với host candidate khi không đợi hoàn tất ICE. [whip][whip]                                                          |
| `PDA-MOB-008`     | Bấm Dừng trong lúc đang phát webcam              | Một phần            | Test component/media fixture cho đổi track, retry, pause/start và cleanup. Không dùng điện thoại thật. [webcam][webcam] [whip][whip]                     |
| `PDA-MOB-008-02`  | Đăng xuất trong lúc đang phát webcam             | Một phần            | Dọn publisher khi stop và dọn trạng thái sau logout có test riêng. Chưa nối hai hành động trên điện thoại thật. [webcam][webcam] [web-auth][web-auth]    |
| `PDA-MOB-010`     | Khu vực camera và thao tác trong modal landscape | Cần môi trường      | Component có snapshot hành vi. Các kích thước cụ thể, orientation và cuộn modal cần browser/thiết bị. [dashboard][dashboard]                             |
| `PDA-MOB-009`     | Viewer desktop 1280×720                          | Cần môi trường      | Component có snapshot hành vi. Các kích thước cụ thể, orientation và cuộn modal cần browser/thiết bị. [dashboard][dashboard]                             |
| `PDA-MOB-009-02`  | Viewer desktop 1440×900                          | Cần môi trường      | Component có snapshot hành vi. Các kích thước cụ thể, orientation và cuộn modal cần browser/thiết bị. [dashboard][dashboard]                             |
| `PDA-MOB-009-03`  | Viewer mobile 360×800 dọc                        | Cần môi trường      | Component có snapshot hành vi. Các kích thước cụ thể, orientation và cuộn modal cần browser/thiết bị. [dashboard][dashboard]                             |
| `PDA-MOB-009-04`  | Viewer mobile 390×844 dọc                        | Cần môi trường      | Component có snapshot hành vi. Các kích thước cụ thể, orientation và cuộn modal cần browser/thiết bị. [dashboard][dashboard]                             |
| `PDA-MOB-009-05`  | Viewer mobile ngang                              | Cần môi trường      | Component có snapshot hành vi. Các kích thước cụ thể, orientation và cuộn modal cần browser/thiết bị. [dashboard][dashboard]                             |
| `PDA-MOB-004`     | Từ chối quyền camera                             | Một phần            | Có fixture quyền/capture và cleanup phần phiên. Chưa chạy hộp thoại hệ điều hành hoặc ngữ cảnh LAN HTTP thật. [webcam][webcam]                           |
| `PDA-MOB-011`     | Chuyển tab Caregiver giữ live                    | Một phần            | Giữ grid và receiver khi rời tab có fixture. Chưa đo <200 ms hoặc ghi POST /whep trên browser thật. [dashboard][dashboard] [reader][reader]              |
| `PDA-MOB-004-02`  | Cấp lại quyền camera sau khi đã từ chối          | Một phần            | Có fixture quyền/capture và cleanup phần phiên. Chưa chạy hộp thoại hệ điều hành hoặc ngữ cảnh LAN HTTP thật. [webcam][webcam]                           |
| `PDA-MOB-006`     | WHIP reconnect khi lỗi mạng thoáng qua           | Một phần            | Test component/media fixture cho đổi track, retry, pause/start và cleanup. Không dùng điện thoại thật. [webcam][webcam] [whip][whip]                     |
| `PDA-LIVE-009`    | Đo frame đầu khi mở dashboard lạnh               | Cần môi trường      | Cần đo cold first frame trên browser với nguồn phát thực. [reader][reader]                                                                               |
| `PDA-LIVE-009-02` | Dọn WebRTC sau khi tắt camera                    | Một phần            | Có test dọn reader khi tắt camera/logout. Chưa kiểm WebRTC internals trên browser thật. [reader][reader] [layer][layer]                                  |
| `PDA-LIVE-009-03` | Dọn WebRTC sau đăng xuất                         | Một phần            | Có test dọn reader khi tắt camera/logout. Chưa kiểm WebRTC internals trên browser thật. [reader][reader] [layer][layer]                                  |
| `PDA-BOX-008`     | Box khớp tỉ lệ khi đổi kích thước tile           | UI component đã phủ | Kiểm cùng lớp box trên nhiều màn hình và chuẩn hóa fit từng loại nguồn trong fixture. [layer][layer] [tracker][tracker]                                  |
| `PDA-COG-001`     | Đăng nhập bằng tài khoản Cognito đã liên kết     | Một phần            | Kiểm login/callback và dữ liệu liên kết qua HTTP fixture; chưa chạy Hosted UI hoặc màn admin với user pool thật. [web-cognito][web-cognito] [http][http] |
| `PDA-COG-012`     | UI quản trị hiển thị email Cognito liên kết      | Một phần            | Kiểm login/callback và dữ liệu liên kết qua HTTP fixture; chưa chạy Hosted UI hoặc màn admin với user pool thật. [web-cognito][web-cognito] [http][http] |
| `PDA-RBAC-008`    | Đổi tài khoản trên cùng trình duyệt              | Một phần            | Layout cache cách ly tài khoản. Chưa chạy cùng trình duyệt qua hai lần đăng nhập và các tài nguyên media. [dashboard][dashboard]                         |
| `PDA-AWS-007-02`  | Web hiển thị cảnh báo còn chờ                    | Một phần            | Có UI nhãn trạng thái và outcome riêng, chưa có một ca browser chạy xuyên DB. [web-notify][web-notify] [notify][notify]                                  |
| `PDA-AWS-007-03`  | Web hiển thị cảnh báo lỗi cuối                   | Một phần            | Có UI nhãn trạng thái và outcome riêng, chưa có một ca browser chạy xuyên DB. [web-notify][web-notify] [notify][notify]                                  |
| `PDA-AWS-015`     | Người được cấp quyền mở deep link email          | Sai khác            | Email chỉ chứa app.origin và mã event, chưa có đường dẫn trực tiếp đến event như workbook. [formatter][formatter]                                        |
| `PDA-AWS-015-02`  | Người ngoài quyền mở deep link email             | Sai khác            | Email chỉ chứa app.origin và mã event, chưa có đường dẫn trực tiếp đến event như workbook. [formatter][formatter]                                        |
| `PDA-PHONE-008`   | Phần số cá nhân chỉ lưu liên hệ                  | Một phần            | Kiểm lưu số và smsAvailable/callAvailable=false. Chưa chạy cả thao tác lưu qua browser thật. [web-settings][web-settings] [http][http]                   |
| `PDA-AI-013`      | UI báo lỗi khi lưu cờ AI thất bại                | UI component đã phủ | Kiểm lỗi lưu, giữ draft và hiển thị trạng thái module khả dụng theo response fixture. [web-ai][web-ai]                                                   |
| `PDA-AI-011`      | Quản lý khuôn mặt khi tắt M1                     | Một phần            | Có guard hoặc CRUD liên quan. Chưa chạy đủ thao tác giao diện khi từng module tương ứng tắt. [web-ai][web-ai] [ai-guard][ai-guard]                       |
| `PDA-AI-011-02`   | Quản lý vùng nghỉ khi tắt M2a                    | Một phần            | Có guard hoặc CRUD liên quan. Chưa chạy đủ thao tác giao diện khi từng module tương ứng tắt. [web-ai][web-ai] [ai-guard][ai-guard]                       |
| `PDA-AI-011-03`   | Quản lý vùng cấm khi tắt M4                      | Một phần            | Có guard hoặc CRUD liên quan. Chưa chạy đủ thao tác giao diện khi từng module tương ứng tắt. [web-ai][web-ai] [ai-guard][ai-guard]                       |
| `PDA-AI-011-04`   | Quản lý lịch khi tắt M5                          | Một phần            | Có guard hoặc CRUD liên quan. Chưa chạy đủ thao tác giao diện khi từng module tương ứng tắt. [web-ai][web-ai] [ai-guard][ai-guard]                       |
| `PDA-AI-013-02`   | Hiển thị module chưa khả dụng                    | UI component đã phủ | Kiểm lỗi lưu, giữ draft và hiển thị trạng thái module khả dụng theo response fixture. [web-ai][web-ai]                                                   |

### Ca API và bằng chứng UT/IT tương ứng

| Mã ca              | Trường hợp                                           | Trạng thái         | Bằng chứng và phần còn thiếu                                                                                                          |
| ------------------ | ---------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `PDA-JWT-001`      | Đăng nhập bằng email và mật khẩu đúng                | IT đã phủ          | HTTP với Argon2, JWT, cookie thật và PostgreSQL riêng. [http][http]                                                                   |
| `PDA-JWT-002`      | Chuẩn hóa chữ hoa trong email                        | IT đã phủ          | HTTP với Argon2, JWT, cookie thật và PostgreSQL riêng. [http][http]                                                                   |
| `PDA-JWT-004-03`   | Gửi body trống                                       | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-004-05`   | Password kiểu số                                     | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-007-02`   | Email chưa đăng ký                                   | IT đã phủ          | HTTP trả cùng phản hồi 401 cho sai mật khẩu, user chưa tồn tại và user đã vô hiệu. [http][http]                                       |
| `PDA-JWT-011-03`   | Gửi refresh token vào vị trí access token            | IT đã phủ          | HTTP với Argon2, JWT, cookie thật và PostgreSQL riêng. [http][http]                                                                   |
| `PDA-JWT-012`      | Refresh luân chuyển token                            | IT đã phủ          | HTTP với Argon2, JWT, cookie thật và PostgreSQL riêng. [http][http]                                                                   |
| `PDA-JWT-004`      | Bỏ trường email                                      | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-004-02`   | Bỏ trường password                                   | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-004-04`   | Password rỗng                                        | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-005`      | Email sai định dạng                                  | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-005-02`   | Email kiểu số                                        | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-005-03`   | Email null                                           | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-007`      | Sai mật khẩu                                         | IT đã phủ          | HTTP trả cùng phản hồi 401 cho sai mật khẩu, user chưa tồn tại và user đã vô hiệu. [http][http]                                       |
| `PDA-JWT-014`      | Refresh thiếu cookie                                 | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-JWT-006`      | Password 7 ký tự                                     | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-006-02`   | Password đúng 8 ký tự                                | Một phần           | Chấp nhận sát biên trong DTO. Chưa seed mật khẩu 8/128 ký tự để thử login HTTP. [validator][validator]                                |
| `PDA-JWT-006-03`   | Password đúng 128 ký tự                              | Một phần           | Chấp nhận sát biên trong DTO. Chưa seed mật khẩu 8/128 ký tự để thử login HTTP. [validator][validator]                                |
| `PDA-JWT-006-04`   | Password 129 ký tự                                   | UT đã phủ          | Validation đúng trường cho từng đầu vào workbook. [validator][validator]                                                              |
| `PDA-JWT-007-03`   | Tài khoản đã vô hiệu                                 | IT đã phủ          | HTTP trả cùng phản hồi 401 cho sai mật khẩu, user chưa tồn tại và user đã vô hiệu. [http][http]                                       |
| `PDA-JWT-011`      | GET hồ sơ không có Bearer                            | IT đã phủ          | HTTP với Argon2, JWT, cookie thật và PostgreSQL riêng. [http][http]                                                                   |
| `PDA-JWT-011-02`   | GET hồ sơ với access token hết hạn                   | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-JWT-014-02`   | Refresh đã quá hạn                                   | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-JWT-014-03`   | Refresh sau logout                                   | IT đã phủ          | HTTP với Argon2, JWT, cookie thật và PostgreSQL riêng. [http][http]                                                                   |
| `PDA-EVT-001`      | Danh sách mặc định có dữ liệu                        | IT đã phủ          | API trả pageSize và số dòng đúng theo fixture. Có trang thiếu dòng, trang vượt giới hạn và đối chiếu ID. [http][http]                 |
| `PDA-EVT-005`      | Kết hợp filter loại, camera và thời gian             | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EVT-005-02`   | Lọc riêng theo camera                                | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EVT-005-03`   | Lọc riêng theo từng loại sự kiện                     | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EVT-005-04`   | Lọc theo nhiều eventType                             | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EVT-005-05`   | Thứ tự khi hai sự kiện cùng detectedAt               | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EVT-006-03`   | eventType ngoài tập hợp                              | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-006-04`   | urgentFirst không phải boolean                       | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-006`      | cameraId sai UUID                                    | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-006-02`   | from sai ISO date                                    | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-002`      | pageSize=1                                           | IT đã phủ          | API trả pageSize và số dòng đúng theo fixture. Có trang thiếu dòng, trang vượt giới hạn và đối chiếu ID. [http][http]                 |
| `PDA-EVT-002-02`   | pageSize=100                                         | IT đã phủ          | API trả pageSize và số dòng đúng theo fixture. Có trang thiếu dòng, trang vượt giới hạn và đối chiếu ID. [http][http]                 |
| `PDA-EVT-003`      | page=0                                               | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-003-02`   | page là số thập phân                                 | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-003-03`   | pageSize=0                                           | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-003-04`   | pageSize=101                                         | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-003-05`   | pageSize là chữ                                      | UT đã phủ          | Chạy validator của query DTO theo mỗi trường hợp. [validator][validator]                                                              |
| `PDA-EVT-004`      | Trang cuối thiếu số dòng                             | IT đã phủ          | API trả pageSize và số dòng đúng theo fixture. Có trang thiếu dòng, trang vượt giới hạn và đối chiếu ID. [http][http]                 |
| `PDA-EVT-004-02`   | Vượt trang cuối                                      | IT đã phủ          | API trả pageSize và số dòng đúng theo fixture. Có trang thiếu dòng, trang vượt giới hạn và đối chiếu ID. [http][http]                 |
| `PDA-CAM-003`      | Tạo camera theo luồng hộ gia đình                    | IT đã phủ          | Tạo camera qua route hộ, đọc lại và đối chiếu quyền hộ khác. [http][http]                                                             |
| `PDA-CAM-008`      | Thử RTSP thành công mà chưa lưu                      | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-CAM-008-02`   | Probe RTSP nguồn có hỗ trợ UDP                       | Một phần           | DTO cho phép UDP, ca UDP với nguồn phát thật chưa chạy. [validator][validator]                                                        |
| `PDA-CAM-014`      | Upload video MP4 với phát lặp                        | Một phần           | Multipart lưu loop=true và thay file được. Phát lặp qua EOF chưa có bằng chứng. [http][http]                                          |
| `PDA-CAM-016-03`   | Upload định dạng không được hỗ trợ                   | IT đã phủ          | HTTP multipart thiếu file hoặc sai đuôi bị từ chối. File đã lưu vẫn giữ nguyên. [http][http]                                          |
| `PDA-CAM-009`      | Thử nguồn với scheme HTTPS                           | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-009-02`   | Thử nguồn với URL RTSP thiếu host                    | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-009-03`   | Thử nguồn với transport ngoài enum                   | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-010`      | RTSP không truy cập được                             | IT đã phủ          | ffprobe thật trả không kết nối được khi path chưa có publisher. [rtsp][rtsp]                                                          |
| `PDA-CAM-016`      | Upload thiếu trường file                             | IT đã phủ          | HTTP multipart thiếu file hoặc sai đuôi bị từ chối. File đã lưu vẫn giữ nguyên. [http][http]                                          |
| `PDA-CAM-004`      | fps=0                                                | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-004-02`   | fps=1                                                | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-004-03`   | fps=30                                               | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-004-04`   | fps=31                                               | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-004-05`   | fps là số thập phân                                  | UT đã phủ          | Kiểm DTO thật tại các biên FPS, URL và transport. [validator][validator]                                                              |
| `PDA-CAM-016-02`   | Upload file rỗng                                     | Sai khác           | Tệp MP4 rỗng trả HTTP 201 trong khi workbook yêu cầu 400. Đã lưu ca it.failing. [http][http]                                          |
| `PDA-CAM-017`      | Upload đúng 524288000 byte                           | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-CAM-017-02`   | Upload 524288001 byte                                | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-CAM-005`      | Tắt camera khi đang có nguồn                         | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-CAM-006`      | Bật lại camera đã tắt                                | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-LIVE-001`     | Cấp URL đọc ngắn hạn cho camera được cấp             | Một phần           | Token/callback và hành vi WHEP có test từng chặng. Chưa chạy browser thật có live. [http][http] [reader][reader]                      |
| `PDA-LIVE-006`     | Không mở live mới khi camera đã tắt                  | Một phần           | Kiểm camera bị tắt và quyền đọc qua boundary fixture. Chưa phát video rồi đổi permission trong browser. [reader][reader] [http][http] |
| `PDA-LIVE-006-02`  | Từ chối live mới khi chưa cấp quyền                  | Một phần           | Kiểm camera bị tắt và quyền đọc qua boundary fixture. Chưa phát video rồi đổi permission trong browser. [reader][reader] [http][http] |
| `PDA-COG-002`      | Access token Cognito đúng loại                       | Một phần           | Verifier kiểm JWT ký offline, pool/clientId/exp/token_use. Chưa lấy token từ AWS QA thật. [verify-cognito][verify-cognito]            |
| `PDA-COG-005`      | Admin tạo tài khoản ứng dụng                         | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-011`      | Admin JWT local thử tạo user liên kết Cognito        | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-003-02`   | Access token từ app client QA khác                   | Một phần           | Verifier kiểm JWT ký offline, pool/clientId/exp/token_use. Chưa lấy token từ AWS QA thật. [verify-cognito][verify-cognito]            |
| `PDA-COG-007`      | Tạo user với tên chỉ có khoảng trắng                 | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-007-02`   | Tạo user với tên dài 121 ký tự                       | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-007-03`   | Tạo user với role không thuộc enum                   | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-007-04`   | Tạo user con với Cognito sub có khoảng trắng         | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-007-05`   | Tạo user với tên dài đúng 120 ký tự                  | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-007-06`   | Tạo user với email sai cú pháp                       | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-008-02`   | Danh sách users với pageSize=101                     | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-COG-002-02`   | ID token Cognito ở vị trí Bearer                     | Một phần           | Verifier kiểm JWT ký offline, pool/clientId/exp/token_use. Chưa lấy token từ AWS QA thật. [verify-cognito][verify-cognito]            |
| `PDA-COG-003`      | Access token từ user pool QA khác                    | Một phần           | Verifier kiểm JWT ký offline, pool/clientId/exp/token_use. Chưa lấy token từ AWS QA thật. [verify-cognito][verify-cognito]            |
| `PDA-COG-003-03`   | Access token Cognito đã hết hạn                      | Một phần           | Verifier kiểm JWT ký offline, pool/clientId/exp/token_use. Chưa lấy token từ AWS QA thật. [verify-cognito][verify-cognito]            |
| `PDA-COG-004`      | User Cognito chưa liên kết với ứng dụng              | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-006`      | Tạo người dùng trùng email                           | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-006-02`   | Tạo người dùng trùng Cognito sub                     | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-008`      | Danh sách theo vai trò với pageSize=1                | Một phần           | Kiểm filter list Viewer và liên kết email. Chưa so đủ hai trang pageSize=1 theo workbook. [http][http]                                |
| `PDA-COG-009`      | Admin đổi vai trò của người khác và ghi audit        | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-010`      | Admin tự đổi vai trò                                 | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-010-02`   | Admin đổi vai trò của user không tồn tại             | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-COG-011-02`   | Admin JWT local thử đổi role tài khoản khác          | IT đã phủ          | HTTP + PostgreSQL ghi liên kết, đổi role, phát hiện trùng và audit; claims Cognito do fixture cung cấp. [http][http]                  |
| `PDA-RBAC-001-04`  | Caregiver đọc danh sách users của Admin              | IT đã phủ          | Viewer và Caregiver đều bị 403 ở GET, POST, PATCH role. Vai trò trong DB giữ nguyên. [http][http]                                     |
| `PDA-RBAC-001-05`  | Caregiver tạo tài khoản qua API Admin                | IT đã phủ          | Viewer và Caregiver đều bị 403 ở GET, POST, PATCH role. Vai trò trong DB giữ nguyên. [http][http]                                     |
| `PDA-RBAC-003`     | Viewer đọc chi tiết camera được cấp                  | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-006`     | Viewer đọc snapshot camera được cấp                  | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-RBAC-006-03`  | Viewer mở clip camera được cấp                       | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-001`     | Viewer đọc danh sách users của Admin                 | IT đã phủ          | Viewer và Caregiver đều bị 403 ở GET, POST, PATCH role. Vai trò trong DB giữ nguyên. [http][http]                                     |
| `PDA-RBAC-001-02`  | Viewer tạo tài khoản qua API Admin                   | IT đã phủ          | Viewer và Caregiver đều bị 403 ở GET, POST, PATCH role. Vai trò trong DB giữ nguyên. [http][http]                                     |
| `PDA-RBAC-001-03`  | Viewer đổi vai trò qua API Admin                     | IT đã phủ          | Viewer và Caregiver đều bị 403 ở GET, POST, PATCH role. Vai trò trong DB giữ nguyên. [http][http]                                     |
| `PDA-RBAC-001-06`  | Caregiver đổi role qua API Admin                     | IT đã phủ          | Viewer và Caregiver đều bị 403 ở GET, POST, PATCH role. Vai trò trong DB giữ nguyên. [http][http]                                     |
| `PDA-RBAC-002`     | Caregiver thấy camera thuộc hộ mình                  | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-RBAC-002-02`  | Viewer chỉ thấy camera đã cấp                        | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-003-02`  | Viewer thử đọc camera chưa được cấp trong cùng hộ    | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-RBAC-003-03`  | Viewer thử xem polygon camera của hộ khác            | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-003-04`  | Viewer đọc polygon camera đã cấp                     | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-RBAC-004`     | Viewer sửa nguồn camera đã được quyền xem            | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-004-02`  | Viewer yêu cầu session publish                       | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-005`     | Viewer đọc chi tiết event được phép                  | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-005-02`  | Viewer đọc chi tiết event ngoài quyền                | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-005-03`  | Viewer đọc danh sách thông báo của event ngoài quyền | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-006-02`  | Viewer đọc snapshot camera ngoài quyền               | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-RBAC-006-04`  | Viewer mở clip camera ngoài quyền                    | IT đã phủ          | JWT, guard và PostgreSQL thật. Clip được trả từ archive fixture. [http][http]                                                         |
| `PDA-EMAIL-001`    | Đăng ký email nhận cảnh báo lần đầu                  | IT đã phủ          | Đăng ký email chờ qua API, độc lập theo user với SNS fixture. [http][http]                                                            |
| `PDA-EMAIL-002`    | Bỏ email khi kích hoạt                               | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EMAIL-002-02` | Chuẩn hóa email có khoảng trắng và chữ hoa           | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EMAIL-009`    | Bật email khi chưa cấu hình SNS                      | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EMAIL-011`    | Cài đặt email độc lập theo người dùng                | IT đã phủ          | Đăng ký email chờ qua API, độc lập theo user với SNS fixture. [http][http]                                                            |
| `PDA-EMAIL-003`    | Email nhận cảnh báo sai cú pháp                      | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EMAIL-003-02` | Email nhận cảnh báo dài hơn 254 ký tự                | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-EMAIL-003-03` | enabled gửi dạng chuỗi                               | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-PHONE-001`    | Lưu số Việt Nam từ cài đặt cảnh báo                  | IT đã phủ          | Đồng bộ hai chiều và xóa số ở PostgreSQL qua API hồ sơ/cài đặt. [http][http]                                                          |
| `PDA-PHONE-002`    | Chuẩn hóa số nội địa có khoảng trắng                 | UT đã phủ          | Chuẩn hóa mã quốc gia/khoảng trắng và từ chối ký tự không hợp lệ. [validator][validator]                                              |
| `PDA-PHONE-002-02` | Giữ mã +84 khi số có khoảng trắng                    | UT đã phủ          | Chuẩn hóa mã quốc gia/khoảng trắng và từ chối ký tự không hợp lệ. [validator][validator]                                              |
| `PDA-PHONE-002-03` | Giữ số quốc tế ngoài Việt Nam                        | UT đã phủ          | Chuẩn hóa mã quốc gia/khoảng trắng và từ chối ký tự không hợp lệ. [validator][validator]                                              |
| `PDA-PHONE-004-02` | Số điện thoại có dấu gạch                            | UT đã phủ          | Chuẩn hóa mã quốc gia/khoảng trắng và từ chối ký tự không hợp lệ. [validator][validator]                                              |
| `PDA-PHONE-005`    | Cập nhật số từ hồ sơ                                 | IT đã phủ          | Đồng bộ hai chiều và xóa số ở PostgreSQL qua API hồ sơ/cài đặt. [http][http]                                                          |
| `PDA-PHONE-006`    | Xóa số bằng null                                     | IT đã phủ          | Đồng bộ hai chiều và xóa số ở PostgreSQL qua API hồ sơ/cài đặt. [http][http]                                                          |
| `PDA-PHONE-006-02` | Xóa số bằng khoảng trắng                             | IT đã phủ          | Đồng bộ hai chiều và xóa số ở PostgreSQL qua API hồ sơ/cài đặt. [http][http]                                                          |
| `PDA-PHONE-004`    | Số điện thoại chứa chữ                               | UT đã phủ          | Chuẩn hóa mã quốc gia/khoảng trắng và từ chối ký tự không hợp lệ. [validator][validator]                                              |
| `PDA-PHONE-007`    | Bỏ trường phone khi cập nhật flags                   | IT đã phủ          | Đồng bộ hai chiều và xóa số ở PostgreSQL qua API hồ sơ/cài đặt. [http][http]                                                          |
| `PDA-PHONE-007-02` | Bỏ trường phone khi hồ sơ cũng chưa có số            | Chưa phủ trực tiếp | Chưa gắn một ca tự động đủ trực tiếp với đúng đầu vào và kết quả của dòng này.                                                        |
| `PDA-PHONE-004-03` | Số điện thoại gửi bằng số JSON                       | IT đã phủ          | Controller HTTP fixture từ chối số JSON trong DTO. [prefs-http][prefs-http]                                                           |
| `PDA-AI-001`       | Hộ mới trả mặc định bật 5 module                     | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-002`       | Lưu tổ hợp toggle và đọc lại                         | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-004-05`    | Viewer đọc cờ AI của hộ                              | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-004-07`    | Caregiver đọc cờ của hộ                              | Một phần           | GET/PUT Caregiver vượt guard và lưu được trong HTTP; các bài tập kiểm cờ bao quát response no-store. [http][http]                     |
| `PDA-AI-004-08`    | Caregiver cập nhật cờ của hộ                         | Một phần           | GET/PUT Caregiver vượt guard và lưu được trong HTTP; các bài tập kiểm cờ bao quát response no-store. [http][http]                     |
| `PDA-AI-004`       | GET module AI chưa đăng nhập                         | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-004-02`    | PUT module AI chưa đăng nhập                         | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-002-02`    | Lưu cả năm cờ bằng false                             | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-002-03`    | Lưu cả năm cờ bằng true sau khi từng tắt             | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-003`       | PUT thiếu cờ m4Zone                                  | UT đã phủ          | 5 boolean bắt buộc, không nhận null hoặc chuỗi. [validator][validator]                                                                |
| `PDA-AI-003-02`    | PUT cờ AI bằng null                                  | UT đã phủ          | 5 boolean bắt buộc, không nhận null hoặc chuỗi. [validator][validator]                                                                |
| `PDA-AI-003-03`    | PUT cờ AI bằng chuỗi                                 | UT đã phủ          | 5 boolean bắt buộc, không nhận null hoặc chuỗi. [validator][validator]                                                                |
| `PDA-AI-004-03`    | Admin đọc cờ AI của hộ                               | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-004-04`    | Admin sửa cờ AI của hộ                               | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |
| `PDA-AI-004-06`    | Viewer sửa cờ AI của hộ                              | IT đã phủ          | Kiểm mặc định, tổ hợp cờ, matrix quyền và dữ liệu theo hộ. [http][http]                                                               |

### Hiệu năng trong workbook

| Mã ca             | Trường hợp                                 | Trạng thái       | Bằng chứng và phần còn thiếu                                           |
| ----------------- | ------------------------------------------ | ---------------- | ---------------------------------------------------------------------- |
| `PDA-PERF-001`    | Tải API sự kiện với trang nhỏ              | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-001-02` | Tải API sự kiện với trang lớn              | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-002`    | Tải API đọc danh sách camera               | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-002-02` | Tải API cấp URL đọc camera                 | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-003`    | Tải API đăng nhập JWT local                | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-004`    | Độ trễ từ phát hiện tới dashboard dưới tải | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-005`    | Độ trễ hàng đợi cảnh báo khi tải tăng      | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |
| `PDA-PERF-006`    | Ảnh hưởng tải API lên frame đầu camera     | Ngoài vòng UT/IT | Giữ trong kế hoạch k6 của workbook. Tác vụ này tập trung vào UT và IT. |

[validator]: ../../apps/orchestrator/test/pda-input-boundaries.spec.ts
[auth]: ../../apps/orchestrator/test/auth.service.spec.ts
[tracker]: ../../apps/web/src/components/cameras/__tests__/live-person-tracker.spec.ts
[clock]: ../../apps/web/src/components/cameras/__tests__/camera-signals.spec.tsx
[formatter]: ../../apps/orchestrator/test/notification-cloud-email.spec.ts
[http]: ../../apps/orchestrator/test/pda-http.integration.spec.ts
[rtsp]: ../../apps/orchestrator/test/pda-rtsp.integration.spec.ts
[ffmpeg]: ../../apps/orchestrator/test/ffmpeg-source-runner.spec.ts
[runner-ui]: ../../apps/web/src/components/cameras/__tests__/camera-view-consistency.spec.tsx
[camera-state]: ../../apps/orchestrator/test/camera-state.repository.integration.spec.ts
[mqtt]: ../../apps/orchestrator/test/mqtt-db.integration.spec.ts
[layer]: ../../apps/web/src/components/cameras/__tests__/camera-view-consistency.spec.tsx
[notify]: ../../apps/orchestrator/test/notification-cloud.integration.spec.ts
[sender]: ../../services/aws-workers/sender/test_handler.py
[ai-guard]: ../../apps/orchestrator/test/household-ai-modules-locks.spec.ts
[web-auth]: ../../apps/web/src/hooks/useAuth.spec.ts
[web-event]: ../../apps/web/src/lib/events-client.spec.ts
[dashboard]: ../../apps/web/src/components/dashboard/DashboardView.spec.tsx
[camera-ui]: ../../apps/web/src/components/cameras/__tests__/CameraView.spec.tsx
[camera-empty]: ../../apps/web/src/components/cameras/__tests__/CameraGridView.spec.tsx
[frigate-sync]: ../../apps/orchestrator/test/frigate-sync.service.spec.ts
[whip]: ../../apps/web/src/components/cameras/__tests__/webcam-publish.spec.ts
[webcam]: ../../apps/web/src/components/cameras/__tests__/webcam-continuity.spec.tsx
[reader]: ../../apps/web/src/components/cameras/__tests__/camera-reader.spec.ts
[web-cognito]: ../../apps/web/src/lib/cognito-password-login.spec.ts
[web-notify]: ../../apps/web/src/components/events/EventNotifications.spec.tsx
[web-settings]: ../../apps/web/src/components/settings/AlertDeliverySettings.spec.tsx
[web-ai]: ../../apps/web/src/components/household/AiModulesSettings.spec.tsx
[verify-cognito]: ../../apps/orchestrator/test/cognito-verifier.spec.ts
[prefs-http]: ../../apps/orchestrator/test/notification-cloud.settings-api.spec.ts
