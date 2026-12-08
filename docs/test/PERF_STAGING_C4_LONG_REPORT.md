# Báo cáo Kiểm thử Hiệu năng Tầng 5 (Gate 5 — k6 & SSE) — Cụm 4 (Trần Nhất Long)

Ngày kiểm chứng: `08/12/2026`  
Nhánh làm việc: `test/perf-c4-events-media-sse` (commit: `4b8bdca532d0b2d07262a8770329ae934e9e0a19`)  
Môi trường Staging: `https://argusai-staging.duckdns.org/api/v1` (release `4b8bdca532d0b2d07262a8770329ae934e9e0a19-47986891001-1`, AWS `ap-southeast-1`)  
Môi trường Local Edge AI: `http://127.0.0.1:8000` (`services/ai-service` `uvicorn`, Windows 12 logical cores)  
Công cụ chạy: Grafana `k6 v2.4.0` (`windows/amd64`) & Node.js native SSE runner (`k6/04-sse-concurrency.mjs`)

---

## 1. Phạm vi tệp & Khóa phạm vi (Scope Lock)

Toàn bộ kịch bản kiểm thử hiệu năng Cụm 4 (Events, S3 Presigned Media, Real-Time SSE & Edge AI Fall/Fire) được cài đặt độc lập tại:

| Thành phần             | Đường dẫn                                  | Vai trò                                                                                                             |
| ---------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Kịch bản k6 REST + AI  | `k6/04-events-media-sse-perf.js`           | `PERF-C4-001`..`003` (Staging REST + S3 `Range`), `PERF-C4-005`..`006` (Local/Edge AI `/pose/fall`, `/fire/detect`) |
| Trình đo SSE đồng thời | `k6/04-sse-concurrency.mjs`                | `PERF-C4-004`: giữ `10 -> 25` kết nối SSE dài hạn trong `45s` sau warm-up `5s`, đo TTFB & drop rate                 |
| Báo cáo thực thi       | `docs/test/PERF_STAGING_C4_LONG_REPORT.md` | Tổng hợp smoke, `RUN-PERF-C4-STAGING-01`, `RUN-PERF-C4-LOCAL-01`, telemetry & phân tích nút cổ chai                 |

Không có tệp nào trong `k6/lib/*`, `apps/**`, `services/**` hay kịch bản của thành viên khác bị chỉnh sửa. Mọi bí mật/token đều đọc qua biến môi trường và không xuất hiện trong JSON đầu ra (`artifacts/perf/*.json`).

---

## 2. Kiểm tra Smoke trước khi đo chính thức

Trước khi chạy tải chính thức, `K6_MODE=smoke` được xác minh trên cả Staging và Local Edge AI:

- **Staging REST + S3 Smoke** (`artifacts/perf/04-smoke-rest.json`): `305` tổng request (`9.92 req/s`), `217` request pha đo (`25s`, `8.68 RPS`), `http_req_failed=0.00%`, `checks=100.00%`, `p50=58.95ms`, `p95=107.18ms`, `p99=329.37ms`.
- **Staging SSE Smoke** (`artifacts/perf/04-smoke-sse.json`): `5/5` kết nối thành công (`100.00%`), `0` rớt kết nối, TTFB `p50=96.38ms`, `p95=103.36ms`, `p99=103.36ms`.
- **Local Edge AI Smoke** (`artifacts/perf/04-smoke-ai.json`): ở lượt smoke AI đầu tiên với khoảng nghỉ `0s` giữa warm-up và measured, `fire_detect` ghi nhận `19` lần `PROVIDER_UNAVAILABLE` (`fire_detect_inference_ok=90.05% < 95%`) do request cuối của `fire_warmup` giữ slot `FIRE_MAX_CONCURRENT_REQUESTS=1` (`blocking=False`) sang đầu `fire_measured`. Sau khi thêm khoảng xả `1s` (`cursorSec += aiWarmupSec + 1`) và `gracefulStop: '2s'` trong `k6/04-events-media-sse-perf.js`, lượt re-smoke đạt **100.00%** (`768` reqs, `pose_fall` `339` reqs / `33.90 FPS` / `p95=31.48ms`, `fire_detect` `173` reqs / `17.30 FPS` / `p95=62.12ms`, `0` busy rejections).

---

## 3. Kết quả Staging (`RUN-PERF-C4-STAGING-01`)

### 3.1. Staging REST + S3 Presigned Media (`15 -> 20` VUs)

- **Cửa sổ đo**: `2026-12-08T04:36:59Z -> 04:39:50Z` (`11:36:59 -> 11:39:50 +07:00`, tổng `171s` gồm `15s` warm-up @ `3` VUs + `155s` pha đo `15 -> 20` VUs + drain)
- **Tệp kết quả**: `artifacts/perf/04-staging-rest.json` (`K6_MODE=staging`, `K6_VERIFY_S3_RANGE=true`)
- **Tổng phiên**: `7,904` requests, `46.23 req/s` (bao gồm warm-up & S3 Range), `vusMax=20`, `http_req_failed=0.00%`, `checks=100.00%`, `avg=110.46ms`, `p50=78.22ms`, `p90=200.82ms`, `p95=265.33ms`, `p99=499.27ms`, `max=1390.81ms`.
- **Pha đo Orchestrator REST**: `6,228` requests trong `155s` (`40.18 RPS`), `rest_measured_fail_rate=0.00%`.

| Case ID       | Endpoint / Nhóm đo                           | Requests |   RPS | `avg` (ms) | `p50` (ms) | `p90` (ms) | `p95` (ms) | `p99` (ms) | `max` (ms) | `http_req_failed` | SLO `p95 < 500ms` |
| ------------- | -------------------------------------------- | -------: | ----: | ---------: | ---------: | ---------: | ---------: | ---------: | ---------: | ----------------: | ----------------- |
| `PERF-C4-001` | `GET /api/v1/events?pageSize=20`             |    3,108 | 20.05 |     151.24 |     115.74 |     267.34 |     331.58 |     729.72 |   1,390.81 |             0.00% | **Pass**          |
| `PERF-C4-002` | `GET /api/v1/events/stats?windowHours=24`    |    1,609 | 10.38 |     119.01 |     102.45 |     178.13 |     206.64 |     469.13 |     907.56 |             0.00% | **Pass**          |
| `PERF-C4-003` | `GET /api/v1/events/:eventId/media`          |    1,511 |  9.75 |      74.17 |      59.76 |     113.50 |     145.47 |     345.51 |     850.01 |             0.00% | **Pass**          |
| `PERF-C4-003` | S3 Presigned `Range: bytes=0-511` (sub-step) |    1,511 |  9.75 |      56.87 |      55.41 |      65.64 |      70.76 |      89.77 |     212.77 |             0.00% | **Pass**          |

### 3.2. Staging SSE Concurrent Connections (`10 -> 25` streams)

- **Cửa sổ đo**: `2026-12-08T04:39:50Z -> 04:40:42Z` (`11:39:50 -> 11:40:42 +07:00`, `5.01s` warm-up @ `2` streams + `45.01s` pha đo: `15s` @ `10` streams -> `30s` @ `25` streams)
- **Tệp kết quả**: `artifacts/perf/04-staging-sse.json` (`GET /api/v1/events/stream?token=[REDACTED]`)

| Case ID       | Chỉ số SSE (`10 -> 25` kết nối đồng thời) |                          Giá trị đo | Ngưỡng SLO       | Kết luận |
| ------------- | ----------------------------------------- | ----------------------------------: | ---------------- | -------- |
| `PERF-C4-004` | Tỷ lệ kết nối thành công (`25/25`)        |                             100.00% | `>= 99.00%`      | **Pass** |
| `PERF-C4-004` | Số stream hoạt động cực đại               |                                  25 | `>= 25`          | **Pass** |
| `PERF-C4-004` | Rớt kết nối bất thường (`unexpectedDrop`) |                           0 (0.00%) | `0` (`<= 1.00%`) | **Pass** |
| `PERF-C4-004` | TTFB `avg / min / p50` (ms)               |          `111.29 / 101.01 / 109.91` | —                | —        |
| `PERF-C4-004` | TTFB `p90 / p95 / p99 / max` (ms)         | `122.93 / 124.67 / 124.94 / 124.94` | `p95 <= 500ms`   | **Pass** |
| `PERF-C4-004` | Thời lượng giữ kết nối `avg / max` (s)    |                     `35.88 / 44.91` | `30–45s`         | **Pass** |

### 3.3. Trạng thái Telemetry CloudWatch (AWS Staging)

- **Không khả dụng trên máy runner**: `~/.aws/{config,credentials}` không tồn tại (`--profile new-aws` không tìm thấy), và khóa AWS trong `.env` gốc trả lỗi `InvalidClientTokenId` khi gọi `sts get-caller-identity`. Do đó không thu thập được chỉ số CloudWatch EC2 CPU/RAM/Network hoặc SQS trong cửa sổ `04:36:59Z -> 04:40:42Z`.

---

## 4. Kết quả Local Edge AI (`RUN-PERF-C4-LOCAL-01`)

- **Cửa sổ đo**: `2026-12-08T04:41:33Z -> 04:42:48Z` (`11:41:33 -> 11:42:48 +07:00`, tổng `75s`: warm-up `5s` + xả `1s` + đo `30s` cho mỗi model)
- **Tệp kết quả**: `artifacts/perf/04-local-ai-edge.json` & `artifacts/perf/04-local-ai-telemetry.json`
- **Tổng phiên**: `1,928` requests (`26.04 req/s`, `vusMax=4`), `http_req_failed=0.00%`, `checks=100.00%`, `avg=51.80ms`, `p50=51.08ms`, `p90=59.85ms`, `p95=62.90ms`, `p99=73.57ms`, `max=91.18ms`.

| Case ID       | Endpoint (`:8000`)  | VUs | Thời gian đo | Requests | Throughput (FPS) | `inferenceOkRate` | `providerBusy` | `avg` (ms) | `p50` (ms) | `p90` (ms) | `p95` (ms) | `p99` (ms) | `max` (ms) | Kết luận |
| ------------- | ------------------- | --: | -----------: | -------: | ---------------: | ----------------: | -------------: | ---------: | ---------: | ---------: | ---------: | ---------: | ---------: | -------- |
| `PERF-C4-005` | `POST /pose/fall`   |   2 |          30s |    1,175 |        **39.17** |           100.00% |              0 |      50.97 |      50.66 |      52.27 |      53.48 |      58.60 |      69.91 | **Pass** |
| `PERF-C4-006` | `POST /fire/detect` |   1 |          30s |      500 |        **16.67** |           100.00% |              0 |      59.88 |      58.66 |      64.55 |      68.55 |      77.26 |      88.59 | **Pass** |

### Telemetry tiến trình Local `uvicorn` (PID `12376`, 12 logical cores)

- **Toàn phiên** (`artifacts/perf/04-local-ai-telemetry.json`): `CPU% avg=12.5%`, `max=17.0%`, `WorkingSet avg=433.6 MB`, `max=436.6 MB`, `PrivateMem max=821.8 MB`.
- **Theo pha**:
  - Pha `pose_fall`: CPU `~9.8–10.3%` (~`1.2` cores), WorkingSet `428.9–431.9 MB`.
  - Pha `fire_detect`: CPU `~16.5–17.0%` (~`2.0` cores, giới hạn bởi `FIRE_CPU_THREADS=2` / `FIRE_MAX_CONCURRENT_REQUESTS=1`), WorkingSet `431.9–436.6 MB`.

---

## 5. Phân tích Nút cổ chai & Nguyên nhân gốc (Root-Cause Bottleneck Analysis)

Cả 6 kịch bản `PERF-C4-001`..`006` đều đạt **0.00% lỗi** và vượt toàn bộ ngưỡng SLO nên không phát sinh defect mới trên `10_Defect`. Dựa trên mã nguồn thực tế và phân bố độ trễ quan sát được, các điểm giới hạn cần lưu ý gồm:

1. **`GET /api/v1/events?pageSize=20` có đuôi trễ cao nhất trong nhóm REST (`p95=331.58ms`, `p99=729.72ms`, `max=1,390.81ms`)**: mỗi request thực hiện 2 truy vấn PostgreSQL (`COUNT(*)` và `SELECT` kết hợp `LATERAL` trên `event_media`) rồi ký URL S3 presigned (`TTL=900s`) cục bộ cho từng thumbnail, chưa có lớp cache hay nén HTTP.
2. **`GET /api/v1/events/stats?windowHours=24` (`p95=206.64ms`, `p99=469.13ms`, `max=907.56ms`) khuếch đại áp lực pool kết nối DB**: endpoint chưa dùng `CacheModule` và gọi `Promise.all` với **5 truy vấn PostgreSQL song song** trên mỗi request, trong khi `pg.Pool` giới hạn `max=20` (`connectionTimeoutMillis=5000`). Ở mức 15–20 VUs hiện tại hệ thống vẫn dưới ngưỡng 500ms, nhưng nếu tăng đồng thời trên `/events/stats` sẽ chạm trần pool nhanh hơn 5 lần so với endpoint đơn truy vấn.
3. **`GET /api/v1/events/stream` (`TTFB p95=124.67ms`, `0` drops trong `45s`) chưa có heartbeat định kỳ**: mỗi handshake thực hiện 1 truy vấn lookup user và mỗi sự kiện phát đi chạy 1 truy vấn `canReceiveEvent` cho từng subscriber; không có timer heartbeat nên nếu giữ stream nhàn rỗi nhiều phút qua proxy/NAT có thể gặp timeout ở tầng mạng nếu không có sự kiện mới.
4. **Cơ chế giới hạn đồng thời trên Local Edge AI (`services/ai-service`)**: `POST /pose/fall` giới hạn `POSE_MAX_CONCURRENT_REQUESTS=2` (đạt `39.17 FPS` tại 2 VUs), còn `POST /fire/detect` giới hạn `FIRE_MAX_CONCURRENT_REQUESTS=1` với `blocking=False` (đạt `16.67 FPS` tại 1 VU). Khi vượt quá 1 request đồng thời trên `/fire/detect`, dịch vụ trả **HTTP 200** kèm `error.code="PROVIDER_UNAVAILABLE"` (đã quan sát trực tiếp 19 lần ở lượt smoke đầu tiên trước khi thêm khoảng xả `1s`), đòi hỏi caller và k6 script kiểm tra `res.json('error') == null` thay vì chỉ dựa vào HTTP status code.

---

## 6. Kiểm tra Tĩnh & Bảo mật

- `pnpm check:secrets`: **Pass** (`0` leaks)
- `pnpm exec prettier --check "k6/**/*.js" "k6/*.mjs" "docs/test/PERF_STAGING_C*.md"`: **Pass**
- Kiểm tra rà soát `artifacts/perf/*.json`: `0` token/secret bị lộ.
