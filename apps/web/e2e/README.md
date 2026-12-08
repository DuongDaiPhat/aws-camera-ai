# Playwright E2E Framework — Tầng 4 (Staging HTTPS)

Khung dùng chung cho cả 5 thành viên chạy song song Tầng 4 trên `https://argusai-staging.duckdns.org`.

## Cấu trúc thư mục

```text
apps/web/
├── playwright.config.ts           # BASE_URL Staging, trace/screenshot/video retain-on-failure
├── playwright/.auth/              # storageState + sessionStorage snapshot (GITIGNORED)
└── e2e/
    ├── .env.example               # Mẫu biến môi trường (KHÔNG commit .env thật)
    ├── auth.setup.ts              # Tạo storageState cho admin, caregiver-a, caregiver-b, viewer
    ├── fixtures/
    │   └── auth.fixture.ts        # Fixture role: adminPage, caregiverAPage, caregiverBPage, viewerPage
    ├── pages/
    │   ├── login.page.ts          # POM nền cho /login
    │   ├── sidebar-nav.page.ts    # POM nền cho Sidebar (chuyển tab qua activeNav, KHÔNG đổi URL)
    │   └── index.ts               # Barrel export
    └── specs/                     # 5 file spec độc lập của 5 thành viên
        ├── 01-auth-household-admin.spec.ts                 # ĐA (Cụm 1)
        ├── 02-camera-zone-playback.spec.ts                 # Nhân (Cụm 2)
        ├── 03-known-faces-tracking.spec.ts                 # Phát (Cụm 3)
        ├── 04-events-media-sse-sos.spec.ts                 # Long (Cụm 4)
        └── 05-escalation-noti-telegram-wellness.spec.ts    # Sỹ (Cụm 5)
```

## Chạy nhanh (PowerShell)

```powershell
# 1. Cài trình duyệt Chromium lần đầu
pnpm --filter @cam/web exec playwright install chromium

# 2. Nạp biến môi trường (không commit credentials)
$env:BASE_URL = "https://argusai-staging.duckdns.org"
$env:E2E_ADMIN_EMAIL = "..."
$env:E2E_ADMIN_PASSWORD = "..."
$env:E2E_CAREGIVER_A_EMAIL = "..."
$env:E2E_CAREGIVER_A_PASSWORD = "..."
$env:E2E_CAREGIVER_B_EMAIL = "..."
$env:E2E_CAREGIVER_B_PASSWORD = "..."
$env:E2E_VIEWER_EMAIL = "..."
$env:E2E_VIEWER_PASSWORD = "..."

# 3. Chạy auth setup + toàn bộ spec
pnpm --filter @cam/web test:e2e

# 4. Hoặc chỉ chạy spec cụm của mình (sau khi đã chạy setup)
pnpm --filter @cam/web exec playwright test --project=staging-no-setup e2e/specs/01-auth-household-admin.spec.ts

# 5. Mở HTML report / Trace Viewer
pnpm --filter @cam/web test:e2e:report
```

## Lưu ý kiến trúc bắt buộc

1. **Dashboard chuyển tab bằng state `activeNav`, không đổi URL** — luôn điều hướng bằng `SidebarNav.goTo('zones', 'Khu vực giám sát')`, không gọi `page.goto('/zones')`.
2. **Token lưu ở `sessionStorage`** (`camerai_access_token`, `oidc.user:*`) — luôn import `test` từ `../fixtures/auth.fixture` để fixture tự hydrate `sessionStorage` cùng với `storageState`.
3. **Cleanup dữ liệu Staging:** Mọi bản ghi tạo mới phải gắn tiền tố `[QA-DA]`, `[QA-NHAN]`, `[QA-PHAT]`, `[QA-LONG]`, `[QA-SY]` (dùng helper `qaName(...)`) và xóa sạch trong `afterEach`/`finally`.
4. **Cấm `page.waitForTimeout(...)`** — chỉ dùng web-first assertions (`expect(locator).toBeVisible()`, `waitForResponse`, `expect.poll`).
