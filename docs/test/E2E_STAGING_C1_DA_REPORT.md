# Báo cáo Kiểm thử E2E Playwright trên Staging — Cụm 1 (ĐA): Xác thực, Cô lập Hộ gia đình & Bảng điều khiển Quản trị

## 1. Tóm tắt thực thi

- **Nhánh Git:** `test/e2e-c1-auth-household-admin` (từ commit nền `e7c97b6`)
- **Môi trường đích:** Staging HTTPS (`https://argusai-staging.duckdns.org`)
- **Công cụ / Project:** Playwright `1.52.0` (`--project=setup` → `--project=staging-no-setup`, 3 workers, Desktop Chrome)
- **Run ID:** `RUN-E2E-C1-STAGING-01`
- **Người phụ trách:** Phạm Đức Anh (`ĐA`)
- **File Spec:** `apps/web/e2e/specs/01-auth-household-admin.spec.ts`
- **File Page Object Model (POM):**
  - `apps/web/e2e/pages/admin-console.page.ts`
  - `apps/web/e2e/pages/ai-modules.page.ts`
- **Thiết lập phiên đăng nhập (`test:e2e:setup`):** `4 passed (6.2s)` (`admin`, `caregiver-a`, `caregiver-b`, `viewer`)
- **Lượt chạy 1 (Run 1):** `2026-12-08 10:05:23` – `2026-12-08 10:05:34` — **9/9 passed (`9.8s`)**, `0` retry, `0` defect
- **Lượt chạy 2 (Run 2):** `2026-12-08 10:05:35` – `2026-12-08 10:05:45` — **9/9 passed (`9.6s`)**, `0` retry, `0` defect
- **Kiểm tra CI & chất lượng:** `pnpm check:secrets` (`HOÀN TOÀN SẠCH`), `pnpm format:check` (PASS), `pnpm --filter @cam/web exec eslint "e2e/**/*.ts"` (PASS), `pnpm --filter @cam/web typecheck` (PASS), `pnpm --filter @cam/web test` (`152` file / `801` unit test PASS)

---

## 2. Giải thích mục đích các file đã tạo

Để tách biệt phần định nghĩa giao diện (POM) khỏi kịch bản kiểm thử (Spec), bộ test Cụm 1 gồm **3 file** nằm đúng trong phạm vi được giao:

| File                                                     | Vai trò                                            | Nhiệm vụ chi tiết                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :------------------------------------------------------- | :------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`apps/web/e2e/pages/admin-console.page.ts`**           | **Page Object Model (POM) cho 6 màn hình Admin**   | Đóng gói class `AdminConsolePage` dùng chung `SidebarNav` để điều hướng qua cả 6 mục quản trị (`dashboard`, `admin-accounts`, `admin-services`, `admin-resources`, `admin-audit`, `admin-settings`), định nghĩa sẵn các locator nút/tab/ô tìm kiếm (`Làm mới`, `Xem chi tiết kỹ thuật`, tab `Hộ gia đình & Hạn mức` / `Danh sách tài khoản & Vai trò`, `Kiểm tra lại`, `Lưu cấu hình hạn mức`, `Lọc nhật ký`, `Lưu cài đặt hệ thống`) và hàm `verify*Screen()` kiểm tra tiêu đề `h2` + thành phần cốt lõi tải lên thành công. |
| **`apps/web/e2e/pages/ai-modules.page.ts`**              | **Page Object Model (POM) cho Cấu hình Module AI** | Đóng gói class `AiModulesPage` cho khối `section[aria-labelledby="caregiver-ai-modules-title"]` (`Cấu hình module AI của hộ`), ánh xạ 5 công tắc `role="switch"` (`m1Face`, `m2aFall`, `m3Fire`, `m4Zone`, `m5Wellness`), cung cấp hàm đọc trạng thái `isEnabled()`, bật/tắt `setModule()`, và hàm `saveAndWaitForResponse()` chờ đúng API `PUT /household/ai-modules` trả `200` + thông báo xác nhận.                                                                                                                        |
| **`apps/web/e2e/specs/01-auth-household-admin.spec.ts`** | **File kịch bản kiểm thử E2E chính (9 test case)** | Tập hợp toàn bộ 9 kịch bản từ `E2E-C1-001` đến `E2E-C1-009` phủ luồng đăng nhập Cognito `/login`, giữ phiên `F5` & đăng xuất, lỗi `/auth/callback`, phân quyền Sidebar cho 3 vai trò (`ADMIN` / `CAREGIVER` / `VIEWER`), cô lập dữ liệu giữa Hộ A và Hộ B, bật/tắt + lưu + khôi phục `AiModulesSettings` trong `finally`, và kiểm tra 6 màn hình Admin Console.                                                                                                                                                               |

---

## 3. Kết quả chi tiết từng Test Case

| Mã Case    | Req ID        | Kịch bản kiểm thử                                                                                           | Dòng | Kỹ thuật                    | Run 1 | Run 2 | Thời lượng  | Defect |
| ---------- | ------------- | ----------------------------------------------------------------------------------------------------------- | ---- | --------------------------- | ----- | ----- | ----------- | ------ |
| E2E-C1-001 | REQ-AUTH-01   | `/login` hỗ trợ ẩn/hiện mật khẩu, hiện `#login-error` khi sai thông tin và chuyển hướng `/` khi hợp lệ      | 35   | EP / BVA / Negative         | PASS  | PASS  | 3.6s / 3.4s | Không  |
| E2E-C1-002 | REQ-AUTH-02   | Giữ phiên đăng nhập khi tải lại trang (`F5`) và bấm `Đăng xuất` xóa `sessionStorage`, quay về `/login`      | 61   | State Transition            | PASS  | PASS  | 3.7s / 3.6s | Không  |
| E2E-C1-003 | REQ-AUTH-03   | `/auth/callback` khi thiếu hoặc lỗi query params hiển thị thông báo lỗi fallback, không crash trang         | 99   | Error Guessing / Negative   | PASS  | PASS  | 1.4s / 1.2s | Không  |
| E2E-C1-004 | REQ-RBAC-01   | Phân quyền Sidebar hiển thị đúng 6 mục điều hướng cho vai trò `ADMIN`                                       | 115  | Decision Table / RBAC       | PASS  | PASS  | 1.5s / 1.6s | Không  |
| E2E-C1-005 | REQ-RBAC-02   | Phân quyền Sidebar hiển thị đúng 9 mục điều hướng cho vai trò `CAREGIVER`                                   | 126  | Decision Table / RBAC       | PASS  | PASS  | 1.4s / 1.6s | Không  |
| E2E-C1-006 | REQ-RBAC-03   | Phân quyền Sidebar hiển thị đúng 4 mục điều hướng cho vai trò `VIEWER`                                      | 144  | Decision Table / RBAC       | PASS  | PASS  | 1.6s / 1.6s | Không  |
| E2E-C1-007 | REQ-TENANT-01 | Cô lập đa hộ tách biệt dữ liệu giữa `Caregiver A` và `Caregiver B` trên Dashboard/Settings                  | 163  | Multi-tenant Isolation      | PASS  | PASS  | 2.5s / 2.3s | Không  |
| E2E-C1-008 | REQ-HH-AI-01  | `AiModulesSettings` bật/tắt module, giữ trạng thái sau khi reload và khôi phục nguyên trạng trong `finally` | 205  | State Persistence / Cleanup | PASS  | PASS  | 3.4s / 3.3s | Không  |
| E2E-C1-009 | REQ-ADMIN-01  | Bảng điều khiển Admin hiển thị sạch 6 màn hình quản trị, không phát sinh lỗi 5xx hay lỗi runtime            | 242  | Smoke / E2E Navigation      | PASS  | PASS  | 3.3s / 3.1s | Không  |

---

## 4. Ghi chú & Kiểm soát an toàn môi trường Staging

- **Ghi chú khung chung:** Hằng số `CAREGIVER_NAV_TITLES.wellness` trong file khung chung `apps/web/e2e/pages/sidebar-nav.page.ts` đang ghi `'Kiểm tra sức khỏe'`, trong khi `Sidebar.tsx` và `DashboardView.tsx` hiển thị `'Kiểm tra an toàn'`. Tuân thủ quy tắc khóa cứng phạm vi nên không sửa `sidebar-nav.page.ts`; test `E2E-C1-005` vẫn kiểm tra đầy đủ 9 nút `data-value` và ma trận ẩn/hiện theo vai trò `CAREGIVER`.
- **An toàn tài khoản & dọn dẹp dữ liệu:**
  - `E2E-C1-001` dùng email không tồn tại (`qa-da-invalid-login@example.test`) cho 1 lần thử sai để tránh kích hoạt khóa tài khoản 5 lần trên các tài khoản Staging dùng chung.
  - `E2E-C1-008` luôn khôi phục trạng thái ban đầu của module `m1Face` trong khối `finally` và chờ API `PUT /household/ai-modules` hoàn tất.
  - Không hardcode email, mật khẩu hay token trong bất kỳ file code hoặc tài liệu nào được track trên Git.
