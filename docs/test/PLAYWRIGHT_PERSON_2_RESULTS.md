# Báo cáo triển khai và thực thi E2E — người thứ 2

**Trạng thái: đã có code cho đủ 99 nhóm yêu cầu và sửa lỗi Wellness tìm được qua E2E. Phần live còn chờ môi trường chuyên dụng để nghiệm thu.**

## 1. Nhánh và phạm vi

- Nhánh local: `test/e2e-faces-zones-household`.
- Worktree: `C:/Users/anhnk/.codex/worktrees/e2e-person-2/aws-camera-ai`.
- Nguồn ứng dụng: `702a81a`. PR0 gốc `977563f` được phát lại thành `feb1e3c`. Khi kiểm tra remote trước commit, main vẫn ở `a80570c`, nhánh camera ở `702a81a` và nhánh người thứ 1 ở `f26d8b9`.
- Giữ nguyên checkout camera ban đầu. Báo cáo, spec và kế hoạch được lưu cùng bộ kiểm thử trong nhánh mới theo yêu cầu commit/push của người dùng.
- Có 195 ca UI được Playwright tạo từ 94 nhóm, 5 ca live từ 5 nhóm. Tên ca luôn chứa ID thiết kế; bảng dưới ghi cả biến thể thực chạy.
- Bốn Page Object, một mock factory, bốn file UI spec và một file live spec theo phân công. Thêm hai unit regression trong `WellnessView.spec.tsx` và sửa giới hạn logic `refresh` trong `WellnessView.tsx` sau khi người dùng yêu cầu tiếp tục phương án đã đề nghị.

[Spec](../superpowers/specs/2026-12-05-playwright-person-2-design.md) · [Kế hoạch](../superpowers/plans/2026-12-05-playwright-person-2.md)

## 2. Kết quả kiểm chứng

| Kiểm tra                                   | Kết quả và giới hạn                                                                                                                                                                                                                                                      |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| UI mocked đầy đủ                           | 195/195 PASS, 0 FAIL, 0 skip, 0 flaky. Bắt đầu 05/12/2026 16:08:40 +07; thời gian 93.53 giây, Chromium, 2 workers, retry 0                                                                                                                                               |
| Lặp lại ổn định                            | Toàn bộ 195 ca UI PASS thêm 2 lượt (390/390, không retry, không loại ca race). Cộng với lượt đầy đủ: mỗi ca PASS 3 lượt, tổng 585 lượt PASS.                                                                                                                             |
| Web unit, lần chạy cuối                    | 498/498 PASS, 94 file; gồm cả hai ca hồi quy Wellness mới. Chạy toàn bộ web unit với coverage cho WellnessView                                                                                                                                                           |
| Diff coverage phần source thay đổi         | 15/15 dòng được chạy, 100%, vượt gate >90%. Dùng bộ phân tích diff/LCOV hiện có trên diff working tree so với HEAD; chưa phải kết quả CI của commit/PR                                                                                                                   |
| Backend Jest trong check:all               | 973/973 PASS trên mã nền hiện tại; đây không phải bằng chứng 5 vòng đời live đã chạy                                                                                                                                                                                     |
| Công cụ repo                               | 129 PASS, 1 SKIP; ca bash/jq/curl dành cho POSIX CI không chạy trên Windows                                                                                                                                                                                              |
| Build web                                  | Đã build với `NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:3100/api/v1`. Xem log final-build.log                                                                                                                                                                            |
| Typecheck và ESLint E2E                    | Typecheck đạt; ESLint không có error. Có 4 warning về chiều dài/độ phức tạp fixture và 2 warning chiều dài component/spec Wellness                                                                                                                                       |
| Secret scan, định dạng, lint Node, OpenAPI | Các bước này đã đạt; Node/OpenAPI vẫn có warning của mã nền                                                                                                                                                                                                              |
| Guard tự kiểm tra                          | Unknown API, console.error, pageerror và egress đều làm run trả exit 1 đúng chủ đích. Target egress nhận 0 request                                                                                                                                                       |
| Live                                       | 5 BLOCKED_ENV. Playwright trả exit 1 cho 5 ca, không skip và không báo PASS. Chưa có mutation trên môi trường thật                                                                                                                                                       |
| check:all / AI                             | Toàn lệnh chưa đạt. Ban đầu thiếu venv trong worktree. Dùng lại venv qua CAMERAI_VENV và đặt PYTHONPATH đúng worktree: Ruff có 10 lỗi trong file nền, format có 31 file nền cần định dạng, pytest dừng với 14 lỗi collection do thiếu onnxruntime. Không sửa file Python |

Mốc 411/411 web unit ở PR0 chỉ là baseline ban đầu. Bảng trên dùng lần chạy mới trên nguồn 702a81a cộng bản sửa Wellness; cả hai ca regression mới đều đạt.

## 3. E2E2-DEFECT-001 — đã sửa dữ liệu Wellness của trang cũ ghi đè trang hiện tại

- Nguồn: `apps/web/src/components/wellness/WellnessView.tsx`, hàm `refresh` và effect phân trang.
- Tái hiện: mở trang 1 có 21 lượt kiểm tra → chuyển trang 2 và giữ response → quay về trang 1, trả dữ liệu trang 1 → trả response trang 2 cũ.
- Trước sửa: thanh phân trang ở trang 1 nhưng danh sách hiển thị lượt của trang 2. Hàm refresh chưa kiểm tra request còn là request mới nhất trước khi cập nhật state.
- Mong đợi: response trang cũ không thay dữ liệu trang mới. Khi component đóng cũng không dùng response cũ để cập nhật.
- E2E: `E2E2-WL-12 response trang 2 đến muộn không ghi đè trang 1`.
- Unit: `keeps page one when an older page two request finishes after navigating back` trong `WellnessView.spec.tsx`.
- Hai ca đã tái hiện lỗi trước sửa; sau sửa E2E và unit đều PASS. Snapshot E2E lấy sau khi response đã hoàn tất và qua bước render, trước lần tự refresh 5 giây tiếp theo để tránh che lỗi.
- Sửa bằng request ID: chỉ response mới nhất cập nhật danh sách/tổng số, chỉ lỗi của request mới nhất được báo, cleanup vô hiệu hóa request đang chờ. Bổ sung unit `ignores an older background refresh failure after a newer refresh succeeds`, đã quan sát RED rồi GREEN.

## 4. Chạy lại

Chạy các lệnh tại worktree mới. Cấu hình cùng origin ở thời điểm build là điều kiện của bộ mocked. Hoàn tất build trước khi khởi chạy Next/Playwright.

```powershell
pnpm install --frozen-lockfile
pnpm --filter @cam/web exec playwright install chromium
$env:NEXT_PUBLIC_API_BASE_URL='http://127.0.0.1:3100/api/v1'
pnpm --filter @cam/contracts build
pnpm --filter @cam/web build
pnpm --filter @cam/web test:e2e --workers=2 --retries=0
pnpm --filter @cam/web test:e2e:report
```

Tái hiện riêng lỗi:

```powershell
pnpm --filter @cam/web test:e2e family-wellness --grep 'response trang 2' --workers=1 --retries=0
pnpm --filter @cam/web test src/components/wellness/WellnessView.spec.tsx
```

Tự kiểm tra guard: đặt `E2E_GUARD_PROBE` bằng `unknown-api`, `console`, `pageerror` hoặc `egress`, chạy riêng `responsive-a11y --grep E2E2-QA-08`. Các lệnh này **phải thất bại** tại guard. Xóa biến khỏi phiên shell trước khi chạy bộ thông thường.

## 5. Điều kiện live và dọn dữ liệu

Cần cấu hình ngoài Git: `E2E_BASE_URL`, `E2E_API_BASE_URL` kết thúc bằng `/api/v1`, `E2E_CAREGIVER_EMAIL`, `E2E_CAREGIVER_PASSWORD`, `E2E_TEST_OWNER_ID`, `E2E_TEST_CAMERA_ID`, `E2E_RESIDENT_USER_ID`, `E2E_KNOWN_FACE_IMAGE_PATH`. Tài khoản phải là chủ hộ test chuyên dụng. Docker hiện chưa chạy; chưa có các giá trị E2E trong phiên thực thi.

LV-03 yêu cầu một override FALL_DETECTED của hộ đã được chuẩn bị trước và `E2E_HOUSEHOLD_RULE_OVERRIDE_READY=1` sau khi người chuẩn bị đã xác nhận điều kiện đó. Nếu chỉ đang kế thừa rule global, không bật cờ rồi chạy vì thao tác PUT sẽ tạo override mới. Test khôi phục giá trị với version mới, không khôi phục số version cũ.

Trước ghi dữ liệu, kiểm tra API base của browser và ownerId thực tế của hộ. Mutation UI chỉ được tiếp tục đến đúng URL/method và expectedVersion được phép. Dữ liệu mới có tên UUID riêng cho run; cleanup tìm theo ID hoặc tên chính xác khi response tạo bị mất, không dọn bằng prefix rộng. Contact dùng vị trí priority còn trống. Rule chụp snapshot từ GET chính UI dùng, khôi phục chỉ khi version và giá trị còn khớp mutation của run.

Code cleanup và guard đã được rà soát và typecheck, nhưng chưa có bằng chứng runtime cleanup trên backend thật. Xóa người quen khỏi API list và response 202 không chứng minh Rekognition đã xóa xong ở phía provider. Frigate sync được ghi riêng với CRUD. Email SNS, Telegram/webhook, AI inference và Safari/iPhone thật cần nghiệm thu tương ứng.

```powershell
pnpm --filter @cam/web test:e2e:live crud-lifecycle --workers=1 --retries=0
```

## 6. Quyết định thực thi và phần còn mở

| Quyết định                                                      | Tác động / giới hạn                                                                                                                    |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Dùng PR0 có sẵn và source 702a81a                               | Chạy đúng ứng dụng đã lập spec; nhánh phụ thuộc PR0 và PR63, cần đồng bộ khi merge main                                                |
| Dùng giao diện fixture thực tế, bổ sung guard riêng người thứ 2 | Giữ file chung và file người thứ 1 nguyên vẹn; CORS khác origin chưa được chứng minh vì mocked chạy cùng origin                        |
| Một lượt review độc lập toàn thay đổi                           | Các điểm sai về upload, delete, QR, hủy request, phân trang và live cleanup đã được sửa trong code test; phần live chưa được chạy thật |
| Sửa lỗi Wellness sau yêu cầu tiếp tục                           | Giới hạn thay đổi production trong hàm refresh/effect cleanup, có hai ca hồi quy RED → GREEN và diff coverage 100%                     |
| Giữ ledger/log/artifact ngoài Git                               | Tốn dung lượng local nhưng giữ được bằng chứng; không đưa auth state/secret vào commit                                                 |
| Giữ cảnh báo chiều dài/độ phức tạp fixture                      | 4 warning lint, 0 error; không ảnh hưởng các assertion đã chạy                                                                         |

CI UI trong file chung thuộc PR0/người thứ 1. Nhánh này giữ nguyên cấu hình CI dùng chung. Các kết quả ở đây là Local Windows/Chromium; push GitHub không thay thế bằng chứng CI hay nghiệm thu Staging, AWS và thiết bị thật.

## 7. Bằng chứng local

- [HTML report đầy đủ](../../apps/web/playwright-report/index.html). Chạy show-report để xem tương tác.
- [Kết quả UI đầy đủ JSON](../../.superpowers/sdd/2026-12-05-playwright-person-2/final-full.json).
- [Kết quả lặp lại JSON](../../.superpowers/sdd/2026-12-05-playwright-person-2/final-repeat.json).
- [Log unit cuối](../../.superpowers/sdd/2026-12-05-playwright-person-2/final-unit.log).
- [Độ phủ diff source](../../.superpowers/sdd/2026-12-05-playwright-person-2/diff-coverage.json).
- [Log check:all](../../.superpowers/sdd/2026-12-05-playwright-person-2/check-all.log).
- [Log AI](../../.superpowers/sdd/2026-12-05-playwright-person-2/check-ai.log), [format](../../.superpowers/sdd/2026-12-05-playwright-person-2/format-ai.log), [pytest](../../.superpowers/sdd/2026-12-05-playwright-person-2/test-ai.log).
- [Log guard egress](../../.superpowers/sdd/2026-12-05-playwright-person-2/guard-egress.log).
- [Ledger quyết định](../../.superpowers/sdd/2026-12-05-playwright-person-2/progress.md).

Các file .superpowers và report trình duyệt được Git bỏ qua; liên kết dùng cho checkout local này. Markdown là phần bàn giao được giữ trong nhánh.

## 8. Ma trận 99 nhóm

| ID         | Số ca thực thi | Trạng thái  | File                                                                                            |
| ---------- | -------------: | ----------- | ----------------------------------------------------------------------------------------------- |
| E2E2-ES-01 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-02 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-03 |              5 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-04 |              6 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-05 |              4 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-06 |              2 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-07 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-08 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-09 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ES-10 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-HH-01 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-02 |              4 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-03 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-04 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-05 |              3 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-06 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-07 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-08 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-09 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-HH-10 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-LV-01 |              1 | BLOCKED_ENV | [e2e/live/crud-lifecycle.spec.ts](../../apps/web/e2e/live/crud-lifecycle.spec.ts)               |
| E2E2-LV-02 |              1 | BLOCKED_ENV | [e2e/live/crud-lifecycle.spec.ts](../../apps/web/e2e/live/crud-lifecycle.spec.ts)               |
| E2E2-LV-03 |              1 | BLOCKED_ENV | [e2e/live/crud-lifecycle.spec.ts](../../apps/web/e2e/live/crud-lifecycle.spec.ts)               |
| E2E2-LV-04 |              1 | BLOCKED_ENV | [e2e/live/crud-lifecycle.spec.ts](../../apps/web/e2e/live/crud-lifecycle.spec.ts)               |
| E2E2-LV-05 |              1 | BLOCKED_ENV | [e2e/live/crud-lifecycle.spec.ts](../../apps/web/e2e/live/crud-lifecycle.spec.ts)               |
| E2E2-NF-01 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-02 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-03 |              3 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-04 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-05 |              4 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-06 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-07 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-08 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-09 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-10 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-11 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-12 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-13 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-NF-14 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-QA-01 |             10 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-02 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-03 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-04 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-05 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-06 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-07 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-QA-08 |              1 | PASS        | [e2e/mocked/responsive-a11y.spec.ts](../../apps/web/e2e/mocked/responsive-a11y.spec.ts)         |
| E2E2-ST-01 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-02 |              2 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-03 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-04 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-05 |              2 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-06 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-07 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-08 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-09 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-10 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-11 |              6 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-12 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-13 |              8 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-ST-14 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-01 |              2 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-02 |              2 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-03 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-04 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-05 |              2 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-06 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-07 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-08 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-09 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-TG-10 |              1 | PASS        | [e2e/mocked/settings-escalation.spec.ts](../../apps/web/e2e/mocked/settings-escalation.spec.ts) |
| E2E2-WL-01 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-02 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-03 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-04 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-05 |             10 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-06 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-07 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-08 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-09 |              1 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-10 |             11 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-11 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-WL-12 |              2 | PASS        | [e2e/mocked/family-wellness.spec.ts](../../apps/web/e2e/mocked/family-wellness.spec.ts)         |
| E2E2-ZN-01 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-02 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-03 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-04 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-05 |              6 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-06 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-07 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-08 |              5 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-09 |              3 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-10 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-11 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-12 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-13 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-14 |              3 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-15 |              1 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |
| E2E2-ZN-16 |              2 | PASS        | [e2e/mocked/known-faces-zones.spec.ts](../../apps/web/e2e/mocked/known-faces-zones.spec.ts)     |

## 9. Từng biến thể đã chạy

| ID         | Tên test                                                          | Project   | Kết quả     |
| ---------- | ----------------------------------------------------------------- | --------- | ----------- |
| E2E2-HH-03 | E2E2-HH-03 Cognito sub lỗi giữ form                               | ui-mocked | PASS        |
| E2E2-HH-04 | E2E2-HH-04 mở lại quyền đã lưu đúng checkbox                      | ui-mocked | PASS        |
| E2E2-HH-05 | E2E2-HH-05 lưu quyền bị từ chối không sửa canonical               | ui-mocked | PASS        |
| E2E2-HH-10 | E2E2-HH-10 hủy form trước khi gửi không tạo thành viên            | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 bỏ trống Khoảng theo dõi (giờ)                         | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 bỏ trống Thời gian phản hồi (giây)                     | ui-mocked | PASS        |
| E2E2-WL-06 | E2E2-WL-06 camera tắt không hiện trong form, mảng rỗng được giữ   | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái PENDING                                     | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái PROCESSING                                  | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái SKIPPED_ACTIVITY                            | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái SKIPPED_AWAY                                | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái SKIPPED_DISABLED                            | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái SKIPPED_SUPERSEDED                          | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái MISSED                                      | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 trạng thái ALERT_CREATED                               | ui-mocked | PASS        |
| E2E2-WL-11 | E2E2-WL-11 lượt đã kết thúc không hiện nút xác nhận               | ui-mocked | PASS        |
| E2E2-HH-01 | E2E2-HH-01 danh sách, empty và lỗi tải hộ                         | ui-mocked | PASS        |
| E2E2-HH-01 | E2E2-HH-01 lỗi GET không báo dữ liệu thành công                   | ui-mocked | PASS        |
| E2E2-HH-02 | E2E2-HH-02 mật khẩu JWT độ dài 9                                  | ui-mocked | PASS        |
| E2E2-HH-02 | E2E2-HH-02 mật khẩu JWT độ dài 10                                 | ui-mocked | PASS        |
| E2E2-HH-02 | E2E2-HH-02 mật khẩu JWT độ dài 128                                | ui-mocked | PASS        |
| E2E2-HH-02 | E2E2-HH-02 thiếu họ tên/email không gửi                           | ui-mocked | PASS        |
| E2E2-HH-03 | E2E2-HH-03 Cognito dùng sub thay mật khẩu                         | ui-mocked | PASS        |
| E2E2-HH-04 | E2E2-HH-04 lưu và bỏ quyền từng camera                            | ui-mocked | PASS        |
| E2E2-HH-05 | E2E2-HH-05 API từ chối 409                                        | ui-mocked | PASS        |
| E2E2-HH-05 | E2E2-HH-05 API từ chối 403                                        | ui-mocked | PASS        |
| E2E2-HH-06 | E2E2-HH-06 hủy và xác nhận xóa thành viên                         | ui-mocked | PASS        |
| E2E2-HH-07 | E2E2-HH-07 chủ hộ không có quyền sửa/xóa Viewer                   | ui-mocked | PASS        |
| E2E2-HH-08 | E2E2-HH-08 thêm sửa tắt liên hệ và chuẩn hóa                      | ui-mocked | PASS        |
| E2E2-HH-08 | E2E2-HH-08 số sai chặn submit                                     | ui-mocked | PASS        |
| E2E2-HH-09 | E2E2-HH-09 giới hạn ba liên hệ mở lại sau xóa                     | ui-mocked | PASS        |
| E2E2-HH-10 | E2E2-HH-10 mutation chậm không gửi trùng                          | ui-mocked | PASS        |
| E2E2-WL-01 | E2E2-WL-01 rỗng, dữ liệu và retry khi GET lỗi                     | ui-mocked | PASS        |
| E2E2-WL-02 | E2E2-WL-02 không có người liên kết                                | ui-mocked | PASS        |
| E2E2-WL-03 | E2E2-WL-03 tạo lịch múi giờ Việt Nam đọc lại sau reload           | ui-mocked | PASS        |
| E2E2-WL-04 | E2E2-WL-04 thiếu trường và bỏ hết ngày                            | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên lookbackHours=0                                   | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên lookbackHours=1                                   | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên lookbackHours=24                                  | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên lookbackHours=25                                  | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên graceSeconds=59                                   | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên graceSeconds=60                                   | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên graceSeconds=3600                                 | ui-mocked | PASS        |
| E2E2-WL-05 | E2E2-WL-05 biên graceSeconds=3601                                 | ui-mocked | PASS        |
| E2E2-WL-06 | E2E2-WL-06 camera trống dùng tất cả, camera cụ thể đúng ID        | ui-mocked | PASS        |
| E2E2-WL-07 | E2E2-WL-07 sửa và hủy không tạo bản ghi khác                      | ui-mocked | PASS        |
| E2E2-WL-08 | E2E2-WL-08 bật tắt và từ chối khi chưa liên kết Telegram          | ui-mocked | PASS        |
| E2E2-WL-09 | E2E2-WL-09 xóa lỗi giữ lịch, thành công bỏ lịch                   | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 hiện diện HOME                                         | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 hiện diện AWAY                                         | ui-mocked | PASS        |
| E2E2-WL-10 | E2E2-WL-10 hiện diện UNKNOWN                                      | ui-mocked | PASS        |
| E2E2-WL-11 | E2E2-WL-11 không xác nhận check của người khác hoặc chưa gửi      | ui-mocked | PASS        |
| E2E2-WL-12 | E2E2-WL-12 phân trang 20 lượt không lẫn dữ liệu                   | ui-mocked | PASS        |
| E2E2-WL-12 | E2E2-WL-12 response trang 2 đến muộn không ghi đè trang 1         | ui-mocked | PASS        |
| E2E2-NF-09 | E2E2-NF-09 liên kết và đổi Viewer                                 | ui-mocked | PASS        |
| E2E2-NF-10 | E2E2-NF-10 tên 120 quan hệ 60 gửi đủ và không vượt giới hạn       | ui-mocked | PASS        |
| E2E2-NF-11 | E2E2-NF-11 xóa đã hoàn tất hiển thị đúng thông báo                | ui-mocked | PASS        |
| E2E2-NF-12 | E2E2-NF-12 lỗi xóa giữ dialog và cho thử lại                      | ui-mocked | PASS        |
| E2E2-ZN-05 | E2E2-ZN-05 chạm đỉnh trùng không thêm điểm thứ hai                | ui-mocked | PASS        |
| E2E2-ZN-06 | E2E2-ZN-06 kéo đỉnh thay tọa độ chuẩn hóa                         | ui-mocked | PASS        |
| E2E2-ZN-07 | E2E2-ZN-07 tên 60 ký tự và slug 64 ký tự                          | ui-mocked | PASS        |
| E2E2-ZN-08 | E2E2-ZN-08 xóa nội dung dwell trở về 0                            | ui-mocked | PASS        |
| E2E2-ZN-13 | E2E2-ZN-13 xóa lỗi giữ zone và thử lại                            | ui-mocked | PASS        |
| E2E2-NF-01 | E2E2-NF-01 danh sách empty                                        | ui-mocked | PASS        |
| E2E2-NF-01 | E2E2-NF-01 danh sách ready                                        | ui-mocked | PASS        |
| E2E2-NF-02 | E2E2-NF-02 loading, lỗi và tải lại                                | ui-mocked | PASS        |
| E2E2-NF-03 | E2E2-NF-03 thiếu tên/ảnh ["",true]                                | ui-mocked | PASS        |
| E2E2-NF-03 | E2E2-NF-03 thiếu tên/ảnh [" ",true]                               | ui-mocked | PASS        |
| E2E2-NF-03 | E2E2-NF-03 thiếu tên/ảnh ["Người mới",false]                      | ui-mocked | PASS        |
| E2E2-NF-04 | E2E2-NF-04 multipart và tải lại giữ người quen mới                | ui-mocked | PASS        |
| E2E2-NF-05 | E2E2-NF-05 định dạng jpg                                          | ui-mocked | PASS        |
| E2E2-NF-05 | E2E2-NF-05 định dạng png                                          | ui-mocked | PASS        |
| E2E2-NF-05 | E2E2-NF-05 định dạng webp                                         | ui-mocked | PASS        |
| E2E2-NF-05 | E2E2-NF-05 chỉ giữ năm trong sáu ảnh                              | ui-mocked | PASS        |
| E2E2-NF-06 | E2E2-NF-06 gỡ ảnh giữa rồi thêm lại                               | ui-mocked | PASS        |
| E2E2-NF-07 | E2E2-NF-07 nhiều mặt chọn đúng ảnh và gửi lại                     | ui-mocked | PASS        |
| E2E2-NF-08 | E2E2-NF-08 server từ chối image.png                               | ui-mocked | PASS        |
| E2E2-NF-08 | E2E2-NF-08 server từ chối broken.png                              | ui-mocked | PASS        |
| E2E2-NF-09 | E2E2-NF-09 sửa và bỏ liên kết Viewer                              | ui-mocked | PASS        |
| E2E2-NF-10 | E2E2-NF-10 độ dài và chuỗi HTML chỉ hiển thị text                 | ui-mocked | PASS        |
| E2E2-NF-11 | E2E2-NF-11 hủy xóa, 202 và trạng thái chờ nhận diện               | ui-mocked | PASS        |
| E2E2-NF-12 | E2E2-NF-12 sửa lỗi và lưu chậm không gửi trùng                    | ui-mocked | PASS        |
| E2E2-NF-13 | E2E2-NF-13 phân trang và xóa dòng cuối                            | ui-mocked | PASS        |
| E2E2-NF-14 | E2E2-NF-14 đóng form hủy upload không cập nhật muộn               | ui-mocked | PASS        |
| E2E2-ZN-01 | E2E2-ZN-01 không có zone                                          | ui-mocked | PASS        |
| E2E2-ZN-01 | E2E2-ZN-01 không có camera                                        | ui-mocked | PASS        |
| E2E2-ZN-02 | E2E2-ZN-02 response camera A muộn không thay camera B             | ui-mocked | PASS        |
| E2E2-ZN-03 | E2E2-ZN-03 ảnh lỗi rồi tải lại                                    | ui-mocked | PASS        |
| E2E2-ZN-04 | E2E2-ZN-04 tạo polygon 3 đỉnh                                     | ui-mocked | PASS        |
| E2E2-ZN-04 | E2E2-ZN-04 tạo polygon 4 đỉnh                                     | ui-mocked | PASS        |
| E2E2-ZN-05 | E2E2-ZN-05 chặn polygon []                                        | ui-mocked | PASS        |
| E2E2-ZN-05 | E2E2-ZN-05 chặn polygon [[0.1,0.1]]                               | ui-mocked | PASS        |
| E2E2-ZN-05 | E2E2-ZN-05 chặn polygon [[0.1,0.1],[0.8,0.1]]                     | ui-mocked | PASS        |
| E2E2-ZN-05 | E2E2-ZN-05 chặn polygon [[0.15,0.5],[0.45,0.5],[0.85,0.5]]        | ui-mocked | PASS        |
| E2E2-ZN-05 | E2E2-ZN-05 chặn polygon [[0.1,0.1],[0.8,0.1],[0.1,0.8],[0.8,0.8]] | ui-mocked | PASS        |
| E2E2-ZN-06 | E2E2-ZN-06 hoàn tác và hủy polygon                                | ui-mocked | PASS        |
| E2E2-ZN-07 | E2E2-ZN-07 tên tiếng Việt gợi ý slug, chặn slug lỗi               | ui-mocked | PASS        |
| E2E2-ZN-08 | E2E2-ZN-08 dwell -1                                               | ui-mocked | PASS        |
| E2E2-ZN-08 | E2E2-ZN-08 dwell 0                                                | ui-mocked | PASS        |
| E2E2-ZN-08 | E2E2-ZN-08 dwell 300                                              | ui-mocked | PASS        |
| E2E2-ZN-08 | E2E2-ZN-08 dwell 301                                              | ui-mocked | PASS        |
| E2E2-ZN-09 | E2E2-ZN-09 loại và thời gian RESTRICTED                           | ui-mocked | PASS        |
| E2E2-ZN-09 | E2E2-ZN-09 loại và thời gian REST_AREA                            | ui-mocked | PASS        |
| E2E2-ZN-09 | E2E2-ZN-09 loại và thời gian NORMAL                               | ui-mocked | PASS        |
| E2E2-ZN-10 | E2E2-ZN-10 sửa không mất polygon, slug readonly                   | ui-mocked | PASS        |
| E2E2-ZN-11 | E2E2-ZN-11 đổi camera hủy hoặc bỏ draft                           | ui-mocked | PASS        |
| E2E2-ZN-12 | E2E2-ZN-12 hủy và xác nhận xóa                                    | ui-mocked | PASS        |
| E2E2-ZN-13 | E2E2-ZN-13 lỗi lưu giữ draft để thử lại                           | ui-mocked | PASS        |
| E2E2-ZN-14 | E2E2-ZN-14 trạng thái PENDING                                     | ui-mocked | PASS        |
| E2E2-ZN-14 | E2E2-ZN-14 trạng thái SYNCED                                      | ui-mocked | PASS        |
| E2E2-ZN-14 | E2E2-ZN-14 trạng thái FAILED                                      | ui-mocked | PASS        |
| E2E2-ZN-15 | E2E2-ZN-15 lưu chậm một mutation                                  | ui-mocked | PASS        |
| E2E2-ZN-16 | E2E2-ZN-16 tọa độ tương đối viewport 1440                         | ui-mocked | PASS        |
| E2E2-ZN-16 | E2E2-ZN-16 tọa độ tương đối viewport 390                          | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Người quen 1440                                        | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Khu vực giám sát 1440                                  | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Thành viên gia đình 1440                               | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Kiểm tra an toàn 1440                                  | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Cài đặt 1440                                           | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Người quen 390                                         | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Khu vực giám sát 390                                   | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Thành viên gia đình 390                                | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Kiểm tra an toàn 390                                   | ui-mocked | PASS        |
| E2E2-QA-01 | E2E2-QA-01 Cài đặt 390                                            | ui-mocked | PASS        |
| E2E2-QA-02 | E2E2-QA-02 menu mobile mở chuyển màn và đóng drawer               | ui-mocked | PASS        |
| E2E2-QA-03 | E2E2-QA-03 tên dài và dialog trên mobile                          | ui-mocked | PASS        |
| E2E2-QA-04 | E2E2-QA-04 bàn phím trong dialog                                  | ui-mocked | PASS        |
| E2E2-QA-05 | E2E2-QA-05 chuyển mọi màn không pageerror/console error           | ui-mocked | PASS        |
| E2E2-QA-06 | E2E2-QA-06 reduced motion và tương tác không chờ cứng             | ui-mocked | PASS        |
| E2E2-QA-07 | E2E2-QA-07 Viewer không thấy menu quản lý hộ                      | ui-mocked | PASS        |
| E2E2-QA-08 | E2E2-QA-08 state mock độc lập và guard hoạt động                  | ui-mocked | PASS        |
| E2E2-TG-01 | E2E2-TG-01 QR personal                                            | ui-mocked | PASS        |
| E2E2-TG-01 | E2E2-TG-01 QR group                                               | ui-mocked | PASS        |
| E2E2-TG-02 | E2E2-TG-02 thiếu deepLink personal                                | ui-mocked | PASS        |
| E2E2-TG-02 | E2E2-TG-02 thiếu deepLink group                                   | ui-mocked | PASS        |
| E2E2-TG-03 | E2E2-TG-03 QR hết hạn theo clock                                  | ui-mocked | PASS        |
| E2E2-TG-04 | E2E2-TG-04 tạo mã mới thay mã hết hạn                             | ui-mocked | PASS        |
| E2E2-TG-05 | E2E2-TG-05 polling liên kết personal                              | ui-mocked | PASS        |
| E2E2-TG-05 | E2E2-TG-05 polling liên kết group                                 | ui-mocked | PASS        |
| E2E2-TG-06 | E2E2-TG-06 đóng panel ngừng polling                               | ui-mocked | PASS        |
| E2E2-TG-07 | E2E2-TG-07 tạo mã bị từ chối không hiện QR                        | ui-mocked | PASS        |
| E2E2-TG-08 | E2E2-TG-08 hủy liên kết nhóm                                      | ui-mocked | PASS        |
| E2E2-TG-09 | E2E2-TG-09 QR đúng thành viên                                     | ui-mocked | PASS        |
| E2E2-TG-10 | E2E2-TG-10 request QR chậm chặn bấm trùng                         | ui-mocked | PASS        |
| E2E2-ST-01 | E2E2-ST-01 lưu hồ sơ và chặn số sai                               | ui-mocked | PASS        |
| E2E2-ST-02 | E2E2-ST-02 mật khẩu provider jwt                                  | ui-mocked | PASS        |
| E2E2-ST-02 | E2E2-ST-02 mật khẩu provider cognito                              | ui-mocked | PASS        |
| E2E2-ST-03 | E2E2-ST-03 tùy chọn chủ hộ lưu qua API và reload                  | ui-mocked | PASS        |
| E2E2-ST-04 | E2E2-ST-04 Viewer tùy chọn riêng qua localStorage                 | ui-mocked | PASS        |
| E2E2-ST-05 | E2E2-ST-05 localStorage invalid-json                              | ui-mocked | PASS        |
| E2E2-ST-05 | E2E2-ST-05 localStorage quota                                     | ui-mocked | PASS        |
| E2E2-ST-06 | E2E2-ST-06 chuẩn hóa và xóa điện thoại đồng bộ hồ sơ              | ui-mocked | PASS        |
| E2E2-ST-07 | E2E2-ST-07 capability cuộc gọi SMS tắt vẫn lưu liên hệ            | ui-mocked | PASS        |
| E2E2-ST-08 | E2E2-ST-08 email OFF PENDING VERIFIED và tắt                      | ui-mocked | PASS        |
| E2E2-ST-09 | E2E2-ST-09 thay email A giữ A đến khi B xác nhận                  | ui-mocked | PASS        |
| E2E2-ST-10 | E2E2-ST-10 email sai, API lỗi và không lưu giả                    | ui-mocked | PASS        |
| E2E2-ST-11 | E2E2-ST-11 bật tắt riêng M1                                       | ui-mocked | PASS        |
| E2E2-ST-11 | E2E2-ST-11 bật tắt riêng M2a                                      | ui-mocked | PASS        |
| E2E2-ST-11 | E2E2-ST-11 bật tắt riêng M3                                       | ui-mocked | PASS        |
| E2E2-ST-11 | E2E2-ST-11 bật tắt riêng M4                                       | ui-mocked | PASS        |
| E2E2-ST-11 | E2E2-ST-11 bật tắt riêng M5                                       | ui-mocked | PASS        |
| E2E2-ST-11 | E2E2-ST-11 lưu AI lỗi giữ bản chưa lưu                            | ui-mocked | PASS        |
| E2E2-ST-12 | E2E2-ST-12 Viewer không có cấu hình hộ                            | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 retentionDays=0                                        | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 retentionDays=1                                        | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 retentionDays=90                                       | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 retentionDays=91                                       | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 storageQuotaGb=0                                       | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 storageQuotaGb=1                                       | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 storageQuotaGb=100000                                  | ui-mocked | PASS        |
| E2E2-ST-13 | E2E2-ST-13 storageQuotaGb=100001                                  | ui-mocked | PASS        |
| E2E2-ST-14 | E2E2-ST-14 lỗi account không giả hồ sơ đã tải                     | ui-mocked | PASS        |
| E2E2-ES-01 | E2E2-ES-01 rule hộ ẩn PERSON_DETECTED                             | ui-mocked | PASS        |
| E2E2-ES-02 | E2E2-ES-02 lưu ngưỡng gửi đúng version                            | ui-mocked | PASS        |
| E2E2-ES-03 | E2E2-ES-03 ngưỡng /0.8                                            | ui-mocked | PASS        |
| E2E2-ES-03 | E2E2-ES-03 ngưỡng -0.1/0.8                                        | ui-mocked | PASS        |
| E2E2-ES-03 | E2E2-ES-03 ngưỡng 0.3/1.1                                         | ui-mocked | PASS        |
| E2E2-ES-03 | E2E2-ES-03 ngưỡng 0.9/0.8                                         | ui-mocked | PASS        |
| E2E2-ES-03 | E2E2-ES-03 ngưỡng 0.8/0.8                                         | ui-mocked | PASS        |
| E2E2-ES-04 | E2E2-ES-04 thời gian chờ "0"                                      | ui-mocked | PASS        |
| E2E2-ES-04 | E2E2-ES-04 thời gian chờ "1"                                      | ui-mocked | PASS        |
| E2E2-ES-04 | E2E2-ES-04 thời gian chờ "3600"                                   | ui-mocked | PASS        |
| E2E2-ES-04 | E2E2-ES-04 thời gian chờ "3601"                                   | ui-mocked | PASS        |
| E2E2-ES-04 | E2E2-ES-04 thời gian chờ "1.5"                                    | ui-mocked | PASS        |
| E2E2-ES-04 | E2E2-ES-04 thời gian chờ ""                                       | ui-mocked | PASS        |
| E2E2-ES-05 | E2E2-ES-05 nhánh khẩn cấp -1                                      | ui-mocked | PASS        |
| E2E2-ES-05 | E2E2-ES-05 nhánh khẩn cấp 0                                       | ui-mocked | PASS        |
| E2E2-ES-05 | E2E2-ES-05 nhánh khẩn cấp 59                                      | ui-mocked | PASS        |
| E2E2-ES-05 | E2E2-ES-05 nhánh khẩn cấp 60                                      | ui-mocked | PASS        |
| E2E2-ES-06 | E2E2-ES-06 rule đặc biệt FIRE_SMOKE_DETECTED                      | ui-mocked | PASS        |
| E2E2-ES-06 | E2E2-ES-06 rule đặc biệt WELLNESS_TIMEOUT                         | ui-mocked | PASS        |
| E2E2-ES-07 | E2E2-ES-07 dirty cancel và preset                                 | ui-mocked | PASS        |
| E2E2-ES-08 | E2E2-ES-08 conflict tải lại rồi lưu đúng version                  | ui-mocked | PASS        |
| E2E2-ES-09 | E2E2-ES-09 rule API lỗi đúng vị trí và thử lại                    | ui-mocked | PASS        |
| E2E2-ES-10 | E2E2-ES-10 một rule bận không gửi trùng hay đổi rule khác         | ui-mocked | PASS        |
| E2E2-LV-01 | E2E2-LV-01 người quen create read update delete thật              | e2e-live  | BLOCKED_ENV |
| E2E2-LV-02 | E2E2-LV-02 zone create read update delete thật                    | e2e-live  | BLOCKED_ENV |
| E2E2-LV-03 | E2E2-LV-03 escalation thật và phục hồi version an toàn            | e2e-live  | BLOCKED_ENV |
| E2E2-LV-04 | E2E2-LV-04 lịch disabled create read update delete thật           | e2e-live  | BLOCKED_ENV |
| E2E2-LV-05 | E2E2-LV-05 liên hệ mới create read update delete thật             | e2e-live  | BLOCKED_ENV |
