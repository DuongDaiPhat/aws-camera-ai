# Playwright người thứ 2 — Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Triển khai trong phiên hiện tại. Có một lượt rà soát độc lập toàn bộ thay đổi ở cuối phần code.

**Goal:** Hoàn thành phần người thứ 2 trong kế hoạch nhóm bằng bộ kiểm thử UI mocked và vòng đời dữ liệu live, có truy vết từng ca và bằng chứng chạy.

**Architecture:** Dùng hạ tầng Playwright của PR0, bốn Page Object và một mock factory riêng của nhóm quản lý. Test mocked cô lập state theo test, test live dùng tài khoản/hộ test riêng và cleanup theo ID. Assertion nghiệp vụ nằm ở spec, không nằm trong POM.

**Tech Stack:** Next.js 15, React 18, TypeScript, Node.js >=22, pnpm 9.12.0, `@playwright/test` theo phiên bản PR0 khóa, Chromium và kiểu dữ liệu `@cam/contracts`.

**Spec:** [Đặc tả và 99 nhóm kịch bản](../specs/2026-12-05-playwright-person-2-design.md). Đọc spec trước khi bắt đầu. Tài liệu đầu vào là `C:/Users/anhnk/Downloads/playwright_e2e_plan.md`.

**Trạng thái:** Đã tạo test code cho đủ 99 nhóm. Lỗi Wellness đã sửa và chạy hồi quy đạt; các ca live bị chặn bởi môi trường. Xem [báo cáo thực thi](../../test/PLAYWRIGHT_PERSON_2_RESULTS.md). Checkbox chỉ đánh dấu bước có bằng chứng, các bước nghiệm thu còn thiếu được giữ mở.

## Global Constraints

- Hai project `ui-mocked`/`e2e-live`. Chỉ `ui-mocked` cài route mock API.
- Dùng `CAREGIVER` cho quản lý hộ. Mở `/` rồi bấm menu thực tế, không tạo URL màn hình giả.
- Không sửa file PR0 hoặc file người thứ 1 sở hữu trong nhánh song song, không tạo barrel `index.ts`.
- Không dùng `waitForTimeout`, `force: true`, retry mù hoặc `networkidle` để che lỗi.
- Context/state riêng từng test, không có ca dựa vào test đã chạy trước.
- Selector role/label/text ưu tiên trước testid. Chỉ chạm `src/` thuộc phần người thứ 2 khi cần selector. Ngoại lệ đã được người dùng cho tiếp tục: sửa race refresh của Wellness kèm hai ca unit hồi quy.
- Không hardcode secret. Không commit auth state, báo cáo chứa token hoặc ảnh người thật chưa được phép.
- Live chỉ dùng môi trường/hộ test riêng, cleanup tài nguyên do run tạo và khôi phục rule với version mới nhất.
- Mục tiêu thời gian theo plan nhóm: `ui-mocked` dưới 2 phút và `e2e-live` 3–5 phút trên runner đã thống nhất.
- Nhóm mocked phải qua 3 lần chạy không retry. Không có ca required bị skip/fixme để làm xanh.
- Lỗi chức năng được ghi defect cùng test tái hiện, không tự mở rộng sang sửa production ngoài phân công.

## Review Focus

1. Cookie còn nhưng sessionStorage thiếu trong context mới khiến chuyển về login — kiểm chứng ở Task 0 và smoke đầu Task 1.
2. Route bootstrap thiếu, SSE không đúng hoặc CORS lỗi làm test gọi backend thật — kiểm chứng fail-fast và chặn egress API ở Task 1.
3. Response camera/trang cũ đến muộn và payload upload bị lệch ảnh/chỉ số — ZN-02, WL-12 ở Task 3 và NF-06/NF-07 ở Task 2.
4. QR/polling và xóa bất đồng bộ bị kiểm tra trước khi hoàn tất — TG-03/TG-05 ở Task 5, NF-11 ở Task 2 và LV-01 ở Task 7.
5. Live assertion thất bại làm rác dữ liệu hoặc ghi đè rule người khác — cleanup trong `finally`, chạy một worker và xác minh phục hồi ở Task 7.

## 1. Cấu trúc file và giao diện

Bảng sau ghi các file thuộc lần triển khai này. Các file dưới `apps/web/e2e/` đã được tạo. Cấu hình Playwright được kế thừa từ commit PR0, giữ nguyên trong nhánh người thứ 2.

| File                                              | Tạo/sửa            | Đầu ra                                                            |
| ------------------------------------------------- | ------------------ | ----------------------------------------------------------------- |
| `apps/web/e2e/fixtures/mocks/management.mocks.ts` | Tạo                | `createManagementMocks()` với state và handlers riêng mỗi test    |
| `apps/web/e2e/fixtures/assets/management/`        | Tạo                | JPEG/PNG/WebP giả nhỏ, ảnh hỏng, ảnh live riêng ngoài Git khi cần |
| `apps/web/e2e/pages/known-faces.page.ts`          | Tạo                | `KnownFacesPage`                                                  |
| `apps/web/e2e/pages/zones.page.ts`                | Tạo                | `ZonesPage`                                                       |
| `apps/web/e2e/pages/household.page.ts`            | Tạo                | `HouseholdPage`, gồm mở màn wellness                              |
| `apps/web/e2e/pages/settings.page.ts`             | Tạo                | `SettingsPage`                                                    |
| `apps/web/e2e/mocked/known-faces-zones.spec.ts`   | Tạo                | 14 nhóm NF + 16 nhóm ZN                                           |
| `apps/web/e2e/mocked/family-wellness.spec.ts`     | Tạo                | 10 nhóm HH + 12 nhóm WL                                           |
| `apps/web/e2e/mocked/settings-escalation.spec.ts` | Tạo                | 10 nhóm TG + 14 nhóm ST + 10 nhóm ES                              |
| `apps/web/e2e/mocked/responsive-a11y.spec.ts`     | Tạo                | 8 nhóm QA, parameterized theo màn và viewport                     |
| `apps/web/e2e/live/crud-lifecycle.spec.ts`        | Tạo                | 5 nhóm LV                                                         |
| `docs/test/PLAYWRIGHT_PERSON_2_RESULTS.md`        | Tạo lúc triển khai | Sổ theo dõi case, dữ liệu parameterized, kết quả và artifact      |
| Các component trong phạm vi ở spec §2             | Chỉ khi cần        | Selector ổn định, không thay đổi hành vi                          |

### Giao diện PR0 đã xác nhận

PR0 export `MockRouteHandler(ctx): boolean | Promise<boolean>`, `MockRequestContext`, `fulfillJson(route, body, status?)`, `installApiMocks(page, handlers, options?)`, `MOCK_USERS` và `seedMockSession(page, baseURL, token?)`. Dùng trực tiếp các export này, không sửa file chung. Factory và fixture riêng người thứ 2 xử lý state/guard theo spec §5.

### Giao diện riêng người thứ 2

- `createManagementMocks(scenario?: ManagementScenario): { handlers: ApiMockHandler[]; state: ManagementState }`. Scenario là `'ready' | 'empty' | 'unlinked'`, mặc định `'ready'`. Các field state theo spec §5, payload theo contracts.
- `KnownFacesPage(page: Page)`: `open()`, `openCreate()`, `fillIdentity(name: string, relationship?: string, viewerId?: string)`, `uploadImages(paths: string[])`, `chooseFace(fileName: string, faceIndex: number)`, `submitCreate()`, `openEdit(personName: string)`, `saveEdit()`, `requestDelete(personName: string)`, `confirmDelete()`. Method đều trả `Promise<void>`, faceIndex zero-based.
- `ZonesPage(page: Page)`: `open()`, `selectCamera(cameraName: string)`, `startCreate()`, `drawPolygon(points: readonly [number, number][])`, `fillZone(input: ZoneFormInput)`, `save()`, `openEdit(zoneName: string)`, `requestDelete(zoneName: string)`, `confirmDelete()`. `ZoneFormInput` có `name`, `slug?`, `zoneType?`, `minDwellSeconds?`, `activeFrom?`, `activeTo?`, `isEnabled?` theo type request hiện tại. POM tính pixel từ bounding box, không hardcode tọa độ màn hình.
- `HouseholdPage(page: Page)`: `open()`, `openWellness()`, `createViewer(input: ViewerFormInput)`, `setCameraGrants(memberName: string, grants: CameraGrantInput[])`, `openContact(contactName?: string)`, `saveContact(input: ContactFormInput)`, `saveSchedule(input: WellnessFormInput)`. Input là type form xuất từ chính file này, field khớp request contract. Dùng locator trực tiếp trong spec cho các thao tác hủy/lỗi riêng lẻ, không thêm method cho mọi click.
- `SettingsPage(page: Page)`: `open(role?: 'CAREGIVER' | 'VIEWER')`, `openTelegram(kind: 'personal' | 'group')`, `refreshTelegramCode()`, `setAiModule(code: 'M1' | 'M2a' | 'M3' | 'M4' | 'M5', enabled: boolean)`, `openRule(eventType: string)`, `saveRule(eventType: string)`. Mặc định role CAREGIVER. Form khác thao tác qua role/label có scope, không bọc thêm method nếu chỉ dùng một lần.

Mọi POM method trên trả `Promise<void>`. Các type form được khai báo tại file POM sở hữu chúng, không ghi lại toàn bộ schema API bằng tay. Type dùng chung thật sự import từ contracts.

Ánh xạ type cụ thể trong `household.page.ts`: `ViewerFormInput = components['schemas']['CreateHouseholdMemberRequest']`, `CameraGrantInput = components['schemas']['HouseholdCameraGrant'] & { cameraName: string }`, `ContactFormInput = components['schemas']['HouseholdContactRequest']`, `WellnessFormInput = components['schemas']['CreateWellnessScheduleRequest']`. `components` import từ `@cam/contracts`. Dữ liệu nhập như ngày trong tuần được POM chọn qua checkbox, không gán trực tiếp React state.

## 2. Thứ tự triển khai

```text
Task 0 PR0 + phiên + môi trường
  → Task 1 mocks/fixtures/smoke
  → Task 2 người quen
  → Task 3 vùng giám sát
  → Task 4 gia đình + wellness
  → Task 5 Telegram + settings + escalation
  → Task 6 responsive + lỗi trình duyệt
  → Task 7 live CRUD + cleanup
  → Task 8 chạy tổng + cập nhật bằng chứng
```

### Task 0 — Nhận PR0 và xác nhận điều kiện chạy

**Files đọc:** `apps/web/playwright.config.ts`, `apps/web/package.json`, `e2e/fixtures/auth.fixture.ts`, `api-mock.fixture.ts`, `apps/web/src/lib/auth-session.ts`, `api-client.ts`, `middleware.ts`. Không sửa các file PR0 trong nhánh người thứ 2.

**Consumes:** PR0 đã vào main, giao diện fixture ở spec §5.

**Produces:** Nhánh `test/e2e-faces-zones-household` kế thừa PR0 đã có sẵn, phát lại trên nguồn 702a81a như quyết định ở mục 4, xác nhận env và một phiên CAREGIVER dùng lại được. Nếu source main khác commit đối chiếu, đọc lại các hành vi thay đổi trước khi code.

- [x] Xác nhận PR0 commit 977563f tồn tại trên remote; ghi nhận PR0 chưa merge main và dùng commit kế thừa feb1e3c theo quyết định mục 4. Xác nhận working tree gốc không có thay đổi chưa được bảo vệ. Giữ lại hai tài liệu này khi chuyển checkout. Không reset/clean, không commit trực tiếp main. Tạo nhánh đúng tên plan khi bắt đầu triển khai.
- [x] Chạy `pnpm install --frozen-lockfile`, sau đó `pnpm --filter @cam/web exec playwright install chromium`. Kỳ vọng dependency và Chromium sẵn sàng, không tự chỉnh lockfile để né lỗi PR0.
- [x] Chạy `pnpm --filter @cam/web exec playwright test --list`. Kỳ vọng thấy project đúng và không gom test live vào mocked. Nếu PR0 chưa có sample spec, dùng smoke tối thiểu rồi kiểm tra lại trong Task 1.
- [x] Kiểm tra hợp đồng handler, route precedence, bootstrap, auth fixture, guard console/pageerror và Clock. Mọi khác biệt cần sửa ở PR0, sau đó cập nhật type trong plan trước khi code tiếp.
- [ ] Xác nhận auth fixture tạo cookie trước goto, khôi phục sessionStorage đúng origin cho context mới và `/auth/me` đúng role. Live fixture đăng nhập thật, không nạp token mock vào live. Việc chạy auth live còn BLOCKED_ENV nên bước nghiệm thu này giữ mở.
- [x] Ghi trong sổ kết quả commit PR0, commit source, web/API base, auth provider và điều kiện 5 ca live. Thiếu điều kiện live vẫn tiếp tục các task mocked, giữ các ca liên quan BLOCKED_ENV.

### Task 1 — Mock state riêng và smoke phần quản lý

**Create:** `management.mocks.ts`, asset nhỏ trong `e2e/fixtures/assets/management/`, khung `known-faces.page.ts`, ca đầu tiên trong `known-faces-zones.spec.ts`, `docs/test/PLAYWRIGHT_PERSON_2_RESULTS.md`.

**Consumes:** Hai helper PR0 đã chốt ở Task 0.

**Produces:** `createManagementMocks()` và `KnownFacesPage.open()` đúng giao diện §1. Factory state riêng, route GET đọc state sau mutation.

- [x] Viết `E2E2-NF-01 empty list` trước: fixture tạo CAREGIVER, cài mocks trước điều hướng, mở `/` và bấm `Người quen`, assert empty state. Chạy riêng ca và xác nhận fail vì mock/POM phần quản lý chưa được triển khai.
- [x] Tạo factory ba scenario. Thêm bootstrap thực sự cần từ khi mở dashboard đến Người quen. Có endpoint errors theo response shape API hiện tại, có fixture preview/ảnh hợp lệ, không trả blanket `[]` cho mọi path.
- [x] Tạo `KnownFacesPage.open()` bằng locator role/label theo source. Chạy `pnpm --filter @cam/web test:e2e known-faces-zones --grep E2E2-NF-01 --retries=0`, kỳ vọng PASS và không request API nào rơi ra backend thật.
- [x] Gọi factory hai lần, sửa state của bản thứ nhất rồi kiểm tra bản thứ hai vẫn nguyên. Dùng ca smoke độc lập để xác nhận không phụ thuộc thứ tự chạy, không cần tạo bộ unit test cho thư viện mock.
- [x] Cố ý thiếu một bootstrap route để kiểm tra guard báo method/path đúng, sau đó khôi phục. Kiểm tra bootstrap và SSE cùng origin; CORS khác origin không được chứng minh ở môi trường mocked này và được ghi là giới hạn bằng chứng. Ghi kết quả kiểm tra guard trong sổ, không để test cố ý đỏ trong commit.
- [x] Lập bảng theo dõi đủ 99 ID với trạng thái PLANNED/NOT_RUN, liên kết ca đã code sang đúng title và file. Chỉ cập nhật PASS từ lần chạy thật.

### Task 2 — Người quen và upload ảnh

**Modify:** `known-faces.page.ts`, `management.mocks.ts`, `known-faces-zones.spec.ts`, sổ kết quả. Chỉ thêm selector ở component người quen nếu cần.

**Consumes:** Factory và auth fixture Task 1. Type `KnownFace`/DTO từ contracts và `known-faces-client.ts`.

**Produces:** Đủ `E2E2-NF-01..14`, các method `KnownFacesPage` ở §1. Mock GET/POST/PATCH/DELETE nhất quán, DELETE đúng hai hình dạng backend `204` rỗng và `202/SYNC_PENDING`.

- [x] Bổ sung ca thiếu tên/ảnh, multipart một ảnh và nhiều khuôn mặt trước khi hoàn thiện các POM method. Mỗi ca assert payload và bản ghi qua UI, không chỉ response status.
- [x] Hoàn thiện POM và handlers. Dùng `setInputFiles` cho JPEG/PNG/WebP. Request multipart được kiểm tra qua parser phù hợp header boundary, không assert chuỗi raw boundary cố định.
- [x] Parameterize biên tên/quan hệ và 1/5/quá 5 ảnh theo spec. Thêm NF-06 gỡ ảnh giữa và NF-07 chọn mặt rồi gửi lại để kiểm tra đúng file/index.
- [x] Bổ sung sửa/liên kết/bỏ liên kết, phân trang, request lỗi/chậm, hủy upload và xóa bất đồng bộ. Tách state tiếp nhận xóa khỏi GET sau khi worker hoàn tất.
- [x] Chạy `pnpm --filter @cam/web test:e2e known-faces-zones --grep E2E2-NF --retries=0`. Kỳ vọng toàn bộ biến thể đã khai báo PASS, không có thiếu route hoặc console lỗi bất ngờ.
- [x] Cập nhật từng ID và biến thể trong sổ kết quả. Nếu hành vi app sai, ghi FAIL/issue và giữ yêu cầu hợp lý của spec.

### Task 3 — Vùng giám sát, polygon và Frigate sync trên UI

**Create/Modify:** `zones.page.ts`, `management.mocks.ts`, `known-faces-zones.spec.ts`, sổ kết quả. Selector tùy nhu cầu trong component zones.

**Consumes:** Factory Task 1, `zone-geometry.ts`, `ZoneForm.tsx`, `CameraZonePreview.tsx`, camera/zone contracts.

**Produces:** `ZonesPage` ở §1 và `E2E2-ZN-01..16`. Handler zones phân tách theo camera ID, không dùng một mảng zones cho mọi camera.

- [x] Viết ca tạo tam giác và ca polygon chưa đủ 3 điểm. Lưu chỉ thành công ở ca hợp lệ, assert POST đúng camera và tọa độ chuẩn hóa.
- [x] Implement `drawPolygon()` dựa trên bounding box của SVG có aria-label `Các vùng được cấu hình trên camera`. Nếu selector đỉnh không đủ ổn định, thêm testid nhỏ trong đúng component, không chỉnh DashboardView.
- [x] Thêm lỗi trùng/thẳng hàng/tự cắt, undo/hủy/kéo đỉnh, slug/tên/dwell/giờ/loại vùng và chỉnh sửa không mất polygon. Lỗi tọa độ không thể nhập bằng UI được giữ ở UT/IT, không dùng evaluate sửa state React để giả thao tác người dùng.
- [x] Viết ZN-02 với response camera A được giữ lại, chuyển B và trả B trước, sau đó thả A. Assert list, tên camera và polygon vẫn là B.
- [x] Thêm dialog bỏ draft với accept/dismiss rõ ràng, xóa, lỗi mutation, chống gửi trùng và state sync. Retry chỉ assert API đúng camera và state mới, không khẳng định Frigate thật đã chạy.
- [x] Chạy `pnpm --filter @cam/web test:e2e known-faces-zones --grep E2E2-ZN --retries=0`. Kỳ vọng đủ các biến thể PASS, ZN-16 sai số tọa độ không quá `0.01` ở hai viewport.

### Task 4 — Gia đình và Kiểm tra an toàn

**Create/Modify:** `household.page.ts`, `family-wellness.spec.ts`, `management.mocks.ts`, sổ kết quả. Selector tùy nhu cầu trong household/wellness.

**Consumes:** Household, KnownFace, Camera, WellnessSchedule và WellnessCheck types, state từ Task 1.

**Produces:** `HouseholdPage` ở §1, đủ `E2E2-HH-01..10` và `E2E2-WL-01..12`.

- [x] Viết ca tạo Viewer JWT và ca tạo lịch cần người liên kết trước. Sau đó hoàn thiện thao tác POM và POST/PUT/PATCH/DELETE state trong factory.
- [x] Thêm form JWT/Cognito, biên mật khẩu và grants riêng live/playback, lỗi trùng email/403, hủy/xóa thành viên và bảo vệ chủ hộ.
- [x] Bổ sung CRUD liên hệ, biên tối đa 3, định dạng số, request chậm và hủy form. GET sau mutation phải hiển thị dữ liệu đúng.
- [x] Thêm lịch theo ngày/múi giờ, biên lookback/grace, camera trống/cụ thể, sửa/hủy/bật/tắt/xóa. Khi backend từ chối bật vì thiếu Telegram, giữ lỗi và trạng thái canonical.
- [x] Viết WL-10/11 với status và điều kiện quyền thực tế. Không tự thêm menu wellness cho Viewer. Ghi ca giao nhau xác nhận cảnh báo trên dashboard để người thứ 1 gắn ID test của họ khi bàn giao.
- [x] Viết WL-12 bằng cách giữ response trang cũ, thả response trang mới trước. Assert đúng trang, dữ liệu và trạng thái nút, không dùng chờ cứng.
- [x] Chạy `pnpm --filter @cam/web test:e2e family-wellness --retries=0`. Kỳ vọng mọi biến thể HH/WL đã khai báo PASS, cập nhật kết quả và ID bàn giao nếu đã có.

### Task 5 — Telegram, cài đặt và escalation

**Create/Modify:** `settings.page.ts`, `settings-escalation.spec.ts`, `management.mocks.ts`, sổ kết quả. Selector tùy nhu cầu trong settings/household.

**Consumes:** Account/EmailAlertSettings/PhoneAlertSettings/AiModules/EscalationRule types, `useEscalationRules.ts`, `escalation-wait-settings.ts` và Telegram polling thực tế.

**Produces:** `SettingsPage` ở §1, `E2E2-TG-01..10`, `E2E2-ST-01..14`, `E2E2-ES-01..10`.

- [x] Viết trước TG-01/03, ST-06/08 và ES-02/08. Hoàn thiện POM cùng handler cần thiết, assert endpoint chủ hộ thay vì endpoint global.
- [x] Cài Clock trước goto cho TG-03. Dùng thời điểm cố định và tua qua deadline. Assert hết hạn và link/QR ẩn. Sau tạo mã mới dùng deadline mới từ response.
- [x] TG-05 đổi mock GET account/group sau lần poll xác định, tua đủ một chu kỳ rồi chờ API/UI. Không gọi app Telegram hay webhook thật. Kiểm tra đóng panel và tạo mã cho đúng memberId.
- [x] Thêm profile, hai provider đổi mật khẩu, preferences, Viewer localStorage hỏng/không ghi được và dữ liệu theo user. Lỗi storage phải được cài trước ứng dụng chạy, chỉ áp dụng origin test.
- [x] Thêm điện thoại lưu/xóa/chuẩn hóa và đồng bộ hồ sơ, capabilities SMS/call tắt. Thêm email OFF/PENDING/VERIFIED, thay A bằng B và server lỗi. Không dùng assert nhận SMS/email thật trong mocked.
- [x] Parameterize M1/M2a/M3/M4/M5 và retention/quota. Assert payload đầy đủ, cờ khác không đổi, reload vẫn giữ cấu hình và các màn quản lý còn truy cập được khi module tắt.
- [x] Parameterize các boundary ngưỡng/chờ/highWait, FIRE/WELLNESS, dirty/cancel/busy và rule nội bộ. ES-08 trả 409 lần đầu, GET version mới rồi PUT lại đúng version mới, không tự đổi rule server sau lỗi.
- [x] Chạy `pnpm --filter @cam/web test:e2e settings-escalation --retries=0`. Kỳ vọng đủ 34 nhóm TG/ST/ES và các biến thể tương ứng PASS, cập nhật sổ.

### Task 6 — Responsive, bàn phím và guard lỗi trình duyệt

**Create:** `responsive-a11y.spec.ts`. **Modify:** POM/mock tương ứng nếu thiếu dữ liệu, sổ kết quả. Guard toàn cục do PR0 sở hữu.

**Consumes:** Bốn POM và dữ liệu sẵn từ Task 2–5, guard của PR0.

**Produces:** Đủ `E2E2-QA-01..08`, không thêm dependency axe hoặc thay cấu trúc menu chung.

- [x] Parameterize các màn Người quen/Khu vực/Gia đình/Kiểm tra an toàn/Cài đặt và viewport `1440x900`, `390x844`. Assert màn sẵn sàng trước đo `scrollWidth <= clientWidth` và thao tác nút chính.
- [x] Kiểm tra mở menu mobile và đóng sau chuyển màn bằng selector thực tế. Nếu thiếu accessibility ở menu chung, ghi defect cho chủ sở hữu, không tự sửa chéo vùng source.
- [x] Thêm dữ liệu dài, form/dialog mở và thao tác bằng Tab/Shift+Tab/Enter/Space. Chỉ kết luận các tiêu chí đã kiểm tra, không ghi WCAG passed chung chung.
- [x] Kiểm tra guard chạy trước goto, lỗi console/pageerror cố ý tạm thời làm test đỏ và có thông tin nguồn. Gỡ lỗi cố ý rồi chạy lại. Các ca lỗi HTTP mong đợi phải có allowlist cụ thể, không tắt toàn bộ console.error.
- [x] Chạy `pnpm --filter @cam/web test:e2e responsive-a11y --retries=0`. Kỳ vọng các biến thể PASS, ghi defect/giới hạn thiết bị nếu có.

### Task 7 — Live CRUD và phục hồi dữ liệu

**Create:** `live/crud-lifecycle.spec.ts`. **Modify:** POM khi cần thao tác tái sử dụng, sổ kết quả. Không import `management.mocks.ts` vào test live.

**Consumes:** Auth live PR0, bốn POM, `E2E_*` ở spec §9 và môi trường test chuyên dụng.

**Produces:** `E2E2-LV-01..05`, registry tài nguyên do test tạo đặt cục bộ trong file live và cleanup trong `finally`/afterEach. Không thêm script reset DB.

- [x] Kiểm tra `/auth/me` và camera/hộ test. Thiếu credential/preview/ảnh hoặc dependency thật phải dừng ca với lý do BLOCKED_ENV rõ ràng. Command live bắt buộc không được exit 0 chỉ vì skip hết test.
- [x] Viết từng vòng đời độc lập, tên tài nguyên có `e2e2_<UUID không dấu gạch>`. Setup phụ trợ có thể dùng API, nhưng create/update/delete được đo phải thực hiện qua UI, sau đó API đọc lại.
- [ ] LV-01 upload ảnh được phép sử dụng qua UI. Poll delete có deadline 60 giây và tần suất hợp lý bằng assertion/polling, không sleep 60 giây. Hết hạn ghi FAIL cùng sync status, không coi 202 là hoàn tất xóa.
- [ ] LV-02 ghi hai cột kết quả CRUD và Frigate sync, không gộp thành một PASS. LV-04 chỉ tạo lịch disabled, LV-05 chỉ dùng contact test mới và không gửi cảnh báo thật.
- [ ] LV-03 chụp cấu hình gốc và version trả về sau mutation do test thực hiện. `finally` GET version mới nhất, chỉ PUT khôi phục giá trị gốc khi version đó vẫn là version cuối run quan sát được. Nếu version khác hoặc PUT trả 409, dừng phục hồi tự động và ghi rõ conflict, không ghi đè cấu hình không thuộc run. Dùng hộ riêng và một worker để tránh tình huống này.
- [ ] Cố ý làm một assertion thất bại sau khi tạo tài nguyên, kiểm tra cleanup vẫn chạy và GET không còn tài nguyên đó. Sau đó bỏ lỗi cố ý, chạy lại vòng đời. Cleanup lỗi phải làm run thất bại và ghi ID cần dọn, không nuốt lỗi.
- [ ] Chạy `pnpm --filter @cam/web test:e2e:live crud-lifecycle --workers=1 --retries=0`. Kỳ vọng 5 nhóm live PASS trên môi trường đủ điều kiện, không có API mock, không còn tài nguyên của run và rule đã được phục hồi.

### Task 8 — Chạy tổng, kiểm tra phạm vi và cập nhật báo cáo

**Modify:** `docs/test/PLAYWRIGHT_PERSON_2_RESULTS.md`, checkbox và trạng thái trong plan/spec khi có bằng chứng. Không sửa CI riêng trong nhánh người thứ 2.

**Consumes:** Các nhóm test đã viết ở Task 2–7.

**Produces:** Bộ kiểm thử có truy vết đầy đủ, log kiểm chứng và PR review được. Việc commit/push tuân theo chỉ dẫn Git hiện hành của người dùng tại thời điểm thực thi.

- [x] Chạy riêng bộ người thứ 2 ba lần: `pnpm --filter @cam/web test:e2e known-faces-zones family-wellness settings-escalation responsive-a11y --repeat-each=3 --retries=0`. Kỳ vọng không flaky/skipped, ghi số test thực tế và thời gian.
- [ ] Chạy `pnpm --filter @cam/web test:e2e --retries=0` để phát hiện xung đột với người thứ 1 sau khi cùng có mặt. Kỳ vọng toàn bộ project mocked PASS, chỉ số thời gian ghi riêng với thời gian build/install.
- [x] Chạy `pnpm --filter @cam/web exec eslint "e2e/**/*.ts"`, `pnpm --filter @cam/web typecheck`, `pnpm --filter @cam/web test` và `pnpm --filter @cam/web build`. Script lint hiện tại chỉ quét src, không dùng nó để kết luận E2E đã lint.
- [ ] Chạy `pnpm check:all` và các gate bắt buộc trong CI theo repo. Nếu chạm src, chạy coverage/diff coverage bằng quy trình CI hiện hành. Không tăng test coverage bằng cách loại trừ dòng production.
- [ ] Chạy live như Task 7 trên môi trường bàn giao, ghi chính xác Local/Staging. Nếu chỉ chạy local thì chỉ xác nhận local. Không ghi kết quả triển khai hoặc thiết bị thật từ mocked.
- [x] Mở HTML report, kiểm tra ít nhất một trace lỗi được tạo từ lỗi thử nghiệm đã gỡ và video demo nếu cần. Artifact phải đọc được, không chứa secret/dữ liệu thật chưa được phép chia sẻ.
- [x] So `git diff --name-only` với bảng ownership. Không có file PR0/người thứ 1 bị sửa. `pnpm check:secrets` đạt, asset đúng phạm vi, không có report/auth state được stage.
- [x] Điền mỗi ID đủ title, file, dữ liệu parameterized, commit, môi trường, thời gian, kết quả và evidence. Tổng số nhóm phải là 99, số test chạy lấy từ Playwright. Liệt kê tất cả FAIL/BLOCKED_ENV và ca bàn giao người thứ 1.
- [x] Chuẩn bị commit để review bộ kiểm thử, bản sửa Wellness và các tài liệu đi kèm. Người dùng đã yêu cầu commit/push nhánh mới; giữ nguyên các file Markdown.

## 3. Định nghĩa hoàn thành

Phần người thứ 2 hoàn tất khi 94 nhóm mocked và 5 nhóm live bắt buộc đã triển khai, mọi biến thể required PASS trên môi trường ghi trong báo cáo, không có test bị skip để bỏ qua thiếu điều kiện, cleanup được chứng minh và các gate bắt buộc đạt. Các phép nghiệm thu Telegram/SNS/Frigate/thiết bị thật ngoài bằng chứng browser được ghi riêng theo spec §9.

Thứ tự bắt đầu ngay khi triển khai: **Task 0 xác nhận PR0 → Task 1 smoke CAREGIVER mở Người quen → NF-03, NF-04, NF-07**. Không bắt đầu bằng việc cài thêm Playwright hoặc sửa CI trên nhánh `fix/mobile-camera-ai-sensors` hiện tại.

## 4. Nhật ký thực hiện và các quyết định

- Worktree mới `C:/Users/anhnk/.codex/worktrees/e2e-person-2/aws-camera-ai`, nhánh `test/e2e-faces-zones-household`. Checkout camera ban đầu được giữ nguyên.
- PR0 chưa merge main. Dùng lại commit PR0 977563f, phát lại trên nguồn 702a81a thành feb1e3c để đúng source đã dùng lập spec. Không lấy các spec người thứ 1, không sửa cấu hình/CI dùng chung.
- Giao diện fixture thực tế là `MockRouteHandler` và `seedMockSession`. Chuyển adapter riêng người thứ 2 sang giao diện này, giữ nguyên file PR0.
- Đã rà soát độc lập một lần. Bổ sung kiểm tra 204/202, multipart field name, ảnh thứ hai, hủy upload, dòng cuối trang, QR SVG thực tế, chặn egress và bảo vệ dữ liệu live.
- E2E2-WL-12 cùng hai unit regression đã quan sát RED trước sửa. Sau yêu cầu tiếp tục phương án đề nghị, sửa Wellness refresh bằng request ID, chỉ chấp nhận dữ liệu/lỗi mới nhất và vô hiệu hóa pending request trong cleanup. Unit và UI hồi quy đã GREEN; diff coverage source 15/15 dòng (100%).
- Các ca live giữ nguyên yêu cầu backend thật và cleanup. Thiếu credential/hộ/camera test thì báo BLOCKED_ENV, không skip thành công.
- Giữ log và artifact trong thư mục được Git bỏ qua `.superpowers/sdd/2026-12-05-playwright-person-2/` để phục vụ đối chiếu. Các file Markdown được giữ trong nhánh.

Điều kiện còn lại để hoàn tất nghiệm thu: cung cấp môi trường live chuyên dụng và chạy 5 vòng đời thật, giải quyết các gate AI ngoài phạm vi nếu cần một kết quả check:all xanh.

Checkbox mở ở Task 7 ghi nhận yêu cầu runtime live chưa thực hiện; code của năm vòng đời và cơ chế cleanup đã có. Task 8 còn mở phần tích hợp người thứ 1/CI chung, live/Staging và gate AI. Phần Git được thực hiện theo yêu cầu commit/push bổ sung của người dùng. Các kết quả UI/UT và artifact đã được cập nhật trong báo cáo.
