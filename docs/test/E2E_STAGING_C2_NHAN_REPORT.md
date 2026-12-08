# Báo cáo Kiểm thử E2E Playwright (Tầng 4 — Gate 4) · Cụm 2: Camera Sources, Live Preview, M4 Zones & Playback

- **Thành viên thực hiện:** Trần Công Nhân (`Nhân`)
- **Nhánh Git:** `test/e2e-c2-camera-zone-playback` (tách từ `main` @ `e7c97b6`)
- **Môi trường kiểm thử:** Staging HTTPS (`https://argusai-staging.duckdns.org`, build `e7c97b67de121a9fd2b513c101b233bf43beb146-47975058358-1`)
- **Run ID:** `RUN-E2E-C2-STAGING-01` (2 lượt chạy liên tiếp `--project=staging-no-setup` với `test.describe.configure({ mode: 'serial' })`)
- **Phạm vi file được sở hữu:**
  - `apps/web/e2e/pages/cameras.page.ts`
  - `apps/web/e2e/pages/zones.page.ts`
  - `apps/web/e2e/pages/playback.page.ts`
  - `apps/web/e2e/specs/02-camera-zone-playback.spec.ts`
  - `docs/test/E2E_STAGING_C2_NHAN_REPORT.md`

---

## 1. Tóm tắt Kết quả Chạy Thực tế trên Staging

| Lượt chạy | Lệnh thực thi                                                                                                                      | Kết quả               | Thời gian | Flaky / Retry / Skip      | Tồn đọng `[QA-NHAN]` sau chạy               |
| :-------- | :--------------------------------------------------------------------------------------------------------------------------------- | :-------------------- | :-------- | :------------------------ | :------------------------------------------ |
| **Run 1** | `pnpm --filter @cam/web exec playwright test --project=staging-no-setup e2e/specs/02-camera-zone-playback.spec.ts --reporter=list` | **16/16 Pass (100%)** | `46.7s`   | 0 Fail / 0 Flaky / 0 Skip | `LEFTOVER_QA_CAMS=0`, `LEFTOVER_QA_ZONES=0` |
| **Run 2** | `pnpm --filter @cam/web exec playwright test --project=staging-no-setup e2e/specs/02-camera-zone-playback.spec.ts --reporter=list` | **16/16 Pass (100%)** | `44.8s`   | 0 Fail / 0 Flaky / 0 Skip | `LEFTOVER_QA_CAMS=0`, `LEFTOVER_QA_ZONES=0` |

> **Chứng cứ kiểm tra sạch dữ liệu Staging:** Sau cả 2 lượt chạy liên tiếp, số camera hiện có trong Household A trở về đúng `2` camera nền (`Camera 1`, `QA Cum2 Staging Temp`), `LEFTOVER_QA_CAMS=0`, `LEFTOVER_QA_ZONES=0`.

---

## 2. Ma trận Test Case `E2E-C2-001` .. `E2E-C2-016`

| Case ID      | Req ID          | Module                       | Mô tả kịch bản                                                                                                                                                                                                      | Kỹ thuật                        | Run 1         | Run 2         | Vị trí spec                           |
| :----------- | :-------------- | :--------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------ | :------------ | :------------ | :------------------------------------ |
| `E2E-C2-001` | `REQ-CAM-01`    | Cameras / Status             | Mở tab `Camera trực tiếp`, xác minh 4 KPI (`Tổng số camera`, `Đã bật`, `Đang trực tuyến`, `Lỗi kết nối`) và `CameraStatusBadge` của `Camera 1`                                                                      | Happy Path / UI Read            | Pass (`1.8s`) | Pass (`1.8s`) | `02-camera-zone-playback.spec.ts:13`  |
| `E2E-C2-002` | `REQ-CAM-02`    | Cameras / Validation         | Kiểm tra validation tên camera rỗng (`validity.valueMissing`) và chuỗi chỉ có khoảng trắng trong dialog `Thêm camera trong hộ`                                                                                      | Negative / BVA                  | Pass (`2.2s`) | Pass (`2.2s`) | `02-camera-zone-playback.spec.ts:28`  |
| `E2E-C2-003` | `REQ-CAM-03`    | Cameras / CRUD               | Tạo mới camera `[QA-NHAN] CamCRUD`, tải lại trang (`reload`), điều hướng lại tab `cameras` xác nhận lưu DB bền vững và cleanup qua API trong `finally`                                                              | CRUD / Persistence              | Pass (`3.1s`) | Pass (`3.2s`) | `02-camera-zone-playback.spec.ts:61`  |
| `E2E-C2-004` | `REQ-CAM-04`    | Camera Sources               | Xác minh 3 sub-tab nguồn phát (`RTSP`, `Webcam WHIP`, `File Video`), chặn RTSP URL rỗng (`valueMissing`) và mật khẩu mặt nạ `***` trên client                                                                       | Negative / Input Validation     | Pass (`3.5s`) | Pass (`3.1s`) | `02-camera-zone-playback.spec.ts:85`  |
| `E2E-C2-005` | `REQ-CAM-05`    | Camera Settings              | Cập nhật `FPS detect = 8` trong `Cài đặt Frigate & Đồng bộ`, gọi `PATCH /cameras/:id`, reload trang và xác minh giá trị `8` được giữ nguyên                                                                         | Config Update / Persistence     | Pass (`3.3s`) | Pass (`3.7s`) | `02-camera-zone-playback.spec.ts:144` |
| `E2E-C2-006` | `REQ-CAM-06`    | Cameras / Filter & Grid      | Tìm kiếm camera, bật/tắt trạng thái qua `Bật camera`/`Tắt camera`, lọc tab `Bật`/`Tắt`/`Tất cả`, chuyển `Lưới toàn bộ cam`, bật/tắt `Lưới 2x2`, `OSD`, `AI Box` và quay về `Dạng danh sách`                         | State Transition / Grid Preview | Pass (`3.7s`) | Pass (`3.6s`) | `02-camera-zone-playback.spec.ts:182` |
| `E2E-C2-007` | `REQ-ZONE-01`   | M4 Zones / Preview           | Mở tab `Khu vực giám sát`, chọn `Camera 1`, chờ tải snapshot S3 lên SVG và bật nút `+ Thêm vùng`                                                                                                                    | Happy Path / Preview            | Pass (`2.0s`) | Pass (`1.4s`) | `02-camera-zone-playback.spec.ts:239` |
| `E2E-C2-008` | `REQ-ZONE-02`   | M4 Zones / Polygon BVA       | Vẽ polygon chỉ có `2 đỉnh` (`< 3`), xác minh hiện cảnh báo `Cần ít nhất 3 đỉnh.` và nút `Lưu vùng` bị vô hiệu hóa                                                                                                   | BVA (`n = 2 < 3`)               | Pass (`2.5s`) | Pass (`2.1s`) | `02-camera-zone-playback.spec.ts:250` |
| `E2E-C2-009` | `REQ-ZONE-03`   | M4 Zones / CRUD              | Vẽ polygon `4 đỉnh`, tạo zone `[QA-NHAN] Zone` loại `RESTRICTED`, reload xác nhận lưu DB, sửa tên & đổi sang `REST_AREA`, kiểm tra `Giữ lại` rồi xóa bằng `DeleteZoneDialog` (`Xóa vùng`)                           | CRUD / Persistence / Modal      | Pass (`5.4s`) | Pass (`4.1s`) | `02-camera-zone-playback.spec.ts:277` |
| `E2E-C2-010` | `REQ-ZONE-04`   | M4 Zones / Editor Undo       | Vẽ `3 đỉnh` (hợp lệ), bấm `Hoàn tác điểm` lùi về `2 đỉnh` (`Lưu vùng` bị khóa), vẽ thêm 1 đỉnh quay lại `3 đỉnh` (`Lưu vùng` mở lại)                                                                                | State Transition                | Pass (`2.7s`) | Pass (`3.1s`) | `02-camera-zone-playback.spec.ts:332` |
| `E2E-C2-011` | `REQ-PB-01`     | Playback / EmptyState        | Mở tab `Xem lại thời gian` ngày hiện tại chưa có bản ghi, xác minh thông báo `Không có dữ liệu trong ngày này` và nút `Phát bản ghi` bị khóa                                                                        | Empty State                     | Pass (`1.8s`) | Pass (`1.7s`) | `02-camera-zone-playback.spec.ts:372` |
| `E2E-C2-012` | `REQ-PB-02`     | Playback / Timeline & Player | Chọn ngày `2026-12-05` (`Tuần trước` -> ngày `5`, có `504` segment thật trên Staging), đổi zoom `1 giờ` / `15 phút` / `Cả ngày`, đổi tốc độ `2×` -> `1×`, tiến 10s và nhảy segment tiếp theo                        | Happy Path / Real Media         | Pass (`3.4s`) | Pass (`3.3s`) | `02-camera-zone-playback.spec.ts:388` |
| `E2E-C2-013` | `REQ-PB-03`     | Playback / Filter & Time     | Tìm kiếm kênh `Camera 1`, bật/tắt checkbox `Hiển thị Camera 1`, lọc khung giờ `Từ 08:00` / `Đến 18:00` (`Áp dụng`) và đặt lại `Cả ngày`                                                                             | UI Interaction / Filter         | Pass (`2.3s`) | Pass (`2.3s`) | `02-camera-zone-playback.spec.ts:415` |
| `E2E-C2-014` | `REQ-PB-04`     | Playback / Error Resilience  | Chặn `GET **/api/v1/playback/cameras/*/recordings*` bằng HTTP `500` qua `page.route()` có kiểm soát, xác minh UI hiển thị cảnh báo/retry an toàn rồi gỡ route phục hồi `200 OK` khi bấm `Cập nhật dữ liệu bản ghi`  | Network Error Injection         | Pass (`1.9s`) | Pass (`2.1s`) | `02-camera-zone-playback.spec.ts:446` |
| `E2E-C2-015` | `REQ-RBAC-03`   | Playback / Viewer RBAC       | Tài khoản `viewerPage` vào `/`, chỉ thấy `dashboard`, `events`, `playback`; ẩn `cameras`, `zones`, `known-faces`, `wellness`, `family`; vào `Xem lại` xem được `Camera 1`, không thấy nút `Thêm camera`/`Thêm vùng` | Decision Table / RBAC           | Pass (`1.8s`) | Pass (`1.6s`) | `02-camera-zone-playback.spec.ts:497` |
| `E2E-C2-016` | `REQ-TENANT-02` | Multi-Household Isolation    | `caregiverAPage` tạo camera `[QA-NHAN] TenantIso`; `caregiverBPage` mở tab `cameras` xác nhận không thấy camera của Household A                                                                                     | Cross-Tenant Security           | Pass (`3.9s`) | Pass (`3.9s`) | `02-camera-zone-playback.spec.ts:514` |

---

## 3. Ghi nhận Hiện trạng & Defect Staging Phát hiện (Không sửa App Code)

1. **`DEF-E2E-C2-001` (Medium / P2 — Open):** Khi kiểm thử probe trực tiếp API nguồn phát (`PUT /api/v1/cameras/:id/source`) với payload `{ sourceType: 'RTSP', rtspUrl: 'http://not-rtsp.invalid/stream' }`, Staging Orchestrator phản hồi sau **`16,720 ms`** với **`HTTP 200 OK`** và lưu nguyên chuỗi `http://not-rtsp.invalid/stream` vào DB thay vì từ chối `400 Bad Request` khi scheme không phải `rtsp://` / `rtsps://`.
2. **Thiết kế giao diện `CameraView`:** Giao diện web không cung cấp nút xóa camera trên UI (`deleteCamera` chỉ tồn tại ở client/API `DELETE /api/v1/cameras/:id`). Vì vậy `CamerasPage.cleanupCameraByName()` sử dụng token `window.sessionStorage.getItem('camerai_access_token')` để dọn sạch mọi camera `[QA-NHAN]` trong `finally`.
3. **Ổn định đồng thời trên Staging:** `PlaybackView` nạp đồng thời `RecordingDay` cho mọi camera trong Household A, nên việc thêm/xóa camera từ một worker khác trong cùng hộ có thể gây nhiễu phản hồi cho worker `Playback`/`CameraView`. Khai báo `test.describe.configure({ mode: 'serial' })` ở đầu `02-camera-zone-playback.spec.ts` bảo đảm 16 test thực thi tuần tự sạch sẽ trong ~45s và triệt tiêu hoàn toàn race cross-worker.

---

## 4. Kiểm tra Chất lượng Cục bộ

- `pnpm exec prettier --write` trên 4 file TypeScript E2E sở hữu: Passed.
- `pnpm check:secrets`: `HOÀN TOÀN SẠCH` (exit `0`).
- `pnpm --filter @cam/web exec eslint "e2e/pages/cameras.page.ts" "e2e/pages/zones.page.ts" "e2e/pages/playback.page.ts" "e2e/specs/02-camera-zone-playback.spec.ts"`: Passed (exit `0`).
- `pnpm --filter @cam/web typecheck`: Passed (`tsc --noEmit`, exit `0`).
- `pnpm --filter @cam/web test`: Passed (`152/152` suites, `801/801` unit tests).
