# Báo cáo Kiểm thử Hiệu năng AWS Staging — Toàn bộ 12 kịch bản & AWS Telemetry (2026-12-05)

## 1. Thông tin hạ tầng thực tế xác minh từ AWS CLI (`Account 399363133443`, `ap-southeast-1`)

| Trường                                           | Giá trị thực tế (đã xác minh trực tiếp qua AWS CLI / SSM)                                                                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **EC2 App Staging (`argusai-staging`)**          | `i-0f62c3392c7fbc650` — **`t3.small`** (**2 vCPU, 1.9 GiB RAM**, `172.31.40.141`, Ubuntu 24.04), chạy Docker: `caddy`, `web`, `orchestrator`, `postgres:16`, `redis:7`                         |
| **EC2 Edge AI Staging (`argusai-staging-edge`)** | `i-06db3145c0a19ed98` — **`m7i-flex.large`** (**2 vCPU, 7.6 GiB RAM**, `172.31.42.169`), chạy Docker: `frigate:0.18`, `ai-service` (port 8000), `mosquitto:2` (port 1883), `mediamtx`, `caddy` |
| **Commit SHA & Release ID**                      | `a80570cd066fe034002e82507df4900aabb34554` / `a80570cd066fe034002e82507df4900aabb34554-46696126811-2`                                                                                          |
| **Người chạy & Phụ trách**                       | Trần Công Nhân (11 kịch bản HTTPS/SSE/Admin/VPC Internal/Edge AI + AWS Telemetry) & Dương Đại Phát (`PERF-PIPE-001` VPC MQTT/SSE + AWS SQS)                                                    |
| **Người duyệt ngưỡng**                           | Dương Đại Phát                                                                                                                                                                                 |
| **Phạm vi bảo vệ Production**                    | Tuyệt đối chỉ chạy trên `argusai-staging` & `argusai-staging-edge`; **không đụng `argusai-production`**                                                                                        |
| **Bộ Run ID**                                    | `RUN-PERF-STAGING-01` (`00:16`), `RUN-PERF-STAGING-02` (`07:47`), `RUN-PERF-STAGING-03` (`08:50`–`10:49`), `RUN-PERF-STAGING-04` (`14:03`–`14:05`, VPC Internal & Edge AI qua SSM)             |
| **Thư mục minh chứng Summary JSON**              | `docs/test/PERF_STAGING_2026-12-05/k6-summary-*.json` (14 file JSON + `aws-cloudwatch-telemetry-staging.json`, không chứa secret/token)                                                        |

---

## 2. Bảng tổng hợp kết quả đo thật của toàn bộ 12 kịch bản trên AWS Staging

| Case ID                      | Loại test                        | Tải & vị trí chạy                      |               `p95` đo được |  Ngưỡng `p95` | Throughput (pha đo / tổng)   |                              Error rate |       Checks pass | Kết luận                                        | File minh chứng JSON                   |
| ---------------------------- | -------------------------------- | -------------------------------------- | --------------------------: | ------------: | ---------------------------- | --------------------------------------: | ----------------: | ----------------------------------------------- | -------------------------------------- |
| **`PERF-API-001`** _(3 lần)_ | Load (`GET /events`)             | 20 VUs, 120s hold (Internet HTTPS)     |      **254.89 – 282.25 ms** |   `<= 500 ms` | **37.41 – 38.80 req/s**      |                               **0.00%** | `39,922 / 39,922` | **Pass**                                        | `k6-summary-api-staging*.json`         |
| **`PERF-WEB-001`**           | Load (Web SSR + Proxy)           | 25 VUs, 60s hold (Internet HTTPS)      |                **65.64 ms** |   `<= 500 ms` | **62.39 req/s** (`64.11`)    |                               **0.00%** |   `9,188 / 9,188` | **Pass**                                        | `k6-summary-web-staging.json`          |
| **`PERF-DASH-001`**          | Load (**24/24** API `CAREGIVER`) | 20 VUs, 90s hold (Internet HTTPS)      |               **198.69 ms** |   `<= 600 ms` | **40.67 req/s** (`42.07`)    |                               **0.00%** |   `5,568 / 5,568` | **Pass**                                        | `k6-summary-dashboard-staging.json`    |
| **`PERF-PLAYBACK-001`**      | Load (Playback & S3 Media)       | 15 VUs, 60s hold (Internet HTTPS)      |               **114.61 ms** |   `<= 800 ms` | **29.83 req/s** (`30.73`)    |                               **0.00%** |   `3,003 / 3,003` | **Pass**                                        | `k6-summary-playback-staging.json`     |
| **`PERF-AUTH-001`**          | Load (Cognito/RBAC/BVA)          | 15 VUs, 45s hold (Internet HTTPS)      |                **68.28 ms** |   `<= 500 ms` | **35.78 req/s** (`37.05`)    |                  **0.00%** (`0` mã 5xx) |   `2,886 / 2,886` | **Pass**                                        | `k6-summary-auth-staging.json`         |
| **`PERF-SSE-001`**           | Concurrency (Real-time SSE)      | 30 streams đồng thời, 20s (HTTPS)      | **197.40 ms** _(handshake)_ | `<= 1,000 ms` | `30/30` kết nối ổn định      |                 **0.00%** (`0` rớt sớm) |         `30 / 30` | **Pass**                                        | `k6-summary-sse-staging.json`          |
| **`PERF-SPIKE-001`**         | Spike & Recovery                 | `5 → 60 VUs` trong 5s → `5 VUs`        |               **957.22 ms** | `<= 1,200 ms` | **36.37 req/s** (`36.39`)    |                               **0.00%** |   `2,936 / 2,936` | **Pass**                                        | `k6-summary-spike-staging.json`        |
| **`PERF-API-002`**           | Stress (Tìm ngưỡng bão hòa)      | Bậc `20 → 40 → 60 → 80 VUs`            |      **1,560 ms** (`1.56s`) | `<= 1,500 ms` | **43.41 req/s** (`389 MB`)   |              **0.00%** (`0` mã 429/5xx) | `16,110 / 16,110` | **Chạm ngưỡng CPU 94.5% (`Fail` có kiểm soát)** | `k6-summary-stress-staging.json`       |
| **`PERF-ADMIN-001`**         | Load (**7/7** API `ADMIN`)       | 15 VUs, 60s hold (Internet HTTPS)      |               **182.06 ms** |   `<= 600 ms` | **28.31 req/s** (`29.22`)    |                               **0.00%** |   `2,728 / 2,728` | **Pass**                                        | `k6-summary-admin-staging.json`        |
| **`PERF-PIPE-001`**          | Pipeline E2E (MQTT→SSE+SQS)      | 25 events/s, 60s hold (VPC Staging)    |    **0.0921 s** _(92.1 ms)_ |    `<= 3.0 s` | **21.82 events/s** (`SQS=0`) |                               **0.00%** |   `1,964 / 1,964` | **Pass**                                        | `k6-summary-pipe-staging.json`         |
| **`PERF-EDGE-AI-001`**       | Load Edge AI (M3+M2a+M1)         | 2/3/2 fps × 25s (VPC `m7i-flex.large`) |               **434.80 ms** | `<= 2,000 ms` | **2.21 frames/s**            |                               **0.00%** |       `178 / 178` | **Pass**                                        | `k6-summary-edge-ai-staging.json`      |
| **`PERF-INTERNAL-001`**      | Load Internal & Intra-VPC        | 15 VUs, 45s hold (VPC `t3.small`)      |               **122.25 ms** |   `<= 500 ms` | **39.41 req/s** (`41.02`)    | **5.58%** (`155` lỗi `/internal/smoke`) |   `2,618 / 2,773` | **Fail — phát hiện lỗi thật `BUG-02`**          | `k6-summary-internal-vpc-staging.json` |

> **Tổng khối lượng kiểm thử thật trên AWS Staging:** hơn **56,000+ HTTP requests, sự kiện MQTT/SSE và lượt suy luận AI**, **0 lỗi `5xx` trên toàn bộ API người dùng**, tìm ra **đúng điểm bão hòa CPU 94.51% ở 80 VUs** và phát hiện **1 lỗi concurrency thật trong code (`BUG-02`)**!

---

## 3. Phân tích chuyên sâu & AWS CloudWatch Telemetry

### 3.1. Đối chiếu CloudWatch CPU (`argusai-staging` — `t3.small`) với từng kịch bản

- **Idle baseline (`09:30–10:30`):** CPU `6.3% – 6.7%`, RAM ~`806 MiB / 1.9 GiB`.
- **`PERF-API-001` (`20 VUs`, `08:50`):** CPU Avg `44.92%`, Peak `85.81%`, `p95 = 254.89–282.25 ms`, `0%` lỗi.
- **`PERF-WEB` / `DASH` / `PLAYBACK` / `AUTH` / `SSE` (`08:55–09:00`):** CPU Avg `17.3% – 26.5%`, Peak `39.55%`, tất cả `p95 < 200 ms`, `0%` lỗi.
- **`PERF-SPIKE-001` (60 VUs) + `PERF-API-002` (Stress 80 VUs, `09:05`):** CPU Avg `64.34%`, **Peak `94.51%`** → **đây là nguyên nhân gốc** khiến `p95` của `GET /events` (~46.5 KB/response, tải `389 MB`) vượt nhẹ mốc `1.50s` lên `1.56s` tại 80 VUs dù vẫn đạt `0.00%` lỗi (`0` mã `429/5xx`).
- **`PERF-PIPE-001` (`10:45–10:50`, `25 events/s`):** `argusai-staging` CPU Peak chỉ `37.31%`, `p95 đầu-cuối = 0.0921 s`, `1,964/1,964` sự kiện qua SSE, AWS SQS backlog = `0` (`109` mẫu).

### 3.2. Hiệu năng 3 model AI thật trên `argusai-staging-edge` (`PERF-EDGE-AI-001`, `m7i-flex.large`)

Chạy trực tiếp `grafana/k6` trên `i-06db3145c0a19ed98` (khi `frigate:0.18` vẫn đang hoạt động song song ở `25–26%` CPU):

- **M2a Pose/Fall (`POST /pose/fall`, 3 req/s × 25s):** `p95 = 48.82 ms` (`avg = 23.57 ms`, `max = 53.51 ms`)
- **M3 Fire/Smoke (`POST /fire/detect`, 2 req/s × 25s):** `p95 = 117.78 ms` (`avg = 77.62 ms`, `max = 142.05 ms`)
- **M1 Face Quality + Embedding (`POST /face/assess`, 2 req/s × 25s, ảnh mặt thật):** `p95 = 463.34 ms` (`avg = 404.13 ms`, `max = 521.41 ms`)
- **Tài nguyên `argusai-edge-ai-service-1` (`docker stats`):** CPU `35.73% → 47.42%`, RAM `671.4 MiB → 802.1 MiB` (`10.31%` / 7.59 GiB), CloudWatch Edge CPU trung bình `41.25%` (Peak `44.46%`). **178/178 checks pass (`0.00%` lỗi).**

### 3.3. Tách độ trễ Intra-VPC vs WAN Internet & Phát hiện lỗi thật **`BUG-02`** (`PERF-INTERNAL-001`)

Chạy trực tiếp `grafana/k6` trong cùng container network với `camerai-staging-orchestrator-1`:

- **`GET /api/v1/health` (Intra-VPC):** `p95 = 12.67 ms` (`med = 1.82 ms`, `100%` pass) so với `p95 = 58.50 ms` từ Internet Việt Nam → chứng minh độ trễ mạng WAN Việt Nam ↔ AWS Singapore + TLS là **`~45–55 ms`**.
- **`GET /api/v1/auth/config` (Intra-VPC):** `p95 = 15.74 ms` (`100%` pass).
- **`GET /api/v1/internal/fire/health` (Orchestrator → Staging Edge AI):** `p95 = 45.85 ms` (`100%` pass).
- **Phát hiện lỗi concurrency thật — `BUG-02` trên `GET /api/v1/internal/smoke` (`442` pass / `155` fail trong pha đo, tổng `157` lỗi `HTTP 503`):**
  - **Bằng chứng log thật trên `camerai-staging-orchestrator-1`:** xuất hiện chính xác **`157`** dòng `WARN [SmokeService] Smoke check failed for storage: AccessDenied` (khớp 1-1 với `157` request fail trong k6).
  - **Nguyên nhân gốc trong [smoke.service.ts](../../../apps/orchestrator/src/health/smoke.service.ts#L28-L127):** `SmokeService.checkStorage()` dùng chung một S3 key tĩnh `SMOKE_OBJECT_KEY = '_smoke/orchestrator-smoke.txt'` để upload → download → delete. Khi nhiều request `/internal/smoke` chạy đồng thời, Request A xóa key đúng lúc Request B chuẩn bị download; vì IAM role tối thiểu không cấp `s3:ListBucket`, AWS S3 trả `403 AccessDenied` thay vì `404 NoSuchKey` → endpoint trả `503`.
  - **Khuyến nghị sửa:** Đổi thành key duy nhất cho mỗi request `_smoke/orchestrator-smoke-${randomUUID()}.txt` để loại bỏ hoàn toàn race condition.

### 3.4. Ghi nhận vận hành AWS SQS Staging

- `argusai-staging-face-jobs`: `0` visible (DLQ `0`).
- `argusai-staging-results`: `0` visible (DLQ `0`).
- `argusai-staging-notification-jobs`: tồn `52` message visible (DLQ `0`) do Lambda `argusai-staging-sender` hiện chưa gắn Event Source Mapping trên Staging (khuyến nghị kiểm tra cấu hình trigger SQS cho Staging nếu cần gửi notification tự động qua Lambda).

---

## 4. Gợi ý trả lời câu hỏi bảo vệ ("p95 khác trung bình thế nào?")

- Trên `PERF-API-001` (`20 VUs`): `avg = 158.66 ms` nhưng **`p95 = 254.89 ms`** (95% người dùng nhận phản hồi trong ≤ 255 ms, 5% chậm hơn tới `940 ms`).
- Rõ rệt hơn ở `PERF-API-002` (`80 VUs`): `avg = 819 ms` (nhìn qua tưởng vẫn dưới 1 giây), nhưng **`p95 = 1,560 ms`** — phản ánh đúng thực tế `t3.small` đã chạm đỉnh CPU **`94.51%`** và 5% người dùng bị trễ trên 1.5 giây. Vì vậy luôn nghiệm thu theo **`p95`** thay vì trung bình.
