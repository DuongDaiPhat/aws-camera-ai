# CI Diff Coverage Gate (> 90% cho code mới/thay đổi trên PR)

> Tài liệu tham chiếu dành cho Developer và AI Agent khi làm việc với nhánh tính năng, mở Pull Request vào `main`, hoặc xử lý lỗi ở cổng `Diff coverage (> 90%)`.

---

## 1. Mục tiêu và nguyên tắc

Cổng kiểm soát này đảm bảo **mọi dòng code thực thi được thêm mới hoặc chỉnh sửa trong một Pull Request phải đạt độ phủ unit test lớn hơn 90% (`> 90%`)** trước khi được phép merge vào `main`.

### Vì sao đo Diff Coverage thay vì Global Coverage > 90% ngay lập tức?

- Trên `main` hiện tại, độ phủ toàn cục (global coverage) của `@cam/orchestrator`, `@cam/web` và `ai-service` vẫn đang ở mức baseline cũ (~60–70% tùy module).
- Đo **diff coverage** (`git diff -U0 <base>...<head>` giao với báo cáo LCOV) giúp:
  1. **Siết chặt ngay chất lượng code mới** trên mọi PR đang mở (#57, #59, #60) và các nhánh tương lai mà **không bị kẹt bởi các file cũ chưa có test trên `main`**.
  2. **Không xung đột** với các PR tính năng đang mở.

### Quy tắc tính điểm (Strict `> 90%`)

- Điều kiện đạt: `covered_changed_lines * 100 > total_changed_executable_lines * 90`
  - Ví dụ: `9/10` (`90.00%`) hoặc `90/100` (`90.00%`) **KHÔNG ĐẠT**; phải từ `91/100` (`90.01%+`) trở lên.
- Nếu một app/service **không có file source nào thay đổi** trong PR → trạng thái `SKIPPED` (vẫn tính đạt).
- Nếu file thay đổi nhưng **không có dòng thực thi nào mới/sửa** (chỉ sửa comment, khoảng trắng, import, `interface`/`type` thuần) → `0/0 executable lines` → **PASS**.
- Nếu app có file source thay đổi nhưng **thiếu file báo cáo LCOV** → **FAIL** (fail-closed).

---

## 2. Phạm vi kiểm tra & Quy tắc loại trừ

Script kiểm tra nằm tại [`tools/scripts/check-diff-coverage.mjs`](../../tools/scripts/check-diff-coverage.mjs) và đọc báo cáo LCOV chuẩn từ 3 vùng mã nguồn:

| Scope                                | Đường dẫn nguồn            | File LCOV                              | Loại trừ mặc định                                                                                    |
| :----------------------------------- | :------------------------- | :------------------------------------- | :--------------------------------------------------------------------------------------------------- |
| `orchestrator` (`@cam/orchestrator`) | `apps/orchestrator/src/`   | `apps/orchestrator/coverage/lcov.info` | `*.spec.ts`, `*.test.ts`, `*.d.ts`, `*.module.ts`, `*.types.ts`, `src/main.ts`                       |
| `web` (`@cam/web`)                   | `apps/web/src/`            | `apps/web/coverage/lcov.info`          | `*.spec.ts(x)`, `*.test.ts(x)`, `*.d.ts`, `*.types.ts`, `**/__tests__/**`, `src/types/**`, CSS/asset |
| `ai` (`ai-service`)                  | `services/ai-service/app/` | `services/ai-service/coverage.lcov`    | `tests/**`, `test_*.py`                                                                              |

Các file tài liệu (`docs/**`), database migration (`db/migrations/**`), biến môi trường (`.env.example`), Docker/CI config tự động được bỏ qua.

---

## 3. Luồng chạy trên GitHub Actions (`.github/workflows/ci.yml`)

```mermaid
flowchart LR
    N["node (PR: test:cov)"] -->|upload lcov-orchestrator & lcov-web| DC["diff-coverage\n(Diff coverage > 90%)"]
    P["python / ubuntu-22.04 (PR: pytest + lcov)"] -->|upload lcov-ai| DC
    DC --> OK["ci-ok (CI xanh)"]
```

Chi tiết từng job trong [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml):

1. **Job `node`** (khi `github.event_name == 'pull_request'`):
   - Chạy `pnpm --filter @cam/orchestrator test:cov` và `pnpm --filter @cam/web test:cov` để sinh `lcov.info`.
   - Upload 2 artifact riêng biệt: `lcov-orchestrator` (`apps/orchestrator/coverage/lcov.info`) và `lcov-web` (`apps/web/coverage/lcov.info`).
2. **Job `python`** (khi `github.event_name == 'pull_request' && matrix.os == 'ubuntu-22.04'`):
   - Chạy `pytest --cov-report=term-missing --cov-report=lcov:coverage.lcov` tại `services/ai-service`.
   - Upload artifact `lcov-ai` (`services/ai-service/coverage.lcov`).
3. **Job `diff-coverage`** (`Diff coverage (> 90%)`, chỉ chạy trên `pull_request`, `needs: [node, python]`):
   - Checkout với `fetch-depth: 0` để có đủ lịch sử commit của `base.sha` và `head.sha`.
   - Tải 3 artifact LCOV về đúng đường dẫn gốc.
   - Chạy `node tools/scripts/check-diff-coverage.mjs --base ${{ github.event.pull_request.base.sha }} --head ${{ github.event.pull_request.head.sha }} --threshold 90`.
4. **Job `ci-ok` (`CI xanh`)**:
   - Đã thêm `diff-coverage` vào `needs:`.
   - Trên `pull_request`, `diff-coverage` **bắt buộc phải `success`**.
   - Trên `push` (khi merge vào `main`), `diff-coverage` được phép `skipped` (giống `commitlint`) để không làm gãy luồng CD ([`.github/workflows/cd.yml`](../../.github/workflows/cd.yml)).

---

## 4. Hướng dẫn cho AI Agent & Developer

### Chạy kiểm tra ở máy local trước khi push PR

```bash
# 1. Cập nhật main mới nhất (để so sánh diff chính xác)
git fetch origin main

# 2. Chạy coverage cho các app bạn đã chỉnh sửa
pnpm --filter @cam/orchestrator test:cov
pnpm --filter @cam/web test:cov
# Với ai-service (trong services/ai-service):
# pytest --cov-report=term-missing --cov-report=lcov:coverage.lcov

# 3. Chạy gate kiểm tra diff coverage > 90%
pnpm test:diff-cov -- --base origin/main --head HEAD
# Hoặc kiểm tra riêng từng scope:
node tools/scripts/check-diff-coverage.mjs --base origin/main --head HEAD --scope node
node tools/scripts/check-diff-coverage.mjs --base origin/main --head HEAD --scope ai
```

### Quy tắc xử lý khi bị fail `Diff coverage (> 90%)`

1. Đọc danh sách `uncovered lines: ...` mà script in ra cho từng file.
2. Viết bổ sung unit test bao phủ các nhánh logic / dòng code còn thiếu trong chính PR đó.
3. **Cấm tuyệt đối** các hành vi lách cổng:
   - Hạ `--threshold` xuống dưới `90`.
   - Thêm file logic nghiệp vụ vào `ignorePatterns` hoặc `coverage.exclude`.
   - Gỡ `diff-coverage` khỏi `ci-ok` hoặc gắn `continue-on-error: true`.

---

## 5. Công việc cần làm tiếp theo để các PR hiện tại (#57, #59, #60) chạy theo luồng mới

> **Lưu ý quan trọng về GitHub Actions:** Sau khi merge PR này vào `main`, GitHub **không tự động** chạy lại workflow mới trên các PR đang mở, và việc bấm _Re-run jobs_ trên run cũ vẫn sẽ chạy theo định nghĩa CI cũ. Phải cập nhật nhánh PR (update branch / rebase lên `main` mới) thì GitHub mới tạo merge-commit mới và chạy đúng luồng CI mới.

### Bước 1 — Merge PR luồng CI này vào `main`

- Mở PR từ nhánh `ci/pr-diff-coverage-gate` vào `main`.
- Đợi toàn bộ job trong `CI xanh` (bao gồm chính job `Diff coverage (> 90%)` và `pnpm test:tools` chạy [`diff-coverage.test.mjs`](../../tools/scripts/test/diff-coverage.test.mjs)) đạt xanh, review và **Squash and merge**.

### Bước 2 — Bật Branch Protection trên `main` (bắt buộc để chặn merge lách luồng)

Hiện tại nhánh `main` chưa bật Branch Protection. Vào **GitHub Repository → Settings → Branches (hoặc Rulesets) → `main`** và bật tối thiểu:

- [x] **Require a pull request before merging** (Require approvals: **1**)
- [x] **Require status checks to pass before merging** → chọn **`CI xanh`**
- [x] **Require branches to be up to date before merging** _(bắt buộc để khóa nút Merge trên #57, #59, #60 và ép cả 3 phải kéo `main` mới về trước khi merge)_

### Bước 3 — Ép các PR hiện tại (#57, #59, #60) cập nhật và chạy lại CI mới

Thực hiện cho từng PR `#57`, `#59`, `#60` (tác giả PR tự rebase hoặc maintainer bấm Update branch):

```bash
# Cách 1: Bằng GitHub CLI (tạo merge commit cập nhật nhánh PR theo main)
gh pr update-branch 59
gh pr update-branch 60
gh pr update-branch 57

# Cách 2: Tác giả PR tự rebase gọn lịch sử (khuyên dùng theo GIT_WORKFLOW.md)
git fetch origin
git rebase origin/main
git push --force-with-lease
```

### Bước 4 — Dự kiến các hạng mục cần bổ sung test trên từng PR đang mở

Sau khi cập nhật lên `main` mới, nếu job `Diff coverage (> 90%)` báo đỏ ở PR nào thì xử lý theo checklist dưới đây:

- **PR #59 (`feat/cognito-inline-login-form`):**
  - Đã có test cho `AuthController`, `LoginForm.tsx` và `cognito-password-login.ts`.
  - **Cần bổ sung:** Unit test trực tiếp cho `apps/orchestrator/src/auth/cognito-password-auth.service.ts` (177 dòng mới xử lý `InitiateAuthCommand`, whitelist `clientId`, lỗi `NotAuthorizedException` / `UserNotFoundException` / `UserNotConfirmedException` / `TooManyRequestsException` / challenge / missing `COGNITO_USER_POOL_ID` — hiện `test/auth.controller.spec.ts` chỉ mock `initiateAuth`).
- **PR #57 (`feat/telegram-qr-family-group`):**
  - Hiện mới có `telegram-link.service.spec.ts` và `telegram-webhook.spec.ts`.
  - **Cần bổ sung:** Unit test cho các file mới/sửa còn lại ở backend (`telegram-household.controller.ts`, `telegram-link.repository.ts`, `telegram-work-worker.service.ts`, `telegram-work.repository.ts`, `telegram.adapter.ts`, `escalation.repository.ts`, `notification-retry-worker.service.ts`) và frontend (`TelegramQrPanel.tsx`, `CaregiverSettingsView.tsx`, `FamilyView.tsx`, `household-client.ts`).
  - Lưu ý khi rebase lên `main` nếu `apps/web/vitest.config.ts` có thay đổi thì kiểm tra chạy `pnpm --filter @cam/web test:cov` cục bộ trước khi push.
- **PR #60 (`test/us-17-fall-threshold-validation`):**
  - Đã có nhiều unit test mới ở `fall-detection` (`pose-inference.adapter.spec.ts`, `pose-frame.consumer.spec.ts`, `fall-incident.coordinator.spec.ts`) và `services/ai-service/tests/` (`test_fall_tracker.py`, `test_pose_estimator.py`, `test_pose_router.py`).
  - **Cần kiểm tra:** Chạy lại theo luồng mới; nếu file nào còn `uncovered lines` khiến tổng diff coverage của app `<= 90%` thì bổ sung test cho các dòng đó.
