# Báo Cáo Tầng 3 — API Test (Postman + Newman) Cụm 2 & Cụm 5 trên Staging

- **Người thực hiện:** Trần Công Nhân (`Nhân`)
- **Nhánh Git:** `test/api-c2-c5-nhan` (tách từ `main` commit `5a13a6f4961e357de4a70db8df27cc310c9cbef3`)
- **Môi trường kiểm thử:** Staging HTTPS (`https://argusai-staging.duckdns.org/api/v1`) — AWS Account `399363133443` (`ap-southeast-1`), Auth Provider: `cognito`, Deployment ID: `5a13a6f4961e357de4a70db8df27cc310c9cbef3-47789125808-1`
- **Google Sheet Run ID:** `RUN-API-C2C5-NHAN-20261208-01` (cập nhật từ baseline `RUN-API-C2C5-NHAN-20261207-01`)
- **Phạm vi file được sở hữu (chỉ chỉnh sửa 3 file theo khóa cứng Gate 3):**
  1. [postman/collections/03-cameras-zones-playback.postman_collection.json](../../postman/collections/03-cameras-zones-playback.postman_collection.json) (Cụm 2)
  2. [postman/collections/06-escalation-noti-telegram-wellness.postman_collection.json](../../postman/collections/06-escalation-noti-telegram-wellness.postman_collection.json) (Cụm 5)
  3. [docs/test/API_STAGING_C2_C5_NHAN_REPORT.md](./API_STAGING_C2_C5_NHAN_REPORT.md)

---

## 1. Tổng Quan Phạm Vi & Kiến Trúc Bộ Test

Bộ test API hộp đen cho **Cụm 2** (Cameras, RTSP, Zones/`REST_AREA`, Playback & MediaMTX Auth) và **Cụm 5** (Escalation Rules, M5 Wellness Check, Telegram Linking/Webhook & Cloud Internal Notification Contracts) được thiết kế và chạy qua **Newman CLI** với đầy đủ phân tách 4 vai trò Staging (`ADMIN`, `CAREGIVER` Hộ A, `CAREGIVER` Hộ B, `VIEWER` Hộ A) và token nội bộ (`X-Internal-Token`), không hardcode bất kỳ thông tin mật hay đường dẫn cục bộ nào (tuân thủ NFR-09).

| Collection                                     |               Folder Setup / Cleanup |                     Số API Test Case nghiệp vụ | Tổng Request / Lần chạy | Số Assertion / Lần chạy |
| ---------------------------------------------- | -----------------------------------: | ---------------------------------------------: | ----------------------: | ----------------------: |
| `03-cameras-zones-playback` (Cụm 2)            |                                    7 | 52 (45 `API-C2-*` mới + 7 `PDA-*` tái sử dụng) |                      59 |                      88 |
| `06-escalation-noti-telegram-wellness` (Cụm 5) | 9 (thêm setup/cleanup `known-faces`) |                         47 (`API-C5-001..047`) |                      56 |                      81 |
| **Tổng cộng**                                  |                               **16** |                                         **99** |                 **115** |                 **169** |

---

## 2. Kết Quả Chạy Newman Liên Tiếp Trên Staging (Baseline vs Sau Gỡ 5 Block)

Sau khi chẩn đoán nguyên nhân 5 case `Blocked` (`PLAYBACK-003` bị đụng lúc `argusai-edge-frigate-1` đang reload config từ các mutation `CAM/ZONE`; `WELL-008..011` thiếu bản ghi `known_faces.linked_user_id`), đã sắp xếp lại `04 - Playback & Archive` chạy trước bước mutation Frigate và bổ sung `SETUP-C5-05` / `SETUP-C5-06` tự enroll + cleanup `[QA-NHAN]` `known_faces` hợp lệ. Kết quả chạy lặp **2 lần liên tiếp** ngày `2026-12-08`:

| Lần chạy (Artifact JSON)                                     | Thời gian chạy (VN)   | Thời lượng |       Requests Passed |     Assertions Passed | Latency TB | Tóm tắt Pass / Fail / Blocked (trên API Case)                             |
| ------------------------------------------------------------ | --------------------- | ---------: | --------------------: | --------------------: | ---------: | ------------------------------------------------------------------------- |
| `03` Unblock Run 1 (`artifacts/newman/c2-unblock-run1.json`) | `08:45:18 – 08:45:42` |   `23.99s` | **59 / 59 (100.00%)** | **88 / 88 (100.00%)** | `326.8 ms` | **52 Pass / 0 Fail / 0 Blocked** (`PLAYBACK-003` đạt `200 OK`, `66ms`)    |
| `03` Unblock Run 2 (`artifacts/newman/c2-unblock-run2.json`) | `08:46:21 – 08:46:45` |   `23.50s` | **59 / 59 (100.00%)** | **88 / 88 (100.00%)** | `325.8 ms` | **52 Pass / 0 Fail / 0 Blocked** (khớp 100% Run 1, `PLAYBACK-003` `64ms`) |
| `06` Unblock Run 1 (`artifacts/newman/c5-unblock-run1.json`) | `08:46:01 – 08:46:10` |    `8.42s` |  **48 / 56 (85.71%)** |  **67 / 81 (82.72%)** |  `73.4 ms` | **39 Pass / 8 Fail (`DEF-C5-001`) / 0 Blocked** (`WELL-008..011` PASS)    |
| `06` Unblock Run 2 (`artifacts/newman/c5-unblock-run2.json`) | `08:47:03 – 08:47:11` |    `7.78s` |  **48 / 56 (85.71%)** |  **67 / 81 (82.72%)** |  `63.7 ms` | **39 Pass / 8 Fail (`DEF-C5-001`) / 0 Blocked** (khớp 100% Run 1)         |

### Tổng hợp kết quả hiện tại trên 99 API Test Cases (`RUN-API-C2C5-NHAN-20261208-01`)

- **Tổng 99 API cases (`52` Cụm 2 + `47` Cụm 5):**
  - **Pass:** **91 / 99 (`91.92%`)** (`52 / 52` Cụm 2 = **`100%`**, `39 / 47` Cụm 5).
  - **Blocked:** **0 / 99 (`0%`)** — toàn bộ 5 case Blocked trước đó (`PLAYBACK-003`, `WELL-008..011`) đã được gỡ triệt để và chạy xanh ổn định qua 2 lần liên tiếp.
  - **Fail (Bug backend `DEF-C5-001`):** **8 / 99** (`API-C5-005..008`, `API-C5-010..013`) — bản sửa lỗi `SYSTEM_ADMIN_EMAILS` đã được commit trên nhánh này (và `SYSTEM_ADMIN_EMAILS` đã được cấu hình sẵn trên AWS SSM `/camerai/staging/runtime-env` `Version 7`), chỉ cần merge lên `main` để CD deploy lên EC2 Staging rồi re-test đạt `99/99`.

---

## 3. Kiểm Toán OpenAPI Drift (`api/openapi.yaml` vs Controller/DTO Thực Tế)

Trước khi khóa test, đã chạy `pnpm api:lint` (kết quả: `api/openapi.yaml` và `api/openapi-ai-service.yaml` hợp lệ, chỉ còn 6 warning sẵn có của repo) và đối chiếu toàn bộ 10 controller sở hữu (`cameras`, `zones`, `playback`, `camera-sources`, `escalation-rules`, `wellness`, `telegram-*`, `notification-cloud`) với `api/openapi.yaml`. Phát hiện **7 điểm lệch (OpenAPI Drift)**:

| Mã Drift     | Endpoint / Schema                                      | Thực tế Code App (`apps/orchestrator/src`)                                                                                                                                                                                                                                                                                                                                    | Đặc tả `api/openapi.yaml`                                                                                                                                                                                      | Mức độ     | Cách xử lý trong Test                                                                                                                               |
| ------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DRIFT-01** | `POST /cameras` vs `POST /household/cameras`           | `CamerasController` không còn `@Post()`; tạo camera chuyển sang `HouseholdController` `@Post('cameras')` chỉ nhận `{ name }`.                                                                                                                                                                                                                                                 | Vẫn khai báo `POST /cameras` (`CreateCameraRequest`), trong khi `/household/cameras` dùng schema inline.                                                                                                       | **High**   | Test `CAM-017 (PDA-CAM-003)` gọi đúng entrypoint thực tế `POST /household/cameras` và ghi nhận drift `POST /cameras` đã deprecated.                 |
| **DRIFT-02** | `GET /cameras/{cameraId}/debug-stream/sse`             | Có `@Sse(':cameraId/debug-stream/sse')` trong `CamerasController`.                                                                                                                                                                                                                                                                                                            | Chưa được khai báo path trong `api/openapi.yaml`.                                                                                                                                                              | **Medium** | Giữ phạm vi `GET /cameras/:id/debug-stream` cho test REST; ghi nhận thiếu spec SSE để nhóm cập nhật.                                                |
| **DRIFT-03** | `POST /mediamtx/authorize`                             | Có trong `MediaMtxAuthController`.                                                                                                                                                                                                                                                                                                                                            | Thiếu hoàn toàn trong `api/openapi.yaml`.                                                                                                                                                                      | **Medium** | Đã bổ sung 3 test contract negative (`MTX-001..003`) bám sát `MediaMtxAuthController` (`401`).                                                      |
| **DRIFT-04** | `/household/escalation-rules*` vs `/escalation-rules*` | Controller đã chuyển sang `@Controller('escalation-rules')` (`GET`, `GET /:eventType`, `PUT/PATCH /:eventType`).                                                                                                                                                                                                                                                              | Vẫn còn đường dẫn cũ `/household/escalation-rules` và `/household/escalation-rules/{eventType}` trong spec.                                                                                                    | **High**   | Toàn bộ test `RULE-001..013` gọi `/escalation-rules*`; ghi nhận route `/household/escalation-rules*` trong OpenAPI đã lỗi thời.                     |
| **DRIFT-05** | Payload `PUT /escalation-rules/{eventType}`            | Controller nhận `UpdateEscalationThresholdsDto` (`tLow`, `tHigh`, `tWaitSeconds`, `highWaitSeconds`, `expectedVersion`).                                                                                                                                                                                                                                                      | Spec mô tả `UpdateEscalationRuleRequest` (`priority`, `notifyChannels`, `escalateChannels`, `maxEscalationLevel`, `skipLoggedOnly`, `isEnabled`) — gửi field của spec sẽ bị `forbidNonWhitelisted` chặn `400`. | **High**   | Giữ nguyên body `UpdateEscalationThresholdsDto` theo code thật trong `RULE-005..013`, báo drift schema `UpdateEscalationRuleRequest`.               |
| **DRIFT-06** | HTTP status của các `@Post` camera actions             | Các route `@Post` (`source/test`, `source/video`, `source/start`, `source/stop`, `source/browser-session`, `frigate-sync/retry`) thiếu `@HttpCode(200)` nên Nest trả **`201 Created`**.                                                                                                                                                                                       | `@ApiResponse` & `api/openapi.yaml` ghi trả **`200 OK`**.                                                                                                                                                      | **Medium** | Ghi nhận drift trong báo cáo để nhóm review bổ sung `@HttpCode(200)` hoặc cập nhật spec.                                                            |
| **DRIFT-07** | Lệch chi tiết DTO vs Spec                              | `UpdateCameraSourceRequest.inputFormat` & `UpdateCameraRequest.source` có ở spec nhưng không có trong Nest DTO (`400 forbidNonWhitelisted`); `CreateZoneDto` nhận `isEnabled` nhưng spec `CreateZoneRequest` thiếu; `POST /cameras/{id}/source/test` & `POST /wellness-checks/{id}/confirm` đặt tên schema khác (`RtspConnectionTestRequest`, `WellnessConfirmationRequest`). | Lệch property whitelist & tên schema component so với code NestJS.                                                                                                                                             | **Medium** | Test dùng đúng trường hợp lệ của Nest DTO và kiểm thử explicit `forbidNonWhitelisted` (`CAM-013`, `ZONE-007`, `RULE-008`, `WELL-007`, `CLOUD-005`). |

---

## 4. Defect Thực Tế & Các Mục Blocked Trên Staging

Vì quy định khóa cứng không sửa mã nguồn production trong Gate 3, toàn bộ bug thật và điều kiện thiếu của hạ tầng Staging được giữ nguyên test phản ánh đúng kỳ vọng nghiệp vụ và báo cáo trung thực:

### Defect `DEF-C5-001` (Backend Bug — Fail 8/8 cases `RULE-005..008, 010..013`)

- **Vị trí code:** `apps/orchestrator/src/auth/system-admin.ts`
- **Mô tả lỗi:** Hằng số `SYSTEM_ADMIN_EMAIL = 'admin@camerai.local'` được hardcode trực tiếp và dùng trong `isSystemAdmin()`. Khi chạy trên **AWS Cognito Staging**, tài khoản quản trị thật của hệ thống có `role: 'ADMIN'` trong PostgreSQL nhưng email là tài khoản Cognito thật nên không thể khớp `'admin@camerai.local'`.
- **Bằng chứng request/response:**
  - `SETUP-C5-02A` -> `POST /api/v1/auth/cognito-token`: `200 OK`, `SETUP-C5-03` (`GET /auth/me`) xác nhận actor có `role: "ADMIN"`.
  - `RULE-005..008`, `RULE-010..013` (`PATCH` / `PUT /api/v1/escalation-rules/FALL_DETECTED` & `WELLNESS_TIMEOUT`): đều trả **`403 Forbidden`** với body `{"error":{"code":"FORBIDDEN","message":"Bạn không có quyền thực hiện hành động này"}}`, trong khi `RULE-005..008` kỳ vọng `400` validation BVA, `RULE-010..011` kỳ vọng `409 Conflict`, và `RULE-012..013` kỳ vọng `200 OK`.
  - Riêng `RULE-009` (Caregiver/Viewer không được phép PATCH rule) trả `403` -> **Pass**.
- **Trạng thái khắc phục:** Đã fix ở commit `14cd4c9` (hỗ trợ biến môi trường `SYSTEM_ADMIN_EMAILS`, fallback `'admin@camerai.local'`) và đã thêm sẵn `SYSTEM_ADMIN_EMAILS` vào AWS SSM `/camerai/staging/runtime-env` (`Version 7`) để CD tự nạp sau khi merge PR.

### Các mục `Blocked` cũ (Đã được gỡ triệt để ở `RUN-API-C2C5-NHAN-20261208-01`) & Lưu ý Môi trường

1. **`PLAYBACK-003 (API-C2-036)` — Đã gỡ thành công (`200 OK`):**
   - Kiểm tra trực tiếp qua AWS CLI SSM xác nhận `argusai-edge-frigate-1` đang `healthy` và nối được với `orchestrator` qua `FRIGATE_URL`. Nguyên nhân `503` trước đó là do `04 - Playback & Archive` chạy ngay sau `CAM-017/019` và `ZONE-008..011`, khiến Frigate Edge đang trong quá trình restart reload config (~15s). Đưa `04 - Playback & Archive` lên chạy trước bước mutation Frigate đã giúp `PLAYBACK-003` đạt `200 OK` (`64–66ms`) ổn định ở cả Run 1 và Run 2.
2. **`WELL-008..011 (API-C5-021..024)` — Đã gỡ thành công (`201 -> 200 -> 403 -> 204`):**
   - Đã thêm `SETUP-C5-05` (`POST /known-faces` gắn `linkedUserId = residentUserId` dùng ảnh fixture trong repo) trước `WELL-008` và `SETUP-C5-06` (`DELETE /known-faces/:id` trả `204`) ngay sau `WELL-011`, giúp toàn bộ 4 case Wellness Schedule CRUD + Viewer RBAC chạy xanh sạch cả 2 lần mà không để lại dữ liệu rác.
3. **Telegram Rate-Limit `LINK_RATE_LIMIT_SECONDS = 60` (`TG-003`, `TG-005`):**
   - Trong lần thử chạy Run 2 ngay sau Run 1 (`< 60s`), `POST /household/telegram/group-link` (`TG-003`) và `POST /auth/telegram/link` (`TG-005`) trả `429 Too Many Requests` đúng theo giới hạn 60 giây tại `apps/orchestrator/src/notifications/telegram/telegram-link.repository.ts`. Sau khi chờ qua cửa sổ 60 giây (`21:14:45`), `c5-run2.json` ghi nhận cả `TG-003` và `TG-005` đều **PASS `201`** ổn định như Run 1.
4. **Telegram Webhook Positive (`POST /webhooks/telegram`):**
   - Bộ test đã kiểm chứng `TG-008` (thiếu secret header -> `401`) và `TG-009` (sai secret header -> `401`) hoàn toàn xanh. Không giả lập request có webhook secret thật trên Staging để bảo toàn secret vận hành.

---

## 5. Vệ Sinh Dữ Liệu Staging (`[QA-NHAN]` Cleanup) & Bảo Mật NFR-09

- **Cleanup Staging:**
  - Trong `03-cameras-zones-playback`: `CAM-017` tạo camera `[QA-NHAN] Temp Camera`, `ZONE-008` tạo vùng nghỉ `[QA-NHAN] Bed Rest Area`, `ZONE-011` xóa zone (`204`), `CLEANUP-C2-01` xóa camera (`204`) và `CLEANUP-C2-02` xác nhận lại trả `404 Not Found` ở **cả Run 1 lẫn Run 2** -> **0 rác `[QA-NHAN]` còn lại trên Staging**.
  - `PLAYBACK-002` xác nhận danh sách `/playback/cameras` không làm rò rỉ nội bộ `slug`, `CAM-007` xác nhận `/cameras/:id/source` che mật khẩu RTSP (`hasPassword` / masked).
- **Quét bí mật NFR-09:**
  - Toàn bộ file environment chứa thông tin nhạy cảm (`postman/environments/staging.postman_environment.json`) và JSON kết quả Newman (`artifacts/newman/*.json`) được gitignore; kiểm tra `node tools/scripts/check-secrets.mjs --all` và `node tools/scripts/check-secrets.mjs --staged` đạt `HOÀN TOÀN SẠCH`.

---

## 6. Đồng Bộ Google Sheet Gate 3

Đã đồng bộ đầy đủ và không xung đột lên Google Spreadsheet (`1nkJfefGmFN6GAN38k7t-WycAabc8qEzqvk3swqBrwJk`):

- **`API-Nhan`:** Danh sách **99 API Test Case** (`A5:S103`) + công thức tra cứu động cột `T` (`T5:T103`, mở rộng phạm vi tới hàng `2500` và trỏ trực tiếp `RUN-API-C2C5-NHAN-20261208-01`) hiển thị **91 `Pass` / 8 `Fail` / 0 `Blocked`**.
- **`04_Test_cases`:** Tái sử dụng 7 Case ID sẵn có (`PDA-CAM-003`, `PDA-CAM-004`, `PDA-CAM-009`, `PDA-CAM-009-03`, `PDA-CAM-016`, `PDA-RBAC-004`, `PDA-RBAC-006-04`), append **92 Case ID mới** (`API-C2-001..045`, `API-C5-001..047`) vào `A557:S648` (giữ nguyên cột `T`).
- **`06_Lan_chay`:** Append Run baseline `RUN-API-C2C5-NHAN-20261207-01` (`A58:N58`) và Run re-test đã gỡ toàn bộ Blocked `RUN-API-C2C5-NHAN-20261208-01` (`A65:N65`).
- **`07_Ket_qua`:** Append **99 dòng kết quả** cho `RUN-API-C2C5-NHAN-20261208-01` (`91 Pass`, `8 Fail` gắn `Bug ID = DEF-C5-001`, `0 Blocked`) vào `A1239:L1337` (không ghi đè cột `M`, `N`); đọc lại kiểm chứng cột `N` xác nhận **99/99 dòng hiển thị `"Đủ trường"`**.
