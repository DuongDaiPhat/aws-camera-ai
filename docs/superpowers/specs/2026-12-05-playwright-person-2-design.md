# Đặc tả kiểm thử Playwright cho người thứ 2

Ngày lập: 05/12/2026. Trạng thái: **đã triển khai test trên nhánh mới; đã sửa lỗi Wellness; còn điều kiện live để nghiệm thu**.

## 1. Mục tiêu và căn cứ

Triển khai phần người thứ 2 trong tài liệu `C:/Users/anhnk/Downloads/playwright_e2e_plan.md`: Người quen, Khu vực giám sát, Thành viên gia đình, Telegram, Kiểm tra an toàn và Cài đặt. Phân công này là **trách nhiệm viết kiểm thử**, không phải kết luận về người đã phát triển từng tính năng.

Đối chiếu source tại nhánh `fix/mobile-camera-ai-sensors`, commit `702a81a64c011a9c15878918d0fa12089a1610e2`. Ở thời điểm lập spec, checkout chưa có `apps/web/playwright.config.ts`, thư mục `apps/web/e2e/`, dependency `@playwright/test` và scripts `test:e2e`. Khi triển khai đã dùng commit PR0 977563f, phát lại thành feb1e3c trên nguồn ứng dụng 702a81a. Nhánh thực hiện là `test/e2e-faces-zones-household`. PR0 và nhánh ứng dụng vẫn cần được đồng bộ với main.

Kế hoạch thực hiện đi kèm: [2026-12-05-playwright-person-2.md](../plans/2026-12-05-playwright-person-2.md).

Các test Vitest hiện có chỉ là nguồn tham khảo về hành vi và dữ liệu. Chưa dùng chúng làm bằng chứng rằng Playwright đã phủ các ca bên dưới. Mã `E2E2-*` được dùng độc lập, chỉ liên kết mã PDA/workbook cũ khi cùng yêu cầu và có đối chiếu cụ thể.

## 2. Phạm vi và quyền sở hữu file

| Người thứ 2 tạo                                   | Trách nhiệm                                                      |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| `apps/web/e2e/fixtures/mocks/management.mocks.ts` | Dữ liệu và route handler của nhóm quản lý, state riêng từng test |
| `apps/web/e2e/pages/known-faces.page.ts`          | Danh sách, upload, chọn khuôn mặt, sửa và xóa người quen         |
| `apps/web/e2e/pages/zones.page.ts`                | Chọn camera, thao tác polygon, lưu/xóa và trạng thái đồng bộ     |
| `apps/web/e2e/pages/household.page.ts`            | Gia đình và các thao tác wellness trên giao diện thực tế         |
| `apps/web/e2e/pages/settings.page.ts`             | Hồ sơ, Telegram, AI, lưu trữ, email/điện thoại và escalation     |
| `apps/web/e2e/mocked/known-faces-zones.spec.ts`   | Nhóm NF và ZN                                                    |
| `apps/web/e2e/mocked/family-wellness.spec.ts`     | Nhóm HH và WL                                                    |
| `apps/web/e2e/mocked/settings-escalation.spec.ts` | Nhóm TG, ST và ES                                                |
| `apps/web/e2e/mocked/responsive-a11y.spec.ts`     | Nhóm QA                                                          |
| `apps/web/e2e/live/crud-lifecycle.spec.ts`        | Nhóm LV, dữ liệu thật và cleanup                                 |
| `apps/web/e2e/fixtures/assets/management/`        | Ảnh tổng hợp nhỏ cho mocked và ảnh live hợp lệ có quyền sử dụng  |

Các file bổ trợ asset thuộc riêng người thứ 2, không tạo barrel `index.ts`. Helper nhỏ chỉ dùng trong một spec đặt ngay trong spec. Không thêm framework mock hoặc lớp POM dùng chung khi chưa cần.

PR0 sở hữu `package.json`, `apps/web/package.json`, `pnpm-lock.yaml`, `.gitignore`, `apps/web/playwright.config.ts`, `auth.fixture.ts`, `api-mock.fixture.ts`, cấu hình CI và dữ liệu nền dùng chung nếu có. Người thứ 2 không sửa những file này trong nhánh song song. Thay đổi hợp đồng dùng chung đi qua PR0 trước.

Không sửa file người thứ 1 sở hữu. Trong `src/`, chỉ đề xuất thêm selector ở `known-faces/`, `zones/`, `wellness/`, `household/`, `settings/`, `users/` khi role/label không đủ. Nếu phát hiện lỗi chức năng, ghi issue kèm test tái hiện và xử lý phạm vi sửa riêng. Quyền sở hữu `users/` trong plan không tự tạo thêm phạm vi kiểm thử quản trị tài khoản.

## 3. Những điều chỉnh bắt buộc sau khi đọc code

| Chủ đề            | Hành vi hiện tại và quyết định viết test                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Điều hướng        | `DashboardView` dùng `activeNav` trong trang `/`. Không gọi `goto('/known-faces')`, `goto('/zones')`, `goto('/family')` hoặc `goto('/wellness')`. POM mở `/` rồi bấm menu tiếng Việt                           |
| Vai trò quản lý   | Dùng `CAREGIVER` cho luồng quản lý hộ. `ADMIN` đi vào nhánh giao diện quản trị riêng trong `DashboardView`, không mặc định thấy toàn bộ menu hộ như ví dụ RBAC trong plan gốc                                  |
| Menu              | `Người quen`, `Khu vực giám sát`, `Thành viên gia đình`, `Kiểm tra an toàn`, `Cài đặt`. Viewer có `Cài đặt cá nhân`                                                                                            |
| Sửa người quen    | Có `PATCH /known-faces/{id}` ngay trong `KnownFaceEditor`, dù client danh sách không export helper sửa                                                                                                         |
| Xóa người quen    | Backend trả `204` rỗng khi xóa hoàn tất hoặc `202` kèm `SYNC_PENDING` khi cần đồng bộ. Phân biệt UI tiếp nhận xóa, bản ghi đang chờ đồng bộ và hoàn tất xóa trên backend                                       |
| Ảnh người quen    | 1–5 ảnh. Chọn 6 ảnh qua UI đang giữ 5 ảnh đầu. Input accept JPEG/PNG/WebP không thay thế validation server                                                                                                     |
| Phiên             | Middleware cần cookie `camerai_session=active`. Access token dùng `sessionStorage['camerai_access_token']`. Chỉ lưu `storageState` chưa đủ để khôi phục giá trị sessionStorage trong context mới               |
| Wellness          | Danh sách người lấy từ người quen có `linkedUserId`, camera lấy các camera đang bật. Viewer hiện không có menu wellness. Không tự mở menu không tồn tại để test xác nhận wellness                              |
| Xác nhận wellness | `WellnessView` chỉ hiện nút khi `residentUserId === user.id`, `eventStatus === NOTIFIED` và có `requestSentAt`. Luồng xác nhận cảnh báo của Viewer trên dashboard thuộc người thứ 1, cần bàn giao ca giao nhau |
| Telegram          | QR cá nhân/nhóm nằm trong cài đặt chủ hộ, QR thành viên nằm ở gia đình. Đồng bộ trạng thái qua polling API, không qua việc điều khiển ứng dụng Telegram trong mocked                                           |
| Escalation của hộ | GET `/household/escalation-rules`, PUT `/household/escalation-rules/{eventType}` và `expectedVersion`. Không dùng PATCH global cho ca chủ hộ                                                                   |
| Điện thoại        | Kiểm tra lưu/chuẩn hóa/xóa và đồng bộ hồ sơ. Khi API báo SMS/cuộc gọi chưa khả dụng, kiểm tra trạng thái bị vô hiệu hóa. Không đặt điều kiện phải nhận OTP/cuộc gọi thật cho bản hiện tại                      |

Nguồn: `apps/web/src/components/dashboard/DashboardView.tsx`, `layout/Sidebar.tsx`, `known-faces/KnownFaceEditor.tsx`, `KnownFacesView.tsx`, `AddKnownFaceForm.tsx`, `wellness/WellnessView.tsx`, `household/CaregiverSettingsView.tsx`, `household/TelegramQrPanel.tsx`, `settings/AlertDeliverySettings.tsx`, `src/lib/auth-session.ts`, `src/lib/api-client.ts`, `src/lib/escalation-rules-client.ts` và `api/openapi.yaml`.

Playwright mô tả riêng cách tái sử dụng sessionStorage bằng init script trong [Authentication](https://playwright.dev/docs/auth#session-storage). PR0 cần xử lý điểm này trước khi hai người dùng lại phiên đăng nhập.

## 4. Hai tầng thực thi

### 4.1. `ui-mocked`

Chạy Chromium với Next.js, không cần Orchestrator, AWS, Telegram hoặc RTSP thật. Mỗi test dùng context và mock state mới. Tất cả API nghiệp vụ phải được xử lý bằng route có method/path rõ ràng. API ngoài danh sách mong đợi làm test thất bại và ghi method/path, không in token hoặc body nhạy cảm.

Mock GET sau mutation phải trả dữ liệu đã thay đổi. Mutation phải kiểm tra request body/multipart và số lần gọi, rồi kiểm tra kết quả qua UI. Không chỉ assert response 200 hoặc toast. Dữ liệu response lấy type từ `@cam/contracts`, đối chiếu runtime client khi contract lệch.

Bootstrap cho dashboard gồm auth, cameras, events/stats, SSE và các API thật sự phát sinh khi mount. Dùng phần nền PR0 cung cấp. Nếu chưa có bootstrap dùng chung, khai báo tối thiểu trong `management.mocks.ts`, không import `core.mocks.ts` của người thứ 1. SSE cần đáp ứng đúng hoặc đóng có chủ đích, không chờ `networkidle` trên trang có kết nối dài hạn.

Nếu web/API khác origin, PR0 phải xử lý preflight và CORS để trình duyệt thực sự đọc được response. Không cho request nghiệp vụ rơi qua backend thật. Ảnh preview cũng được trả fixture hợp lệ. Route browser không thể tạo cookie cho request middleware đã xảy ra, nên fixture phải chuẩn bị phiên trước `goto('/')`.

### 4.2. `e2e-live`

Chạy cùng UI với API/DB thật của môi trường test riêng, không cài API mocks. Auth fixture PR0 đăng nhập thật và bảo đảm `/auth/me` trả đúng CAREGIVER trước khi chạy mutation. `E2E_BASE_URL` là web origin, `E2E_API_BASE_URL` là API base kết thúc bằng `/api/v1`, không suy ra API từ web origin nếu chưa xác nhận.

Dùng tài khoản/hộ/camera test chuyên dụng và tiền tố `e2e2_<runId>_<worker>`. Tạo dữ liệu qua API cho tiền điều kiện, nhưng hành động được đo phải đi qua UI. Dùng API thật đọc lại trạng thái bền vững sau thao tác UI. Không dùng mock Rekognition rồi gọi đó là live nhận diện khuôn mặt.

LV-01 cần dịch vụ xử lý ảnh thật và ảnh có khuôn mặt được cho phép sử dụng. Khi thiếu điều kiện này ghi `BLOCKED_ENV`, không ghi PASS. Kiểm tra QR và email ở tầng mocked không chứng minh webhook Telegram hay gửi email AWS hoạt động. Những kiểm chứng bên thứ ba được ghi ở mục 9.

## 5. Hợp đồng fixture đã sử dụng

PR0 thực tế export `MockRouteHandler`, `MockRequestContext`, `fulfillJson`, `installApiMocks(page, handlers, options?)`, `MOCK_USERS` và `seedMockSession(page, baseURL, token?)`. Các handler nhận context và trả boolean để chốt hoặc chuyển tiếp request. Dùng thứ tự ưu tiên của mảng, giữ nguyên các file dùng chung.

Người thứ 2 export `createManagementMocks(scenario = 'ready')`, `test` và `expect` từ `management.mocks.ts`. Hai fixture là `management` và `setupManagement(scenario?, role?)`. State, request recorder, lỗi/timer có chủ đích và guard mạng được tạo mới cho từng test.

POM dùng helper `openManagement(page, menuName)` từ `known-faces.page.ts`. `ZonesPage.selectCamera(cameraName)` và `CameraGrantInput.cameraName` dùng nhãn hiển thị để tránh gắn ID giả vào POM. Các dữ liệu API còn lại dùng type của `@cam/contracts`.

Guard mocked chỉ cho API cùng origin tại `/api/v1/` đi qua router, cùng các tài nguyên Next/font/background đã định danh. Request ngoài danh sách bị chặn trước khi đến server. Service worker bị chặn trong fixture mocked. Có canary xác nhận target thử nghiệm nhận 0 request khi trình duyệt gọi đường dẫn khác phiên bản API.

Live nhận response từ backend thật. Guard tạm thời trong thao tác mutation chỉ chặn sai URL, sai method hoặc sai expectedVersion và cho request hợp lệ đi tiếp. Không tạo response giả. Kiểm tra `/auth/config` xác nhận browser API base trước khi điền credential, `/household.ownerId` xác nhận hộ thực tế trước mutation.

## 6. Dữ liệu và giá trị biên

| Dữ liệu        | Giá trị cần thiết                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Người dùng     | CAREGIVER hộ A, hai Viewer hộ A, dữ liệu hộ B chỉ để kiểm tra API/RBAC thật của người thứ 1                                        |
| Camera         | Hai camera hộ A có ID khác nhau, một bật và một trạng thái không sẵn sàng, preview 16:9 cố định                                    |
| Người quen     | Rỗng, một người, nhiều trang, liên kết/không liên kết Viewer, các trạng thái đồng bộ được contract hỗ trợ                          |
| Ảnh            | JPEG/PNG/WebP nhỏ, ảnh lỗi, ảnh không có khuôn mặt, ảnh có nhiều khuôn mặt. Mocked dùng ảnh tổng hợp, không cần dịch vụ AI         |
| Tên người quen | Rỗng, toàn khoảng trắng, tiếng Việt, ký tự giống HTML, độ dài 120. Quan hệ tối đa 60 theo UI                                       |
| Zone           | Tam giác, tứ giác, ít hơn 3 điểm, trùng điểm, thẳng hàng, tự cắt. Điểm chuẩn hóa trong `[0,1]`                                     |
| Zone fields    | Tên tối đa 60, slug `[a-z][a-z0-9_]{2,63}`, dwell `0..300`, ba loại `RESTRICTED`, `REST_AREA`, `NORMAL`                            |
| Gia đình       | Tạo Viewer JWT mật khẩu `10..128`, trường Cognito sub khi provider Cognito, tối đa 3 liên hệ khẩn cấp trên UI                      |
| Wellness       | Người đã liên kết, ngày `1..7`, lookback `1..24` giờ, grace `60..3600` giây, múi giờ `Asia/Ho_Chi_Minh`, qua ngày theo dữ liệu API |
| Escalation     | `0 <= tLow <= tHigh <= 1`, chờ nguyên `1..3600`, `0 <= highWaitSeconds < tWaitSeconds` khi rule có rút ngắn chờ                    |
| Lưu trữ        | Retention `1..90` ngày, quota UI `1..100000`. Giữ đúng tên field/đơn vị ở schema hiện tại khi tạo payload                          |
| Telegram/email | Thời gian hiện tại cố định, chưa liên kết/đã liên kết, QR có/không deepLink/hết hạn, email OFF/PENDING/VERIFIED                    |

Các boundary nhỏ hơn min, bằng min, bằng max, lớn hơn max và rỗng phải tách thành dữ liệu parameterized khi thích hợp. Input HTML cắt độ dài thì kiểm tra độ dài thực tế và không gửi payload vượt giới hạn, không yêu cầu API nhận giá trị mà UI không cho nhập.

## 7. Danh mục ca kiểm thử

Có **99 nhóm kịch bản được thiết kế**, gồm 94 nhóm `ui-mocked` và 5 nhóm `e2e-live`. Một nhóm có thể sinh nhiều test parameterized. Đây chưa phải số test đã code hoặc đã PASS. Danh mục dưới đây là yêu cầu thiết kế. Trạng thái thực thi theo từng ID và từng biến thể nằm trong [báo cáo kết quả](../../test/PLAYWRIGHT_PERSON_2_RESULTS.md).

P0 = chạy đầu tiên khi bắt đầu triển khai vì rủi ro cao trong phần người thứ 2. P1 = hoàn thành trước nghiệm thu phần người thứ 2. P2 = hoàn thiện chất lượng. Mức này bổ sung cho thứ tự chung của nhóm, không thay trách nhiệm auth/events P0 của người thứ 1.

### 7.1. Người quen — `known-faces-zones.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                          | Kết quả cần kiểm chứng                                                                                       |
| ---------- | --- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| E2E2-NF-01 | P1  | Mở Người quen với dữ liệu rỗng/có dữ liệu                      | Đúng empty state hoặc danh sách, không loading vô hạn                                                        |
| E2E2-NF-02 | P1  | GET chậm, lỗi server rồi bấm tải lại                           | Có loading/lỗi, phục hồi đúng danh sách                                                                      |
| E2E2-NF-03 | P0  | Mở form, thiếu tên, tên chỉ khoảng trắng hoặc thiếu ảnh        | Không gửi POST, nút lưu bị chặn theo UI                                                                      |
| E2E2-NF-04 | P0  | Thêm người có tên tiếng Việt và 1 ảnh, tùy chọn quan hệ/Viewer | Multipart đúng field `personName`, `images`, `faceSelections`, `linkedUserId`; hiện đúng bản ghi sau tải lại |
| E2E2-NF-05 | P1  | Thêm từng loại JPEG/PNG/WebP, đủ 5 ảnh rồi chọn quá giới hạn   | Preview đúng, chỉ giữ tối đa 5 ảnh, không gửi 6 file                                                         |
| E2E2-NF-06 | P1  | Gỡ ảnh giữa danh sách rồi thêm lại                             | Preview và chỉ số faceSelections vẫn khớp file                                                               |
| E2E2-NF-07 | P0  | API trả nhiều khuôn mặt, chọn một khuôn mặt rồi gửi lại        | Hiện vùng chọn đúng ảnh, POST lần hai có face index đã chọn, không mất các ảnh còn lại                       |
| E2E2-NF-08 | P1  | Ảnh không có mặt/ảnh hỏng hoặc server từ chối định dạng        | Hiện thông báo từ API, giữ dữ liệu để người dùng sửa, không tạo bản ghi giả                                  |
| E2E2-NF-09 | P1  | Sửa tên/quan hệ, liên kết, đổi liên kết và bỏ liên kết Viewer  | PATCH đúng ID, `linkedUserId: null` khi bỏ, danh sách cập nhật                                               |
| E2E2-NF-10 | P1  | Tên 120, quan hệ 60, chuỗi giống HTML                          | Giới hạn nhập đúng và hiển thị text, không thực thi HTML                                                     |
| E2E2-NF-11 | P0  | Hủy xóa, xác nhận xóa trả 202, tải lại sau hoàn tất            | Hủy không gửi DELETE, xác nhận một lần, phân biệt chờ đồng bộ và hoàn tất                                    |
| E2E2-NF-12 | P1  | Lỗi PATCH/DELETE hoặc bấm lưu hai lần khi request chưa xong    | Không báo thành công giả, không gửi trùng mutation                                                           |
| E2E2-NF-13 | P1  | Dữ liệu vượt một trang, chuyển trang và xóa dòng cuối trang    | Phân trang không lặp/mất bản ghi, không mắc kẹt ở trang rỗng sai                                             |
| E2E2-NF-14 | P1  | Đóng form hoặc đổi màn hình khi upload đang chờ                | Request được hủy/không cập nhật màn đã đóng, không pageerror                                                 |

### 7.2. Khu vực giám sát — `known-faces-zones.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                      | Kết quả cần kiểm chứng                                             |
| ---------- | --- | ---------------------------------------------------------- | ------------------------------------------------------------------ |
| E2E2-ZN-01 | P1  | Không có camera, camera không có zone, danh sách có zone   | Đúng trạng thái từng trường hợp, không dùng zone camera khác       |
| E2E2-ZN-02 | P1  | Chọn camera B rồi response camera A đến muộn               | UI giữ dữ liệu B, không hiển thị response cũ lên B                 |
| E2E2-ZN-03 | P1  | Preview chậm/lỗi và thử lại theo điều khiển UI hiện có     | Có trạng thái phù hợp, không gọi video/RTSP thật trong mocked      |
| E2E2-ZN-04 | P0  | Tạo zone bằng tam giác/tứ giác, lưu rồi mở lại             | POST đúng camera, tọa độ chuẩn hóa khớp vùng đã vẽ và dữ liệu GET  |
| E2E2-ZN-05 | P0  | Polygon 0/1/2 đỉnh, trùng đỉnh, thẳng hàng, tự cắt         | Hiện lỗi, không gửi POST/PATCH                                     |
| E2E2-ZN-06 | P1  | Hoàn tác điểm, hủy vẽ và kéo đỉnh                          | Số điểm/polygon cập nhật đúng, hủy không ghi dữ liệu               |
| E2E2-ZN-07 | P1  | Tên rỗng/khoảng trắng/60 ký tự, slug hợp lệ và sai pattern | Chặn dữ liệu lỗi, tự gợi ý slug tiếng Việt đúng hành vi source     |
| E2E2-ZN-08 | P1  | Dwell -1/0/300/301 và rỗng                                 | Chỉ gửi giá trị hợp lệ, payload giữ đúng số                        |
| E2E2-ZN-09 | P1  | Chọn ba loại vùng, cả ngày và khoảng giờ                   | Payload đúng loại, cặp `activeFrom/activeTo` đúng, cả ngày là null |
| E2E2-ZN-10 | P0  | Sửa tên/lịch/bật tắt của zone đã có                        | PATCH đúng ID, slug chỉ đọc, polygon được giữ khi không sửa hình   |
| E2E2-ZN-11 | P1  | Đổi camera khi có draft, lần lượt từ chối/đồng ý dialog    | Từ chối giữ draft/camera, đồng ý bỏ draft và tải camera mới        |
| E2E2-ZN-12 | P0  | Hủy xóa rồi xác nhận xóa zone                              | Hủy không gửi DELETE, xóa thành công mất zone ở list và preview    |
| E2E2-ZN-13 | P1  | API báo trùng slug, lỗi lưu hoặc lỗi xóa                   | Hiện lỗi đúng và vẫn sửa/thử lại được, không báo đã lưu            |
| E2E2-ZN-14 | P1  | Camera sync PENDING/SYNCED/FAILED, bấm retry khi lỗi       | Nhãn đúng state, POST retry đúng camera, UI phản ánh kết quả mới   |
| E2E2-ZN-15 | P1  | Lưu chậm và bấm lưu nhiều lần                              | Một mutation, nút bận, response đến không tạo thêm zone            |
| E2E2-ZN-16 | P2  | Vẽ cùng tọa độ tương đối ở desktop/mobile                  | Tọa độ gửi không phụ thuộc kích thước pixel, sai số tối đa `0.01`  |

### 7.3. Gia đình — `family-wellness.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                         | Kết quả cần kiểm chứng                                                           |
| ---------- | --- | ------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| E2E2-HH-01 | P1  | Tải danh sách thành viên/liên hệ, rỗng và lỗi GET             | Dữ liệu/empty/error đúng, retry nếu UI có hỗ trợ                                 |
| E2E2-HH-02 | P0  | Tạo Viewer JWT hợp lệ, thiếu trường và mật khẩu biên 9/10/128 | Form chặn sai, POST hợp lệ tạo một thành viên và chưa tự cấp camera              |
| E2E2-HH-03 | P1  | Provider Cognito, thêm Viewer bằng Cognito sub                | Có trường sub, không yêu cầu/gửi mật khẩu JWT, hiện lỗi liên kết khi API từ chối |
| E2E2-HH-04 | P0  | Cấp/xóa quyền live và playback cho từng camera rồi mở lại     | PUT đúng member và grants, các checkbox phản ánh quyền đã lưu                    |
| E2E2-HH-05 | P1  | Tạo trùng email hoặc lưu quyền lỗi/403                        | Báo lỗi, không thêm bản ghi hoặc hiển thị quyền chưa được lưu                    |
| E2E2-HH-06 | P0  | Hủy và xác nhận xóa thành viên khác                           | Chỉ xóa đúng ID sau xác nhận, không gửi yêu cầu khi hủy                          |
| E2E2-HH-07 | P1  | Kiểm tra tài khoản chủ hộ trong danh sách                     | Không cho xóa hoặc đổi quyền chủ hộ qua các nút dành cho Viewer                  |
| E2E2-HH-08 | P1  | Thêm/sửa/bật tắt liên hệ khẩn cấp, số Việt Nam hợp lệ/sai     | Request đúng ID, số chuẩn hóa theo response, lỗi không làm mất form              |
| E2E2-HH-09 | P1  | Đủ 3 liên hệ, xóa một liên hệ rồi thêm lại                    | Chặn thêm khi đủ, mở lại thao tác sau xóa, không vượt giới hạn                   |
| E2E2-HH-10 | P1  | Mutation chậm và hủy form/thử bấm hai lần                     | Không gửi trùng và không ghi nhầm thành viên/liên hệ đang chọn                   |

### 7.4. Telegram — `settings-escalation.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                           | Kết quả cần kiểm chứng                                                      |
| ---------- | --- | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| E2E2-TG-01 | P0  | Chủ hộ tạo QR Telegram cá nhân/nhóm                             | POST đúng endpoint, panel đúng tên, link có target/rel phù hợp, QR hiển thị |
| E2E2-TG-02 | P1  | Payload không có deepLink                                       | Không có nút mở/QR trống, có lệnh thủ công `join_` hoặc `grp_` đúng loại    |
| E2E2-TG-03 | P0  | Mã hết hạn theo đồng hồ trình duyệt                             | Hiện Đã hết hạn, ẩn QR/link/lệnh còn hiệu lực, không đợi thời gian thực     |
| E2E2-TG-04 | P1  | Tạo mã mới sau hết hạn                                          | Một POST mới, payload/deadline mới thay mã cũ                               |
| E2E2-TG-05 | P0  | Polling tài khoản/nhóm chuyển từ chưa liên kết sang đã liên kết | Panel đóng, thông báo và trạng thái liên kết cập nhật đúng                  |
| E2E2-TG-06 | P1  | Đóng panel, đổi màn hình khi còn timer/polling                  | Panel mất, không ghi state lên màn khác hoặc phát pageerror                 |
| E2E2-TG-07 | P1  | API tạo mã/lấy trạng thái lỗi hoặc trả 403                      | Hiện lỗi, không hiển thị QR thành công giả                                  |
| E2E2-TG-08 | P1  | Hủy liên kết nhóm theo điều khiển UI                            | DELETE đúng endpoint, dữ liệu nhóm trở về chưa liên kết                     |
| E2E2-TG-09 | P1  | Tạo QR cho từng Viewer trong gia đình                           | POST chứa đúng memberId, không lấy nhầm mã của người khác                   |
| E2E2-TG-10 | P1  | Bấm tạo QR hai lần khi request chưa xong                        | Một request đang xử lý, không trộn hai mã                                   |

### 7.5. Kiểm tra an toàn — `family-wellness.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                       | Kết quả cần kiểm chứng                                                                                 |
| ---------- | --- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| E2E2-WL-01 | P1  | Tải lịch và lượt kiểm tra, rỗng/có dữ liệu/lỗi rồi thử lại  | Trạng thái và dữ liệu đúng, không treo toàn trang                                                      |
| E2E2-WL-02 | P0  | Chưa có người quen liên kết tài khoản                       | Hiện hướng dẫn, không tạo lịch thiếu resident                                                          |
| E2E2-WL-03 | P0  | Tạo lịch hợp lệ theo múi giờ Việt Nam                       | POST có đúng residentUserId, checkAt, timezone, daysOfWeek và số giây, GET lại thấy lịch               |
| E2E2-WL-04 | P1  | Thiếu tên/giờ/người, bỏ hết ngày                            | Form chặn, không POST, tên tối đa 100                                                                  |
| E2E2-WL-05 | P1  | Lookback 0/1/24/25 và grace 59/60/3600/3601                 | Chỉ giá trị hợp lệ được gửi, lỗi không mất dữ liệu                                                     |
| E2E2-WL-06 | P1  | Không chọn camera và chọn camera cụ thể                     | Mảng rỗng dùng nghĩa tất cả camera đang bật, lựa chọn cụ thể chỉ gửi ID được chọn                      |
| E2E2-WL-07 | P0  | Sửa lịch rồi hủy sửa/lưu                                    | Hủy không PATCH, lưu đúng ID và không tạo lịch mới                                                     |
| E2E2-WL-08 | P0  | Bật/tắt lịch, backend từ chối bật khi chưa có Telegram      | Trạng thái chỉ đổi theo response, hiển thị lỗi điều kiện liên kết                                      |
| E2E2-WL-09 | P1  | Xóa lịch và lỗi DELETE                                      | Thành công mất lịch, thất bại giữ lịch cùng thông báo                                                  |
| E2E2-WL-10 | P1  | Check có HOME/AWAY/UNKNOWN và các status contract hỗ trợ    | Nhãn, mốc thời gian, decisionReason và deadline đúng dữ liệu API                                       |
| E2E2-WL-11 | P1  | Check không thuộc người đang xem, chưa gửi hoặc đã kết thúc | Không hiện nút xác nhận sai điều kiện. Ca Viewer trả lời trên dashboard được liên kết test người thứ 1 |
| E2E2-WL-12 | P1  | Trên 20 lượt kiểm tra, chuyển trang và request chậm         | Đúng page/pageSize, nút đầu/cuối đúng, không lẫn response trang cũ                                     |

### 7.6. Cài đặt — `settings-escalation.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                           | Kết quả cần kiểm chứng                                                                                                             |
| ---------- | --- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| E2E2-ST-01 | P1  | Chủ hộ sửa tên và số liên hệ hợp lệ/sai                         | PATCH profile đúng, phản ánh response, thông báo lỗi khi cần                                                                       |
| E2E2-ST-02 | P1  | Đổi mật khẩu JWT, thiếu/sai mật khẩu cũ, provider Cognito       | JWT gửi đúng endpoint và lỗi được hiện, Cognito không đưa form đổi mật khẩu JWT                                                    |
| E2E2-ST-03 | P1  | Bật/tắt tùy chọn ứng dụng/âm báo/Telegram của chủ hộ            | PUT preferences đúng, reload giữ trạng thái backend                                                                                |
| E2E2-ST-04 | P1  | Viewer đổi ba tùy chọn cá nhân rồi reload                       | Đọc/ghi đúng localStorage theo user.id, không gọi API cấu hình hộ                                                                  |
| E2E2-ST-05 | P1  | localStorage lỗi hoặc chứa JSON hỏng                            | UI dùng mặc định/báo không lưu được, không pageerror và không lộ tùy chọn người khác                                               |
| E2E2-ST-06 | P0  | Lưu, chuẩn hóa `0901234567` và xóa số trong kênh cá nhân        | Hiện `+84901234567` theo response, xóa bằng null, hồ sơ và kênh cá nhân đồng bộ                                                    |
| E2E2-ST-07 | P1  | API báo SMS/call chưa khả dụng                                  | Toggle bị chặn theo capability, vẫn lưu được số liên hệ, không đòi OTP thật                                                        |
| E2E2-ST-08 | P0  | Email OFF → PENDING → VERIFIED, bật/tắt nhận email              | PUT đúng payload, polling đổi trạng thái, không báo xác minh trước response                                                        |
| E2E2-ST-09 | P0  | Đang dùng email A đã xác minh, đăng ký thay bằng B còn pending  | Hiện rõ trạng thái đổi email, không báo B đã nhận cảnh báo khi chưa xác minh                                                       |
| E2E2-ST-10 | P1  | Email sai, API lỗi hoặc capability email tắt                    | Form/response báo lỗi đúng, không lưu thành công giả                                                                               |
| E2E2-ST-11 | P0  | Bật/tắt riêng M1/M2a/M3/M4/M5, lưu chậm/lỗi, reload             | PUT đủ cờ đúng tên schema, không mất cờ khác, lưu thất bại không báo thành công, quản lý cấu hình vẫn truy cập được khi module tắt |
| E2E2-ST-12 | P1  | Viewer mở Cài đặt cá nhân                                       | Có cài đặt của mình, không có module AI, lưu trữ và rule của hộ                                                                    |
| E2E2-ST-13 | P1  | Lưu retention 0/1/90/91 và quota 0/1/100000/100001              | Form chặn biên sai, request đúng đơn vị/schema, dữ liệu GET mới được hiển thị                                                      |
| E2E2-ST-14 | P1  | `/account` hoặc một phần cài đặt lỗi, thao tác lại sau phục hồi | Có lỗi rõ ràng, không render trạng thái lưu thành công từ dữ liệu cũ                                                               |

### 7.7. Quy tắc cảnh báo — `settings-escalation.spec.ts`

| ID         | Mức | Điều kiện và thao tác                            | Kết quả cần kiểm chứng                                                     |
| ---------- | --- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| E2E2-ES-01 | P1  | GET quy tắc của hộ, có PERSON_DETECTED           | Hiện các rule nghiệp vụ, ẩn rule nội bộ, không gọi endpoint global         |
| E2E2-ES-02 | P0  | Sửa và lưu ngưỡng/thời gian chờ hợp lệ           | PUT đúng eventType và expectedVersion, UI dùng version mới từ response     |
| E2E2-ES-03 | P1  | Ngưỡng rỗng, ngoài [0,1], low > high, low = high | Chặn invalid, cho trường hợp bằng nhau theo validation hiện tại            |
| E2E2-ES-04 | P1  | Chờ 0/1/3600/3601, số thập phân và rỗng          | Chỉ số nguyên hợp lệ được lưu, preset cập nhật đúng giá trị                |
| E2E2-ES-05 | P1  | highWait -1/0/wait-1/wait khi rule có rút ngắn   | Chỉ cho `0 <= highWait < wait`, bản xem trước khớp                         |
| E2E2-ES-06 | P1  | Rule FIRE skipLoggedOnly và WELLNESS_TIMEOUT     | Điều khiển/ngưỡng/chờ phù hợp loại rule, không áp logic rút ngắn sai       |
| E2E2-ES-07 | P1  | Sửa rồi hủy, chưa sửa và đang lưu                | Hủy trả về canonical, nút lưu chỉ bật khi dirty/hợp lệ và không busy       |
| E2E2-ES-08 | P0  | PUT trả 409, tải lại rồi lưu phiên bản mới       | Hiện thông báo xung đột, không ghi đè âm thầm, gửi version mới sau reload  |
| E2E2-ES-09 | P1  | Lỗi GET/PUT, network error hoặc 403              | Lỗi đúng vị trí rule/trang, không làm mất rule khác và cho thử lại theo UI |
| E2E2-ES-10 | P1  | Hai rule, chỉ sửa một rule, bấm lưu hai lần      | Một mutation đúng eventType, rule khác và version khác không đổi           |

### 7.8. Responsive và khả năng thao tác — `responsive-a11y.spec.ts`

| ID         | Mức | Điều kiện và thao tác                                      | Kết quả cần kiểm chứng                                                                                       |
| ---------- | --- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| E2E2-QA-01 | P1  | Các màn người thứ 2 ở 1440×900 và 390×844                  | `document.documentElement.scrollWidth <= clientWidth`, nội dung và nút chính thấy/thao tác được              |
| E2E2-QA-02 | P1  | Mở menu mobile rồi chuyển từng màn quản lý                 | Drawer chuyển đúng màn, nội dung không bị che sau điều hướng                                                 |
| E2E2-QA-03 | P2  | Tên dài, danh sách dài, form và dialog đang mở trên mobile | Không tràn ngang, nút lưu/hủy tiếp cận được qua cuộn                                                         |
| E2E2-QA-04 | P1  | Tab/Shift+Tab/Enter/Space trên form, nút và dialog         | Có label/focus thấy được, thứ tự hợp lý, không mắc kẹt focus. Ghi defect nếu component hiện tại chưa đáp ứng |
| E2E2-QA-05 | P1  | Gắn listener trước goto, mở và thao tác các màn            | Không có pageerror/console error bất ngờ. Lỗi HTTP chủ đích chỉ được miễn theo ca và endpoint cụ thể         |
| E2E2-QA-06 | P2  | reducedMotion và dữ liệu tải chậm                          | Test chờ trạng thái quan sát được, không phụ thuộc animation/wait cứng                                       |
| E2E2-QA-07 | P1  | CAREGIVER/VIEWER trên màn trong phạm vi                    | Viewer không có thao tác quản lý hộ, không dùng ẩn nút làm bằng chứng API đã bảo vệ quyền                    |
| E2E2-QA-08 | P2  | Lỗi console/pageerror trong trang hoặc bootstrap mock      | Fixture phải làm test đỏ và chỉ ra nguồn lỗi. Kiểm tra cơ chế bằng lỗi cố ý tạm thời rồi gỡ trước commit     |

Tên `responsive-a11y` chỉ bao gồm các kiểm tra được liệt kê. Chưa chứng nhận đầy đủ WCAG, chưa có axe dependency. Chromium viewport mobile không thay cho nghiệm thu Safari/iPhone thật.

### 7.9. Vòng đời dữ liệu thật — `crud-lifecycle.spec.ts`

| ID         | Mức | Tiền điều kiện và thao tác UI                                                           | Bằng chứng và cleanup                                                                                                       |
| ---------- | --- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| E2E2-LV-01 | P1  | Hộ test có dịch vụ xử lý khuôn mặt thật và ảnh hợp lệ. Tạo người quen → đọc → sửa → xóa | API thật xác nhận từng trạng thái, chờ xóa bất đồng bộ bằng polling có hạn. Dọn đúng face ID, kể cả khi assert thất bại     |
| E2E2-LV-02 | P0  | Camera test có preview thật. Tạo zone → đọc → sửa → xóa                                 | Đọc lại đúng camera, polygon và dữ liệu sửa, xác nhận zone biến mất. Frigate sync ghi kết quả riêng                         |
| E2E2-LV-03 | P0  | Hộ test chuyên dụng. Đọc rule gốc → sửa bằng UI → reload                                | API thật xác nhận giá trị/version. `finally` khôi phục giá trị gốc với expectedVersion mới nhất, không khôi phục version cũ |
| E2E2-LV-04 | P1  | Camera, Viewer và face liên kết sẵn. Tạo lịch disabled → đọc → sửa → xóa                | GET thật kiểm tra lịch và trạng thái, cleanup schedule ID. Không bật cảnh báo gửi tới người thật                            |
| E2E2-LV-05 | P1  | Tạo liên hệ khẩn cấp riêng có prefix → sửa → xóa                                        | GET hộ xác nhận từng bước và không còn contact sau cleanup. Không sửa/xóa contact có sẵn                                    |

LV-02 có thể hoàn thành kiểm chứng CRUD khi sync chưa thành công, nhưng không được kết luận đồng bộ Frigate đã PASS. Ghi hai kết quả riêng. LV-03 chạy một worker trên một hộ để không đua phiên bản với test khác.

## 8. Quy tắc viết test và tiêu chí nghiệm thu

1. Tên test chứa ID và mô tả tiếng Việt. Case parameterized chứa giá trị phân biệt. Không dùng thứ tự chạy hoặc state từ test trước làm tiền điều kiện.
2. Selector ưu tiên `getByRole`, `getByLabel`, text. Scope locator trong form/region/dialog để tránh nút Lưu/Hủy trùng tên. SVG polygon có thể dùng aria-label hiện có, chỉ thêm testid khi thật sự cần.
3. Không dùng `waitForTimeout`, `force: true`, retry mù hoặc `networkidle` để che lỗi. Đăng ký `waitForResponse` trước hành động, kiểm tra method/path/body. Dùng web-first assertions và polling có deadline cho trạng thái bất đồng bộ.
4. Kiểm tra timer QR/email bằng [Playwright Clock](https://playwright.dev/docs/clock), cài trước khi mở trang. Tua thời gian rồi chờ response/UI tương ứng. Phiên bản Playwright ở PR0 phải hỗ trợ API này.
5. Mục tiêu thời gian theo plan nhóm: `ui-mocked` dưới 2 phút và `e2e-live` 3–5 phút trên runner đã thống nhất. Đo sau khi triển khai, không coi đây là kết quả đã đạt và không tăng workers live tùy tiện để đạt số đẹp.
6. Mỗi nhóm mocked ổn định qua 3 lần chạy không retry. Không có ca required bị skip/fixme, lỗi app chưa sửa phải có ID issue và trạng thái FAIL hoặc BLOCKED, không đổi assertion để làm xanh.
7. Live bắt buộc trên môi trường test riêng trước nghiệm thu. Thiếu secret/dịch vụ/dữ liệu ghi BLOCKED_ENV có lý do và ca bị ảnh hưởng. Không đổi test live sang mock. Staging chỉ đạt khi có lần chạy trên staging tương ứng.
8. Lint phải bao gồm E2E. Script lint web hiện tại chỉ quét `src/**/*`, nên PR0 bổ sung hoặc dùng lệnh ESLint E2E riêng. Typecheck, component tests liên quan, build và các gate repo/CI bắt buộc vẫn phải đạt.
9. Độ phủ Playwright đo bằng ma trận case và bằng chứng chạy, không đổi thành phần trăm UT coverage. Nếu sửa `src/`, chạy gate diff coverage hiện có với yêu cầu `> 90%` theo plan nhóm.
10. HTML report, trace/screenshot khi lỗi và video demo do cấu hình PR0 cung cấp. Không commit `.auth`, token, credential, report có dữ liệu nhạy cảm hoặc ảnh người thật chưa được phép. Không in token Telegram trong báo cáo công khai.

## 9. Điều kiện để bắt đầu và ranh giới nghiệm thu

### PR0 cần bàn giao

- Hai project `ui-mocked`/`e2e-live` và testMatch tách `mocked/` khỏi `live/`, Chromium, scripts chuẩn theo plan nhóm.
- Base URL, chế độ auth JWT/Cognito, cookie + sessionStorage, bootstrap API/SSE và thứ tự override handler được chứng minh bằng một smoke test.
- Guard console/pageerror dùng được với case lỗi API cố ý, hỗ trợ Clock, reporter/trace/video, artifacts và ignore auth state.
- Quy ước lint E2E và env cho CAREGIVER, vì danh sách env ADMIN/VIEWER trong plan gốc chưa đủ cho phần người thứ 2.
- Người thứ 1 nhận giao điểm Viewer trả lời wellness trên dashboard và kiểm tra API từ chối quyền/chéo hộ. Phần người thứ 2 kiểm tra menu/nút trong phạm vi của mình.

### Live cần chuẩn bị

`E2E_BASE_URL`, `E2E_API_BASE_URL`, `E2E_CAREGIVER_EMAIL`, `E2E_CAREGIVER_PASSWORD`, `E2E_VIEWER_EMAIL`, `E2E_VIEWER_PASSWORD`, `E2E_TEST_OWNER_ID`, `E2E_TEST_CAMERA_ID`, `E2E_RESIDENT_USER_ID` và `E2E_KNOWN_FACE_IMAGE_PATH` theo fixture, chỉ lưu ngoài Git. LV-03 còn yêu cầu `E2E_HOUSEHOLD_RULE_OVERRIDE_READY=1` sau khi người chuẩn bị môi trường đã xác nhận có override riêng của hộ, để việc khôi phục không thay đổi cơ chế kế thừa rule global. Với Cognito, dùng tài khoản đã cấp sẵn. Không tạo user Cognito production từ bộ test này.

Email xác nhận SNS thật, Telegram bot/group/webhook thật, nhận cảnh báo thật, AI inference và đồng bộ Frigate hoàn chỉnh cần một lần nghiệm thu tích hợp có môi trường tương ứng. Bộ 99 nhóm này ghi rõ giới hạn bằng chứng, không tự gắn PASS cho các đầu nối ngoài trình duyệt. Người thứ 2 chưa được coi đã hoàn tất toàn bộ nhiệm vụ nếu 5 nhóm live bắt buộc còn BLOCKED_ENV.

### Theo dõi kết quả khi triển khai

Tạo `docs/test/PLAYWRIGHT_PERSON_2_RESULTS.md` khi có test code. Mỗi ID có `File:test title`, môi trường, thời điểm, commit, trạng thái thiết kế/đã code và kết quả chạy `NOT_RUN/PASS/FAIL/BLOCKED_ENV`, evidence path và issue nếu có. Các giá trị parameterized phải được liệt kê để không gộp một ca pass thành tất cả boundary pass.

Tiến độ hiện tại: **99 nhóm có test code**. Có 195 ca UI parameterized và 5 ca live. Bộ UI đã phát hiện và có kiểm chứng sửa lỗi E2E2-DEFECT-001; live còn thiếu môi trường chuyên dụng. Xem [báo cáo kết quả](../../test/PLAYWRIGHT_PERSON_2_RESULTS.md) để biết lần chạy, trạng thái và giới hạn bằng chứng.
