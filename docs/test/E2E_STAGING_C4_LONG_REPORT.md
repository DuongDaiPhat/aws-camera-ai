# Báo cáo Kiểm thử Playwright E2E Staging — Cụm 4 (Gate 4 — Trần Nhất Long)

Ngày kiểm chứng: `08/12/2026`  
Nhánh làm việc: `test/e2e-c4-events-media-sse-sos` (base HEAD: `e7c97b67de121a9fd2b513c101b233bf43beb146` — `test(web): add Playwright E2E framework for staging (#81)`)  
Môi trường đích: `https://argusai-staging.duckdns.org` (`Staging HTTPS`, AWS `ap-southeast-1`)  
Trình duyệt / Runner: Playwright `1.65.2` (`@playwright/test ^1.52.0`), Chromium `159.0.8154.6` (`chromium-1255`), project `staging-no-setup` (`workers=3`, `fullyParallel=true`)

---

## 1. Phạm vi tệp & Khóa phạm vi (Scope Lock)

Toàn bộ mã nguồn kiểm thử Cụm 4 (Events, S3 Private Media, Real-Time SSE, SOS & Fire UI) được cài đặt độc lập trong 3 tệp E2E và báo cáo này, không sửa đổi `apps/web/src/**`, `apps/orchestrator/**`, `playwright.config.ts`, `auth.setup.ts`, `auth.fixture.ts` hay spec của cụm khác (`git diff --name-only main` trống):

| Thành phần             | Đường dẫn                                            | Vai trò                                                                                                                                                                          |
| ---------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Events POM             | `apps/web/e2e/pages/events.page.ts`                  | Page Object cho `NotificationInbox` (Caregiver), `EventHistory` (Viewer), Header SOS, `NotificationBell`, `FireAttention`                                                        |
| Event Detail Modal POM | `apps/web/e2e/pages/event-detail-modal.page.ts`      | Page Object cho `EventDetailModal`, `EventEvidenceViewer` (Snapshot/Video/`FireBoxes` SVG), `FireEventSummary`, `FireEvidenceSection`, `EventNotifications`, `EventDetailFooter` |
| Cluster 4 Spec         | `apps/web/e2e/specs/04-events-media-sse-sos.spec.ts` | 14 test case black-box (`E2E-C4-001`..`E2E-C4-014`, 1039 dòng)                                                                                                                   |
| Báo cáo thực thi       | `docs/test/E2E_STAGING_C4_LONG_REPORT.md`            | Tổng hợp kết quả Run 1, Run 2, kiểm tra tĩnh và đối chiếu Google Sheet                                                                                                           |

---

## 2. Tổng hợp kết quả thực thi Staging (Run 1 & Run 2 liên tiếp)

Trước khi chạy spec Cụm 4, `pnpm --filter @cam/web test:e2e:setup` đã xác thực thành công **4/4 vai trò** (`admin`, `caregiver-a`, `caregiver-b`, `viewer`) trong `9.5s` (nạp `storageState` + `sessionStorage` snapshot vào `apps/web/playwright/.auth/`, không lưu credentials vào repo).

Hai lượt chạy liên tiếp bằng lệnh `pnpm --filter @cam/web exec playwright test --project=staging-no-setup e2e/specs/04-events-media-sse-sos.spec.ts` đều đạt **14/14 Pass (100%, 0 Fail, 0 Skip, 0 Retry)**:

| Chỉ số                     | Run 1 (`RUN-E2E-C4-STAGING-01`)         | Run 2 (`RUN-E2E-C4-STAGING-02`)         |
| -------------------------- | --------------------------------------- | --------------------------------------- |
| Thời điểm bắt đầu (UTC+7)  | `2026-12-08T10:24:05+07:00`             | `2026-12-08T10:24:31+07:00`             |
| Thời điểm kết thúc (UTC+7) | `2026-12-08T10:24:27+07:00`             | `2026-12-08T10:24:52+07:00`             |
| Thời lượng wall-clock      | `20.52s`                                | `19.00s` (`19.003606s`)                 |
| Tổng thời gian từng case   | `47.53s` (`workers=3`)                  | `45.01s` (`45.012s`, `workers=3`)       |
| Kết quả                    | **14 Pass / 0 Fail / 0 Skip / 0 Retry** | **14 Pass / 0 Fail / 0 Skip / 0 Retry** |
| Exit code                  | `0`                                     | `0`                                     |

---

## 3. Chi tiết kết quả từng Test Case (`E2E-C4-001`..`E2E-C4-014`)

| Case ID      | Dòng Spec | Kỹ thuật / Nhóm                               | Điều kiện Staging / Fallback                                                                                                                                                                                                 | Run 1 (s) | Run 2 (s) | Kết quả  |
| ------------ | --------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------: | --------: | -------- |
| `E2E-C4-001` | `:159`    | Happy Path                                    | Live Staging (`caregiverAPage`, `NotificationInbox` filter loại/trạng thái & lịch sử)                                                                                                                                        |   `2.862` |   `3.365` | **Pass** |
| `E2E-C4-002` | `:217`    | Happy Path / BVA                              | Live Staging (`viewerPage`, `EventHistory` tabs `ALL/URGENT/SAFE/INFO` & `pageSize` 5/10/20)                                                                                                                                 |   `6.017` |   `4.700` | **Pass** |
| `E2E-C4-003` | `:290`    | Role Isolation                                | Live Staging (`adminPage` ẩn tab `events`, nút SOS và `NotificationBell`)                                                                                                                                                    |   `2.925` |   `1.529` | **Pass** |
| `E2E-C4-004` | `:303`    | Happy Path / S3 Media                         | Live Staging (`GET /events/{id}` + `GET /events/{id}/media` `200` + `<img>` `complete && naturalWidth > 0`)                                                                                                                  |   `3.337` |   `3.664` | **Pass** |
| `E2E-C4-005` | `:387`    | Negative / S3 Security                        | Live Staging (`401` không token, `400` UUID sai, `403` URL S3 bỏ chữ ký)                                                                                                                                                     |   `1.827` |   `2.088` | **Pass** |
| `E2E-C4-006` | `:445`    | Cross-Role / Real-Time SSE / Isolation        | Live Staging (`viewerPage` bấm SOS -> `caregiverAPage` nhận `P1 ESCALATED` qua SSE không reload -> `caregiverBPage` cách ly `403` -> đóng SOS qua UI + API fallback)                                                         |   `6.135` |   `5.342` | **Pass** |
| `E2E-C4-007` | `:562`    | State Transition / Negative 409 / Persistence | Live Staging (`POST /events/{id}/confirm` trên SOS trả `409`; Viewer ẩn nút đóng; Caregiver đóng SOS và giữ `CLOSED` sau `reload()`)                                                                                         |   `7.741` |   `7.388` | **Pass** |
| `E2E-C4-008` | `:665`    | Negative / Cross-Household Isolation          | Live Staging (`caregiverBPage` nhận `403` khi gọi detail, `/media`, `/notifications`, `/close` của Household A)                                                                                                              |   `3.708` |   `3.468` | **Pass** |
| `E2E-C4-009` | `:721`    | Fire UI                                       | Thăm dò fire `P0` thực trên Staging; do Staging không có sự cố cháy đang mở nên dùng `page.route()` mô phỏng `FIRE_SMOKE_DETECTED` (`FireAttention`, `a[href="tel:114"]`, `FireBoxes` SVG, `FireEvidenceSection`, tab Video) |   `4.123` |   `4.568` | **Pass** |
| `E2E-C4-010` | `:831`    | Fire UI / Role Constraint                     | `page.route()` mô phỏng `FIRE_SMOKE_DETECTED` trạng thái `ESCALATED` cho `viewerPage` (nút SOS header bị disabled dưới `.layoutWrapper[inert]`, ẩn nút đóng/báo nhầm)                                                        |   `2.228` |   `2.378` | **Pass** |
| `E2E-C4-011` | `:902`    | Error / Recovery                              | `page.route()` giả lập `GET /api/v1/events` trả `500` trên `EventHistory` -> hiển thị `ErrorState`, bỏ route & bấm `Thử lại` phục hồi `200`                                                                                  |   `2.032` |   `2.010` | **Pass** |
| `E2E-C4-012` | `:941`    | Empty State                                   | `page.route()` giả lập `GET /api/v1/events` trả `[]` trên `EventHistory` -> hiển thị `EmptyState` & nút `Đặt lại bộ lọc`                                                                                                     |   `1.625` |   `1.765` | **Pass** |
| `E2E-C4-013` | `:975`    | Error / Empty / Recovery                      | `page.route()` giả lập `500` rồi `200 []` khi bấm `Thử lại` trên `NotificationInbox` của Caregiver                                                                                                                           |   `1.587` |   `1.391` | **Pass** |
| `E2E-C4-014` | `:1019`   | Happy Path / NotificationBell                 | Live Staging (`caregiverAPage` mở popover chuông <= 5 thông báo, bấm `Xem tất cả` chuyển tới `NotificationInbox`)                                                                                                            |   `1.379` |   `1.356` | **Pass** |

---

## 4. Ghi nhận lỗi đã phát hiện trong quá trình chạy thử & Cơ chế cô lập

1. **Pre-fix Run 1 (`POST /api/v1/events/sos` trả HTTP 500 khi chạy song song)**:
   - Ở lượt chạy thử đầu tiên trước khi gộp nhóm tuần tự, `E2E-C4-006` và `E2E-C4-007` chạy song song trên cùng Household A (`fullyParallel: true`), khiến `E2E-C4-007` gặp `HTTP 500` tại `POST /api/v1/events/sos` khi hộ đang có SOS `ESCALATED` chưa đóng từ `E2E-C4-006` (lượt retry sau khi `E2E-C4-006` đóng SOS trả `201` bình thường).
   - Hành vi backend này trùng với defect đã ghi nhận ở Cụm 5 trên tab `10_Defect`: **`DEF-E2E-C5-001`** (`POST /api/v1/events/sos trả HTTP 500 Internal Server Error khi Viewer bấm SOS lúc hộ đang có sự kiện ESCALATED chưa đóng`).
   - Biện pháp ở tầng E2E Cụm 4: gộp `E2E-C4-006` và `E2E-C4-007` vào `test.describe.serial('Household A SOS & Real-Time SSE lifecycle', ...)` và đợi `/api/v1/events/stream` `200` trước khi kích hoạt SOS; sau chỉnh sửa, cả Run 1 và Run 2 đều pass **14/14** với **0 retry**.
2. **Làm sạch dữ liệu Staging (Cleanup Hygiene)**:
   - Cả `E2E-C4-006` và `E2E-C4-007` đều gắn `[QA-LONG]` vào ghi chú và đóng SOS trong `try/finally` (UI `Đóng sự kiện khẩn cấp` + API fallback `POST /api/v1/events/{id}/close`).
   - Kiểm tra hậu kiểm ngay sau Run 2: `GET /events?eventType=WELLNESS_TIMEOUT&status=ESCALATED` trả về **`OPEN_SOS_COUNT=0`**.

---

## 5. Kiểm tra Tĩnh & CI Gates

Tất cả cổng kiểm tra tĩnh trên nhánh `test/e2e-c4-events-media-sse-sos` đều đạt exit code `0`:

- `pnpm check:secrets`: **Pass** (`0` leaks)
- `pnpm format:check`: **Pass** (Prettier sạch)
- `pnpm --filter @cam/web exec eslint "e2e/**/*.ts"`: **Pass** (`0` errors, `0` warnings)
- `pnpm --filter @cam/web typecheck`: **Pass** (`tsc --noEmit` sạch)
- `pnpm --filter @cam/web test`: **Pass** (`152` files / `801` unit tests)
- `pnpm --filter @cam/web exec playwright test --list`: **Pass** (`14` tests parsed)
