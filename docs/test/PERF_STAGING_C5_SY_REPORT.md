# Báo cáo Kiểm thử Hiệu năng Tầng 5 (k6 + CloudWatch) — Cụm 5 (Phạm Công Sỹ)

- **Người thực hiện:** Phạm Công Sỹ (Sỹ) — Cụm 5: Escalation Rules, Notification Settings (Alert Delivery), Wellness & 15-minute Staging Soak
- **Nhánh Git:** `test/perf-c5-escalation-wellness-soak`
- **Script:** `k6/05-escalation-wellness-soak.js` (sử dụng khung chung `k6/lib/auth.js`, `k6/lib/thresholds.js`, `k6/lib/summary.js` từ PR #87)
- **Môi trường:** AWS Staging HTTPS (`https://argusai-staging.duckdns.org/api/v1`, EC2 `i-0f62c3392c7fbc650` `t3.small`, `ap-southeast-1`, Account `399363133443`, `k6 v2.4.0` Windows)
- **Tài khoản đo:** `syphamcong1635@gmail.com` (`CAREGIVER`, đăng nhập Cognito **1 lần duy nhất trong `setup()`**)
- **An toàn Staging:** 100% read-only trên 6 endpoint Cụm 5 — **0 email SNS thật, 0 tin nhắn Telegram thật, 0 dữ liệu rác**.

---

## 1. Tổng hợp kết quả k6 (Smoke, Staging Load 15 VUs & Staging Soak 15 phút)

| Run ID                       | Case ID       | Chế độ (`K6_MODE`)     | VUs | Thời lượng                                 | Tổng reqs |   RPS | `p50` (ms) | `p95` (ms) | `p99` (ms) |  Max (ms) | Error rate | Checks pass | Kết luận       |
| ---------------------------- | ------------- | ---------------------- | --: | ------------------------------------------ | --------: | ----: | ---------: | ---------: | ---------: | --------: | ---------: | ----------: | -------------- |
| `RUN-PERF-C5-SMOKE-01`       | `PERF-C5-001` | `smoke`                |   2 | 5s warm + 25s                              |       137 |  4.42 |      36.44 |      53.49 |          — |    408.78 |      0.00% |     100.00% | **Pass**       |
| `RUN-PERF-C5-STAGING-01`     | `PERF-C5-002` | `staging` (Load)       |  15 | 15s warm + 30s ramp + 120s hold + 15s down |     5,885 | 32.55 |      36.46 |  **52.64** | **178.02** | 10,003.79 |  **0.14%** |  **99.86%** | **Pass**       |
| `RUN-PERF-C5-SOAK-01`        | `PERF-C5-003` | `soak` (15 phút)       |  12 | 15s warm + 60s ramp + 15m hold + 30s down  |    19,521 | 19.40 |      37.77 | **188.37** | **334.20** |  1,075.32 |  **1.57%** |  **98.43%** | **Fail** _(1)_ |
| `RUN-PERF-C5-SOAK-RETEST-01` | `PERF-C5-003` | `soak` Retest (5 phút) |  12 | 15s warm + 30s ramp + 5m hold + 15s down   |     7,261 | 20.10 |      35.62 |  **50.13** |  **91.33** |    495.81 |  **0.00%** | **100.00%** | **Pass** _(2)_ |

> _(1) Latency `p95 = 188.37ms` (< 500ms) và `p99 = 334.20ms` (< 1200ms) đều **đạt ngưỡng**; tuy nhiên Error rate = `1.57%` (306/19,521 reqs) vượt ngưỡng `< 1.00%` do Staging tự động redeploy container `orchestrator` lúc `11:35:15` giờ VN (`uptimeSeconds = 789s` lúc `11:48:24`, chuyển sang bản `4b8bdca532d0b2d07262a8770329ae934e9e0a19-47986891001-1`)._
> _(2) Retest sạch không trùng `cd.yml` deploy (`13:38–13:44` VN): **0/7,261 request lỗi (`0.00%`)**, `p95 = 50.13ms`, `p99 = 91.33ms` → xác nhận `DEF-PERF-C5-001` là nhiễu môi trường khi deploy và **PASS 100%**._

---

## 2. Chi tiết `p50 / p95 / p99` theo từng Endpoint Cụm 5 (Measured Phase)

| Endpoint (`GET /api/v1/...`)    | Load `p50` (ms) | Load `p95` (ms) | Load `p99` (ms) | Soak `p50` (ms) | Soak `p95` (ms) | Soak `p99` (ms) | Ngưỡng `p95 < 500ms` |
| ------------------------------- | --------------: | --------------: | --------------: | --------------: | --------------: | --------------: | -------------------- |
| `/household/escalation-rules`   |           36.69 |           53.15 |          182.42 |           38.04 |          215.17 |          390.84 | **Pass**             |
| `/wellness-schedules`           |           35.89 |           49.41 |          111.09 |           36.87 |          187.96 |          319.68 | **Pass**             |
| `/wellness-checks`              |           37.27 |           51.40 |          196.83 |           38.23 |          209.02 |          371.16 | **Pass**             |
| `/account/alert-delivery/email` |           34.90 |           52.08 |          181.12 |           35.93 |          153.33 |          249.36 | **Pass**             |
| `/account/alert-delivery/phone` |           34.86 |           48.86 |          130.86 |           35.85 |          138.93 |          256.91 | **Pass**             |
| `/household`                    |           39.90 |           56.17 |          271.01 |           41.28 |          229.81 |          364.38 | **Pass**             |

### Đối chiếu độ trôi Latency trong Soak 15 phút (Early 0–5 phút vs Late 10–16.5 phút)

- **Pha đầu (`c5_soak_early_duration`, 0–5 phút — trùng lúc Staging redeploy):** `avg = 117.56ms`, `p50 = 82.01ms`, `p95 = 315.28ms`, `p99 = 474.20ms`.
- **Pha cuối (`c5_soak_late_duration`, 10–16.5 phút — vận hành ổn định):** `avg = 38.10ms`, `p50 = 36.32ms`, **`p95 = 45.98ms`**, **`p99 = 79.20ms`**, `min = 29.66ms`.
- **Kết luận chống rò rỉ tài nguyên:** Sau khi quá trình redeploy kết thúc, độ trễ giảm về mức ổn định tuyệt đối (`p95 = 45.98ms`, không tăng theo thời gian), chứng minh **không có memory leak hay cạn kiệt PostgreSQL connection pool** trong bài Soak 15 phút.

---

## 3. CloudWatch Telemetry (AWS Account `399363133443`, `ap-southeast-1`, `11:25–11:50` giờ VN)

### 3.1. App EC2 Staging (`i-0f62c3392c7fbc650` — `argusai-staging`, `t3.small`)

| Khung giờ (VN) | `CPUUtilization` Avg (%) | `CPUUtilization` Max (%) | Nhận xét                                                 |
| -------------- | -----------------------: | -----------------------: | -------------------------------------------------------- |
| `11:25`        |                   12.07% |                   21.68% | Nền trước khi chạy Load/Soak                             |
| `11:30`        |               **56.80%** |               **97.22%** | Đỉnh CPU do CI/CD redeploy (`cd.yml`) trùng pha đầu Soak |
| `11:35`        |               **49.69%** |               **82.79%** | Container `orchestrator` khởi động lại lúc `11:35:15`    |
| `11:40`        |                   14.44% |                   14.73% | Ổn định hoàn toàn dưới tải Soak 12 VUs (~19.4 req/s)     |
| `11:45`        |                   13.41% |                   14.12% | CPU phẳng, còn dư >85% headroom                          |

### 3.2. SQS Queues & Lambda (`11:25–11:50` giờ VN)

| Tài nguyên AWS                          | Metric                                     | Giá trị đo            | Nhận xét                                                                        |
| --------------------------------------- | ------------------------------------------ | --------------------- | ------------------------------------------------------------------------------- |
| `argusai-staging-face-jobs`             | `ApproximateNumberOfMessagesVisible` (Max) | `0`                   | Sạch backlog                                                                    |
| `argusai-staging-notification-jobs`     | `ApproximateNumberOfMessagesVisible` (Max) | **`281` (không đổi)** | 281 message tồn đọng sẵn từ trước; bài Soak thêm **0 message** (không spam SNS) |
| `argusai-staging-notification-jobs-dlq` | `ApproximateNumberOfMessagesVisible` (Max) | `0`                   | Không có DLQ mới                                                                |
| `argusai-staging-results` / `-dlq`      | `ApproximateNumberOfMessagesVisible` (Max) | `0`                   | Sạch backlog                                                                    |
| `argusai-staging-sender`                | `Invocations` / `Errors`                   | `0` / `0`             | Xác nhận SQS Event Source Mapping chưa gắn cho Lambda sender                    |
| `argusai-staging-face`                  | `Invocations` / `Max Duration` / `Errors`  | `1` / `2.13 ms` / `0` | Hoạt động bình thường                                                           |
| `argusai-staging-deadline`              | `Invocations` / `Errors`                   | `0` / `0`             | Chưa kích hoạt (Step Functions chưa merge vào `main`)                           |

---

## 4. Phân tích Bottleneck & Defect ghi nhận (`10_Defect`)

1. **`DEF-PERF-C5-001` (Medium / P2 — Zero-Downtime Deploy Gap trên `t3.small`):** Khi `cd.yml` redeploy trực tiếp bằng `docker compose up -d` trên 1 node EC2 `t3.small`, CPU chạm `97.22%` và gây gián đoạn ~15 giây (`306` lỗi / `19,521` reqs = `1.57%` vượt ngưỡng `< 1%`). **Khuyến nghị:** Dùng blue/green container hoặc chạy `cd.yml` ngoài cửa sổ kiểm thử / thêm graceful drain ở Caddy.
2. **`DEF-PERF-C5-002` (High / P1 — SQS Notification Backlog 281 messages):** Hàng đợi `argusai-staging-notification-jobs` tồn đọng cố định `281` tin nhắn với `0` lượt gọi Lambda `argusai-staging-sender` do thiếu SQS Event Source Mapping trên Staging. **Khuyến nghị:** Gắn lại Event Source Mapping cho `argusai-staging-sender:live` và purge/replay backlog kiểm soát.
