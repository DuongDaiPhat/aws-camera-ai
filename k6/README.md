# k6 Performance Test Framework — Tầng 5 (Staging có kiểm soát + Stress/Edge Local)

Khung dùng chung cho cả 5 thành viên viết song song 5 kịch bản k6 và **chạy tuần tự từng slot 15 phút trên Staging** (`https://argusai-staging.duckdns.org/api/v1`) để không làm nhiễu số đo của nhau.

## 1. Cấu trúc thư mục

```text
k6/
├── .env.example                    # Mẫu biến môi trường (KHÔNG commit .env thật)
├── README.md                       # Hướng dẫn cài đặt, slot Staging & CloudWatch
├── lib/
│   ├── auth.js                     # setupAuth() gọi POST /auth/cognito-token 1 lần trong setup()
│   ├── thresholds.js               # Ngưỡng chuẩn (http_req_failed < 0.01, p(95) < 500ms) & stages
│   └── summary.js                  # createSummaryHandler() xuất bảng p50/p95/p99/RPS sạch token
├── 01-auth-household-perf.js       # ĐA (Cụm 1)
├── 02-camera-playback-perf.js      # Nhân (Cụm 2)
├── 03-face-edge-ai-perf.js         # Phát (Cụm 3)
├── 04-events-media-sse-perf.js     # Long (Cụm 4)
└── 05-escalation-wellness-soak.js  # Sỹ (Cụm 5)
```

## 2. Quy tắc vận hành bắt buộc trên Staging

1. **Khung giờ EC2 FinOps (giờ VN):** `EventBridge Scheduler` tự tắt EC2 lúc `01:00` và bật lại lúc `07:00` — chỉ chạy Staging trong khung **`07:05 – 00:50`**.
2. **Chạy TUẦN TỰ theo slot 15 phút trên Staging:** Không chạy 2 script k6 đồng thời lên cùng EC2 Staging `t3.small` (2 vCPU, 2 GB RAM).
3. **Tách Stress / Argon2id / Edge AI về Local (hoặc Edge riêng):**
   - Không chạy Argon2id login burst hay Stress 50–100 VUs trực tiếp lên Staging dùng chung.
   - Không spam email SNS thật hoặc gửi thông báo Telegram thật trong bài Load/Soak.
4. **Không login lặp trong VU loop:** Luôn dùng `setupAuth()` từ `k6/lib/auth.js` để lấy token **1 lần duy nhất** trong `setup()`.
5. **Xuất kết quả raw/summary vào `artifacts/perf/`** (đã gitignore, tuyệt đối không commit token).

## 3. Chạy nhanh (Windows PowerShell)

```powershell
# Cài k6 nếu chưa có (chọn 1 trong 2)
winget install Grafana.k6 --source winget
# hoặc: choco install k6

# Nạp biến môi trường (tuyệt đối không commit credentials)
$env:BASE_URL = "https://argusai-staging.duckdns.org/api/v1"
$env:K6_MODE = "smoke" # smoke -> staging -> soak
$env:K6_CAREGIVER_EMAIL = "<email>"
$env:K6_CAREGIVER_PASSWORD = "<password>"
$env:K6_ADMIN_EMAIL = "<admin-email>"
$env:K6_ADMIN_PASSWORD = "<admin-password>"
$env:K6_SUMMARY_OUT = "artifacts/perf/01-auth-summary.json"

New-Item -ItemType Directory -Force -Path artifacts/perf | Out-Null
k6 run k6/01-auth-household-perf.js
```

## 4. Lấy CloudWatch Telemetry đối chiếu điểm nghẽn (Account `399363133443`, `ap-southeast-1`)

```powershell
$start = (Get-Date).ToUniversalTime().AddMinutes(-20).ToString("yyyy-MM-ddTHH:mm:ssZ")
$end   = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")

# Kiểm tra SQS backlog (thay tên queue thực tế nếu cần)
aws sqs list-queues --profile new-aws --region ap-southeast-1 --queue-name-prefix argusai-staging

# Kiểm tra Lambda duration & errors
aws cloudwatch get-metric-statistics --profile new-aws --region ap-southeast-1 `
  --namespace AWS/Lambda --metric-name Duration `
  --dimensions Name=FunctionName,Value=argusai-staging-sender `
  --start-time $start --end-time $end --period 60 --statistics Average Maximum
```
