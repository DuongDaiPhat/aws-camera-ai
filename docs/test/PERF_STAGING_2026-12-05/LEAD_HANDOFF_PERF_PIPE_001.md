# Hướng dẫn bàn giao Lead (Dương Đại Phát) — Chạy `PERF-PIPE-001` trên AWS Staging

## 1. Mục tiêu

Hoàn tất nốt **1/10 test case hiệu năng còn lại (`PERF-PIPE-001`)** trong `docs/test/BAO_BTL_KIEM_THU_PERFORMANCE.xlsx` (9/10 case HTTP/Web/SSE/Admin/Spike/Stress trên AWS Staging đã chạy thật xong bởi **Trần Công Nhân**).

Script [tests/k6/pipeline-stress.mjs](../../../tests/k6/pipeline-stress.mjs) dùng **Node.js >= 18 thuần (không cần `npm install`)** để:

1. Kết nối tới Mosquitto MQTT trong VPC Staging và publish sự kiện `FrigateEventMessageDto` (`label=person`, `priority=P3` — **không bắn Telegram khẩn cấp P1**).
2. Mở kênh **SSE thật** (`GET /api/v1/events/stream?token=...`) đo thời gian **đầu-cuối** từ lúc publish MQTT → Orchestrator lưu PostgreSQL → bắn cảnh báo tới client SSE.
3. Lấy mẫu **AWS SQS Backlog** mỗi giây bằng `aws sqs get-queue-attributes`.
4. Xuất file JSON minh chứng sạch (không chứa token/mật khẩu) với đủ 4 chỉ số cho sheet `09_Hieu_nang`.

---

## 2. Lệnh chạy trên EC2 Staging (qua AWS SSM)

### Bước 1: Kiểm tra nhanh (`smoke`, ~20 giây, 5 events/s)

```bash
BASE_URL="https://argusai-staging.duckdns.org/api/v1" \
MQTT_URL="mqtt://127.0.0.1:1883" \
PERF_ACCESS_TOKEN="<COGNITO_ACCESS_TOKEN>" \
SQS_QUEUE_URLS="<SQS_QUEUE_URL_1>,<SQS_QUEUE_URL_2>" \
AWS_REGION="ap-southeast-1" \
PERF_MODE="smoke" \
node tests/k6/pipeline-stress.mjs
```

_(Nếu Mosquitto trên Staging có username/password, bổ sung thêm `MQTT_USERNAME="..." MQTT_PASSWORD="..."`.)_

### Bước 2: Chạy tải chính thức (`staging`, 25 events/s, 15s warm-up + 30s ramp-up + 60s hold)

```bash
BASE_URL="https://argusai-staging.duckdns.org/api/v1" \
MQTT_URL="mqtt://127.0.0.1:1883" \
PERF_ACCESS_TOKEN="<COGNITO_ACCESS_TOKEN>" \
SQS_QUEUE_URLS="<SQS_QUEUE_URL_1>,<SQS_QUEUE_URL_2>" \
AWS_REGION="ap-southeast-1" \
PERF_MODE="staging" \
TARGET_EPS=25 \
HOLD_SECONDS=60 \
SUMMARY_PATH="artifacts/perf/k6-summary-pipe-staging.json" \
node tests/k6/pipeline-stress.mjs
```

_(Nếu muốn chạy 10 phút giống mẫu cũ: đổi `HOLD_SECONDS=600`.)_

### Bước 3: Dọn dữ liệu test tổng hợp sau khi chạy

Script sẽ tự in sẵn đúng 1 dòng SQL ở cuối màn hình (chỉ xóa đúng các sự kiện `perf-pipe-<runTag>-*` vừa sinh ra, không đụng dữ liệu thật):

```sql
DELETE FROM events WHERE dedup_key LIKE 'frigate:%:perf-pipe-<runTag>-%';
```

---

## 3. Gửi lại cho Trần Công Nhân để cập nhật Excel & Report

Chỉ cần gửi lại file **`artifacts/perf/k6-summary-pipe-staging.json`** (không chứa token/secret), trong đó đã có sẵn 4 con số:

1. **`p95 đầu-cuối (s)`** (`metrics.e2eLatencySeconds.p95`, ngưỡng `<= 3.0 s`)
2. **`Throughput (events/s)`** (`metrics.throughputEventsPerSec`, ngưỡng `>= 20 events/s`)
3. **`Error rate (%)`** (`metrics.errorRate`, ngưỡng `<= 0.01`)
4. **`Backlog lớn nhất (messages)`** (`metrics.maxBacklogMessages`, ngưỡng `<= 50`)
