# Báo cáo Kiểm thử E2E / UI Tầng 4 (Gate 4) — Cụm 3: M1 Face 5 lớp & Known Faces / Tracking Badges

- **Cụm phụ trách:** Cụm 3 — **Dương Đại Phát** (Known Faces CRUD/RBAC/Isolation, Validation/Negative Upload, Event `KNOWN`/`UNKNOWN` Badges & Camera Live Tracking Controls)
- **Run IDs:** `RUN-E2E-C3-STAGING-01` (Run 1) & `RUN-E2E-C3-STAGING-02` (Run 2 liên tiếp)
- **Ngày kiểm chứng:** 08/12/2026 (`10:31:56` – `10:34:15` giờ Việt Nam, `+07:00`)
- **Nhánh / Commit SHA:** `test/e2e-c3-known-faces-tracking` @ `e7c97b67de121a9fd2b513c101b233bf43beb146`
- **Môi trường:** Staging HTTPS (`https://argusai-staging.duckdns.org`) — `AUTH_PROVIDER=cognito`, `FACE_PROVIDER=rekognition`, `STORAGE_PROVIDER=s3`
- **Staging Deployment ID:** `e7c97b67de121a9fd2b513c101b233bf43beb146-47975058358-1`
- **Spec kiểm thử:** [03-known-faces-tracking.spec.ts](../../apps/web/e2e/specs/03-known-faces-tracking.spec.ts)
- **Kết luận Gate 4:** **ĐẠT (PASS — 12/12 ca Pass = 100%, 0 Fail, 0 Skip ở cả 2 lượt chạy Staging liên tiếp; 0 defect)**

---

## 1. Tóm tắt điều hành (Executive Summary)

Bộ kiểm thử Playwright E2E / UI Tầng 4 cho Cụm 3 gồm **12 test cases (`E2E-C3-001` .. `E2E-C3-012`)** được thiết kế theo đặc tả giao diện React/Tailwind (`KnownFacesView`, `AddKnownFaceForm`, `KnownFaceEditor`, `NotificationInbox`, `EventCard`, `EventDetailModal`, `CameraView`, `CameraDebugToolbar`, `CameraGridView`, `PersonBoxLayer`) và thực thi trực tiếp trên **Staging HTTPS** qua 4 vai trò tài khoản (`admin`, `caregiver-a`, `caregiver-b`, `viewer`).

Cả **2 lượt chạy liên tiếp (`RUN-E2E-C3-STAGING-01` và `RUN-E2E-C3-STAGING-02`)** đều đạt **12/12 Pass (100%), 0 Fail, 0 Skip, 0 Defect**, dọn dẹp sạch 100% dữ liệu `[QA-PHAT]` ở cả Hộ A và Hộ B.

| Chỉ tiêu Gate 4                                                  | Yêu cầu                                                     | Kết quả thực tế                                                            | Đánh giá |
| ---------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------- | -------- |
| Auth Setup (`pnpm --filter @cam/web test:e2e:setup`)             | Đủ 4 role (`admin`, `caregiver-a`, `caregiver-b`, `viewer`) | **4/4 Pass** (`7.9s`)                                                      | Đạt      |
| Staging Run 1 (`RUN-E2E-C3-STAGING-01`)                          | Pass 100% live cases                                        | **12/12 Pass (100%)**, 0 Fail, 0 Skip (`28.46s` wall / `47.97s` tổng test) | Đạt      |
| Staging Run 2 liên tiếp (`RUN-E2E-C3-STAGING-02`)                | Pass 100%, ổn định                                          | **12/12 Pass (100%)**, 0 Fail, 0 Skip (`26.92s` wall / `44.32s` tổng test) | Đạt      |
| Dọn dẹp `[QA-PHAT]` trên Staging (`GET /api/v1/known-faces`)     | 0 bản ghi `[QA-PHAT]` tồn                                   | `caregiver-a`: `qa_phat_leftover=0`; `caregiver-b`: `qa_phat_leftover=0`   | Đạt      |
| `pnpm check:secrets`                                             | Exit code 0                                                 | **PASS** (exit 0)                                                          | Đạt      |
| `pnpm --filter @cam/web exec eslint "e2e/**/*.ts"`               | Exit code 0                                                 | **PASS** (exit 0)                                                          | Đạt      |
| `pnpm --filter @cam/web typecheck`                               | Exit code 0                                                 | **PASS** (exit 0)                                                          | Đạt      |
| `prettier --check` trên toàn bộ file Cụm 3                       | Exit code 0                                                 | **PASS** (exit 0)                                                          | Đạt      |
| `pnpm --filter @cam/web test` (Vitest unit/component regression) | Exit code 0                                                 | **PASS** (`152` files, `801/801` tests passed trong `584.58s`)             | Đạt      |

> [!NOTE]
> `pnpm format:check` toàn repo thoát mã 1 chỉ do 6 file chưa track có sẵn từ trước ngoài phạm vi Cụm 3 (`GIAO_TRINH_KIEM_THU_UNIT_VA_INTEGRATION.md`, `docs/FIRE_M3_EDGE_STAGING_PROD_HANDOFF.md`, `docs/PLAN_FIX_STAGING_FIRE_FALL_INFRA.md`, 3 file `postman/environments/*.yaml`). Toàn bộ file của Cụm 3 đều đạt `prettier --check` (exit 0).

---

## 2. Thành phần mã kiểm thử & Fixture tài sản

### 2.1. Page Object Models & Spec (Scope Cụm 3)

| Tệp                                                                                           | Vai trò                                                                                                                                                              |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [known-faces.page.ts](../../apps/web/e2e/pages/known-faces.page.ts)                           | POM cho tab `Người quen` (`KnownFacesView`, `AddKnownFaceForm`, `KnownFaceEditor`, `DeleteConfirmDialog`, phân trang & cleanup API `[QA-PHAT]`).                     |
| [face-tracking.page.ts](../../apps/web/e2e/pages/face-tracking.page.ts)                       | POM cho `NotificationInbox` (Caregiver), `EventCard` / `EventDetailModal` (Viewer), `CameraView` (`CameraDebugToolbar`, `CameraGridView`, `PersonBoxLayer`).         |
| [03-known-faces-tracking.spec.ts](../../apps/web/e2e/specs/03-known-faces-tracking.spec.ts)   | Spec chính gồm 12 kịch bản `E2E-C3-001` .. `E2E-C3-012`, dùng `SidebarNav.goTo(...)`, web-first assertions, không `waitForTimeout`, dọn `[QA-PHAT]` trong `finally`. |
| [apps/web/e2e/fixtures/assets/c3-face/](../../apps/web/e2e/fixtures/assets/c3-face/README.md) | Bộ asset tổng hợp sạch không PII: `invalid-note.txt`, `corrupt-image.jpg`, `no-face-blank.png`, `bva-sample-1..5.png`, `README.md`.                                  |

### 2.2. Chiến lược xác thực & chống Rate Limit Staging

- Thông tin đăng nhập 4 tài khoản Staging (`admin`, `caregiver-a`, `caregiver-b`, `viewer`) được nạp cục bộ từ tệp gitignored `apps/web/e2e/.env` và lưu trạng thái đăng nhập (`cookies` + `sessionStorage`) tại `apps/web/playwright/.auth/*.{json,session.json}` (gitignored); tuyệt đối không hardcode secret trong mã nguồn hay báo cáo.
- Các ca `POST /known-faces` trên Hộ A (`E2E-C3-001` .. `E2E-C3-007`) được cấu hình chạy tuần tự (`serial`) để tôn trọng `FACE_MAX_CONCURRENT=2` của `KnownFacesGuard`, đồng thời giữ khoảng nghỉ ~60s giữa Run 1 và Run 2 để cửa sổ `FACE_REQUESTS_PER_MINUTE=10` của Staging được làm mới hoàn toàn.
- Ảnh khuôn mặt hợp lệ cho AWS Rekognition `IndexFaces` trên Staging được resolve theo thứ tự ưu tiên: `E2E_KNOWN_FACE_IMAGE_PATH` -> `artifacts/newman/fixtures/face-valid.png` -> `docs/test/FACE_TEST6_2026-11-23/evidence/crops/TC02-no-glasses-final-1795410461.084077-hx9jgm-r1.png`.

---

## 3. Ma trận Test Case Hộp đen (`E2E-C3-001` .. `E2E-C3-012`)

| Case ID      | Dòng Spec | Module / Nhóm chức năng                  | Kỹ thuật hộp đen                 | Mục tiêu & Điều kiện kiểm chứng chính                                                                                                                                     |
| ------------ | :-------: | ---------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E2E-C3-001` |   `:41`   | Known Faces — Create & Persistence       | EP (Happy Path) + Persistence    | Caregiver A mở tab `Người quen` -> `Thêm mới` -> nhập `[QA-PHAT]` + quan hệ + 1 ảnh hợp lệ -> `POST 201`, hiện notice & card (`1 ảnh`), `reload` vẫn còn.                 |
| `E2E-C3-002` |   `:79`   | Known Faces — Edit (`KnownFaceEditor`)   | EP (Happy Path) + Persistence    | Mở `Sửa / Liên kết Viewer`, kiểm tra dropdown `linkedUserId` có `Chưa liên kết` (chỉ Viewer), sửa tên & quan hệ -> `PATCH 200`, `reload` vẫn lưu giá trị mới.             |
| `E2E-C3-003` |  `:130`   | Known Faces — Delete & Cancel Guard      | State Transition / Cancel Guard  | Bấm `Xóa` -> xác nhận hộp thoại cảnh báo vĩnh viễn -> bấm `Hủy` (card giữ nguyên) -> mở lại & bấm `Xóa vĩnh viễn` (`DELETE 202/204`), reload vẫn mất.                     |
| `E2E-C3-004` |  `:170`   | Known Faces — Duplicate Name Conflict    | EP (Negative) / Conflict (`409`) | Tạo `[QA-PHAT]` thứ hai trùng `personName` -> `POST 409`, `role="alert"` hiện `Tên người quen đã tồn tại.`, modal vẫn mở để người dùng chỉnh lại.                         |
| `E2E-C3-005` |  `:205`   | Known Faces — Form Validation & BVA 0..5 | BVA + EP (Validation)            | Thiếu tên / chỉ khoảng trắng / 0 ảnh -> nút `Đăng ký` disabled; chọn đủ 5 ảnh hiện `(5/5)`, `Đã chọn đủ 5 ảnh`, input bị disable; bấm `Bỏ ảnh` về `(4/5)`.                |
| `E2E-C3-006` |  `:246`   | Known Faces — Invalid `.txt` Upload      | EP (Negative)                    | Upload `invalid-note.txt` -> submit trả `400 INVALID_IMAGE`, `role="alert"` hiển thị thông báo lỗi định dạng ảnh, modal không crash.                                      |
| `E2E-C3-007` |  `:269`   | Known Faces — Corrupt JPG & No-Face PNG  | EP (Negative) + Quality Gate     | Upload `corrupt-image.jpg` -> `400 INVALID_IMAGE`; đổi sang `no-face-blank.png` -> `422 NO_FACE_DETECTED` + alert preview `Không tìm thấy khuôn mặt. Hãy thay ảnh.`.      |
| `E2E-C3-008` |  `:304`   | Known Faces — Household Isolation        | Decision Table / Multi-Tenant    | Caregiver B tạo `[QA-PHAT]` ở Hộ B (`201`, thấy ở Hộ B) -> Caregiver A mở tab `Người quen` không thấy hồ sơ Hộ B; `finally` xóa sạch ở Hộ B.                              |
| `E2E-C3-009` |  `:344`   | Known Faces — RBAC (`VIEWER` & `ADMIN`)  | Decision Table / RBAC            | `VIEWER` chỉ thấy `dashboard/playback/events/settings` (ẩn `known-faces`/`cameras`), gọi `POST /api/v1/known-faces` trả `403`; `ADMIN` ẩn `known-faces`.                  |
| `E2E-C3-010` |  `:389`   | Events — Staging Filter & Modal          | EP + Conditional Live Check      | Caregiver A lọc `Loại thông báo` theo `Người lạ` (`UNKNOWN_PERSON`) và `Phát hiện người` (`PERSON_DETECTED`), mở chi tiết nếu có dữ liệu hoặc xác nhận empty state.       |
| `E2E-C3-011` |  `:428`   | Events — `KNOWN`/`UNKNOWN` Badges        | Deterministic Route Stubbing     | Viewer nhận payload deterministic (`KNOWN` `[QA-PHAT] Minh` & `UNKNOWN`), xác nhận badge `EventCard` (`Nhận ra [QA-PHAT] Minh`, `Người lạ`) & `EventDetailModal`.         |
| `E2E-C3-012` |  `:561`   | Cameras — Debug & AI Box/OSD Controls    | State Toggle + Graceful Viewport | Caregiver A vào `Camera trực tiếp`, bật/tắt `Debug View`, `Person boundary`, `Zone boundary`, chuyển `Lưới` bật/tắt `OSD` & `AI Box`, xác nhận SVG live hoặc placeholder. |

---

## 4. Kết quả thực thi 2 lượt Staging liên tiếp (`Run 1` & `Run 2`)

### 4.1. Tổng quan 2 lượt chạy

- **Lệnh thực thi:** `pnpm --filter @cam/web exec playwright test --project=staging-no-setup e2e/specs/03-known-faces-tracking.spec.ts`

| Chỉ số                          | Run 1 (`RUN-E2E-C3-STAGING-01`)             | Run 2 (`RUN-E2E-C3-STAGING-02`)             | Ngưỡng Gate 4         |
| ------------------------------- | ------------------------------------------- | ------------------------------------------- | --------------------- |
| Thời gian bắt đầu – kết thúc    | `08/12/2026 10:31:56` – `10:32:27`          | `08/12/2026 10:33:46` – `10:34:15`          | 2 lượt liên tiếp      |
| Thời lượng tổng (JUnit / Wall)  | **28.459s** (tổng thời gian test `47.968s`) | **26.921s** (tổng thời gian test `44.317s`) | —                     |
| **Pass / Fail / Skip**          | **12 Pass / 0 Fail / 0 Skip**               | **12 Pass / 0 Fail / 0 Skip**               | **100% Pass, 0 Fail** |
| Số lần retry / flake            | **0**                                       | **0**                                       | 0 flake               |
| Artifact lỗi (trace/screenshot) | Không phát sinh (0 failure)                 | Không phát sinh (0 failure)                 | 0 lỗi                 |

### 4.2. Kết quả chi tiết từng Test Case

| Case ID      | Run 1 (`RUN-E2E-C3-STAGING-01`) | Run 2 (`RUN-E2E-C3-STAGING-02`) | Tên kịch bản trong Playwright                                                                   |
| ------------ | :-----------------------------: | :-----------------------------: | ----------------------------------------------------------------------------------------------- |
| `E2E-C3-001` |       **Pass** (`6.064s`)       |       **Pass** (`5.208s`)       | `E2E-C3-001: Caregiver creates known face and persists across reload`                           |
| `E2E-C3-002` |       **Pass** (`5.967s`)       |       **Pass** (`4.673s`)       | `E2E-C3-002: Caregiver edits known face metadata & Viewer link options via KnownFaceEditor`     |
| `E2E-C3-003` |       **Pass** (`3.540s`)       |       **Pass** (`4.485s`)       | `E2E-C3-003: Caregiver cancels delete guard then permanently deletes known face`                |
| `E2E-C3-004` |       **Pass** (`2.804s`)       |       **Pass** (`2.655s`)       | `E2E-C3-004: Duplicate known face personName returns 409 conflict without closing modal`        |
| `E2E-C3-005` |       **Pass** (`2.457s`)       |       **Pass** (`2.106s`)       | `E2E-C3-005: Known face form validation & BVA (name required, 0/5 to 5/5 image limit)`          |
| `E2E-C3-006` |       **Pass** (`1.871s`)       |       **Pass** (`1.911s`)       | `E2E-C3-006: Negative upload rejects .txt file with 400 INVALID_IMAGE without crash`            |
| `E2E-C3-007` |       **Pass** (`2.713s`)       |       **Pass** (`3.293s`)       | `E2E-C3-007: Negative upload rejects corrupt .jpg (400) and no-face PNG (422 NO_FACE_DETECTED)` |
| `E2E-C3-008` |       **Pass** (`8.100s`)       |       **Pass** (`6.884s`)       | `E2E-C3-008: Household isolation keeps Household B known faces hidden from Household A`         |
| `E2E-C3-009` |       **Pass** (`4.300s`)       |       **Pass** (`3.884s`)       | `E2E-C3-009: RBAC hides known-faces from Viewer and Admin and blocks Viewer POST with 403`      |
| `E2E-C3-010` |       **Pass** (`2.813s`)       |       **Pass** (`2.412s`)       | `E2E-C3-010: Caregiver filters UNKNOWN_PERSON and PERSON_DETECTED events on Staging`            |
| `E2E-C3-011` |       **Pass** (`3.024s`)       |       **Pass** (`3.333s`)       | `E2E-C3-011: Viewer EventCard & EventDetailModal render deterministic KNOWN and UNKNOWN badges` |
| `E2E-C3-012` |       **Pass** (`4.315s`)       |       **Pass** (`3.473s`)       | `E2E-C3-012: Camera viewport debug & grid AI box / OSD tracking controls behave cleanly`        |

---

## 5. Defect & Đồng bộ Google Sheets

- **Defect phát hiện trên Staging:** **0** (không phát sinh defect mới trong cả 2 lượt chạy Staging; một lỗi selector ở giai đoạn phát triển test nội bộ là `eventCardByTitle` thiếu `exact: true` đã được sửa trước khi chạy Staging tại `apps/web/e2e/pages/face-tracking.page.ts:126-134`).
- **Đồng bộ Google Sheets (`1nkJfefGmFN6GAN38k7t-WycAabc8qEzqvk3swqBrwJk`):**
  - `PW-Phat`: cập nhật 12 test case Tier 4 (`E2E-C3-001` .. `E2E-C3-012`) từ dòng 5 đến dòng 16 (đủ 20 cột `A..T`).
  - `06_Lan_chay`: bổ sung `RUN-E2E-C3-STAGING-01` và `RUN-E2E-C3-STAGING-02` (giữ nguyên toàn bộ lịch sử trước đó).
  - `07_Ket_qua`: bổ sung 24 dòng kết quả chi tiết (12 case × 2 lượt chạy, khóa duy nhất `<Run ID>|<Case ID>`, cột `Kiểm tra bản ghi = Đủ trường`).
  - `10_Defect`: không ghi thêm dòng nào do không có defect Staging.
