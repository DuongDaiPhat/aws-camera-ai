# CameraAI — Postman & Newman API Test Suite (Tầng 3)

Thư mục này chứa các Postman Collection **đã làm sạch secret** (tách theo cụm tính năng để nhiều thành viên sửa song song không conflict Git) và các file Environment template.

## 1. Cấu trúc & Phân quyền sở hữu file (Khóa cứng)

| File Collection                                                            | Cụm / Nội dung                                                                        | Người phụ trách           | Tab Google Sheet |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------- | ---------------- |
| `collections/00-health-smoke.postman_collection.json`                      | Cụm 1 — Health, Auth Config, Internal Smoke                                           | **ĐA** (Phạm Đức Anh)     | `API-DA`         |
| `collections/01-auth-household-cognito.postman_collection.json`            | Cụm 1 — Auth JWT, Household, Cognito OIDC/PKCE                                        | **ĐA** (Phạm Đức Anh)     | `API-DA`         |
| `collections/02-account-users-admin-rbac.postman_collection.json`          | Cụm 1 — Account Alert Delivery, Users, Admin, RBAC 403                                | **ĐA** (Phạm Đức Anh)     | `API-DA`         |
| `collections/03-cameras-zones-playback.postman_collection.json`            | Cụm 2 — Cameras, RTSP, Playback, Zones, MediaMTX                                      | **Nhân** (Trần Công Nhân) | `API-Nhan`       |
| `collections/04-known-faces-m1-ai.postman_collection.json`                 | Cụm 3 — Known Faces, M1 Face AI (`:8000`), Cloud Face Jobs                            | **Phát** (Dương Đại Phát) | `API-Phat`       |
| `collections/05-events-fall-fire-media.postman_collection.json`            | Cụm 4 — Events, S3 Media, SSE, SOS, M2a Fall & M3 Fire (`:8000`)                      | **Long** (Trần Nhất Long) | `API-Long`       |
| `collections/06-escalation-noti-telegram-wellness.postman_collection.json` | Cụm 5 (tiếp quản từ Sỹ) — Escalation Rules, Notification Cloud, Telegram, M5 Wellness | **Nhân** (Trần Công Nhân) | `API-Nhan`       |

## 2. Quy tắc bảo mật (NFR-09)

- **KHÔNG BAO GIỜ** điền password, token, AWS key, Cognito ID/Domain thật, IP EC2 hoặc đường dẫn máy cá nhân vào `collections/*.postman_collection.json` hay `environments/*.example.postman_environment.json`.
- Copy file mẫu sang file cá nhân (đã được `.gitignore` & `tools/scripts/check-secrets.mjs` chặn commit):
  ```powershell
  Copy-Item postman/environments/staging.example.postman_environment.json postman/environments/staging.postman_environment.json
  ```
- Điền biến thật vào file `staging.postman_environment.json` (hoặc cột **Current Value** trong Postman, tuyệt đối không lưu ở **Initial Value**).
- Luôn chạy `pnpm check:secrets` trước khi push.

## 3. Chạy bằng Newman CLI

```powershell
# Chạy 1 cụm với file environment local (đã gitignore)
npx newman run postman/collections/03-cameras-zones-playback.postman_collection.json `
  -e postman/environments/staging.postman_environment.json `
  --reporters cli,junit `
  --reporter-junit-export artifacts/newman/c2-report.xml

# Hoặc truyền secret tạm thời qua --env-var (không cần lưu file)
npx newman run postman/collections/00-health-smoke.postman_collection.json `
  -e postman/environments/staging.example.postman_environment.json `
  --env-var "orchestratorBaseUrl=https://<staging-host>/api/v1" `
  --env-var "internalToken=<secret>"
```
