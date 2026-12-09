# CameraAI — Postman v3 YAML API Test Suite (Tầng 3)

Thư mục này chứa các Postman Collection định dạng **Postman v3 YAML** **đã làm sạch secret** (tách theo cụm tính năng để nhiều thành viên sửa song song không conflict Git) và các file Environment template (`*[TEMPLATE].environment.yaml`).

## 1. Cấu trúc & Phân quyền sở hữu

| Thư mục Collection (`collections/...`)                              | Cụm / Nội dung                                                                        | Người phụ trách           | Tab Google Sheet |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------- | ---------------- |
| `CameraAI API 00 - Health & Smoke (Cum 1 - DA)/`                    | Cụm 1 — Health, Auth Config, Internal Smoke                                           | **ĐA** (Phạm Đức Anh)     | `API-DA`         |
| `CameraAI API 01 - Auth, Household & Cognito OIDC (Cum 1 - DA)/`    | Cụm 1 — Auth JWT, Household, Cognito OIDC/PKCE                                        | **ĐA** (Phạm Đức Anh)     | `API-DA`         |
| `CameraAI API 02 - Account, Users, Admin & RBAC (Cum 1 - DA)/`      | Cụm 1 — Account Alert Delivery, Users, Admin, RBAC 403                                | **ĐA** (Phạm Đức Anh)     | `API-DA`         |
| `CameraAI API 03 - Cameras, RTSP, Playback, Zones & MediaMTX (Cum/` | Cụm 2 — Cameras, RTSP, Playback, Zones, MediaMTX                                      | **Nhân** (Trần Công Nhân) | `API-Nhan`       |
| `CameraAI API 04 - Known Faces, M1 Face AI & Cloud Face Jobs (Cum/` | Cụm 3 — Known Faces, M1 Face AI (`:8000`), Cloud Face Jobs                            | **Phát** (Dương Đại Phát) | `API-Phat`       |
| `CameraAI API 05 - Events, Media, SSE, SOS, M2a Fall & M3 Fire (C/` | Cụm 4 — Events, S3 Media, SSE, SOS, M2a Fall & M3 Fire (`:8000`)                      | **Long** (Trần Nhất Long) | `API-Long`       |
| `CameraAI API 06 - Escalation, Notification Cloud, Telegram & Wel/` | Cụm 5 (tiếp quản từ Sỹ) — Escalation Rules, Notification Cloud, Telegram, M5 Wellness | **Nhân** (Trần Công Nhân) | `API-Nhan`       |

### Environment Templates (`environments/`)

- `CameraAI - Dev (Localhost) [TEMPLATE].environment.yaml`
- `CameraAI - Staging (AWS EC2) [TEMPLATE].environment.yaml`
- `CameraAI - Production (AWS EC2) [TEMPLATE].environment.yaml`

## 2. Quy tắc bảo mật (NFR-09)

- **KHÔNG BAO GIỜ** điền password, token, AWS key, Cognito ID/Domain thật, IP EC2 hoặc đường dẫn máy cá nhân vào `collections/**/*.yaml` hay `environments/*[TEMPLATE].environment.yaml`.
- Copy file template sang file cá nhân (đã được `.gitignore` & `tools/scripts/check-secrets.mjs` chặn commit):
  ```powershell
  Copy-Item "postman/environments/CameraAI - Staging (AWS EC2) [TEMPLATE].environment.yaml" `
    "postman/environments/CameraAI - Staging (AWS EC2).environment.yaml"
  ```
- Điền biến thật vào file `.environment.yaml` cá nhân (hoặc cột **Current Value** trong Postman, tuyệt đối không lưu ở **Initial Value**).
- Luôn chạy `pnpm check:secrets` trước khi push.

## 3. Chạy bằng Postman Desktop / Postman CLI

1. Trên **Windows**, bật hỗ trợ đường dẫn dài trong Git (do tên thư mục/file Postman v3 YAML có thể vượt 260 ký tự tính từ thư mục repo):
   ```powershell
   git config --global core.longpaths true
   ```
2. Mở repo trong **Postman Desktop** (chế độ Local View / v3 YAML sẽ tự nhận các thư mục trong `postman/collections/` và file trong `postman/environments/`).
3. Chọn environment cá nhân tương ứng (`CameraAI - Dev (Localhost)`, `CameraAI - Staging (AWS EC2)`, ...), điền biến xác thực cục bộ và chạy Collection Runner.
4. Nếu chạy CLI bằng **Postman CLI** (`postman`) hoặc cần **Newman**:
   - Với Postman CLI: chạy trực tiếp collection local với file environment cá nhân (đã gitignore).
   - Với Newman: export collection/environment từ Postman Desktop ra JSON tạm ở ngoài repo hoặc vào thư mục gitignored (`artifacts/newman/`).
