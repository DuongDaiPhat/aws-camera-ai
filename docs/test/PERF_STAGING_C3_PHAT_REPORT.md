# Báo cáo Kiểm thử Hiệu năng Tầng 5 (Gate 5) — Cụm 3: Known Faces REST & Edge AI M1 Face Concurrency/Backpressure

- **Cụm phụ trách:** Cụm 3 — **Dương Đại Phát** (`GET /api/v1/known-faces` & Edge AI `POST /face/assess` M1 Face 5 lớp)
- **Run IDs chính thức:**
  - `RUN-PERF-C3-STAGING-01` (Staging REST Load — `PERF-C3-001`, `PERF-C3-002`)
  - `RUN-PERF-C3-EDGE-STEADY-01` (Edge AI Steady Single-Camera Load — `PERF-C3-003`, `PERF-C3-004`)
  - `RUN-PERF-C3-EDGE-01` (Edge AI Saturation & 503 Backpressure — `PERF-C3-005`)
- **Ngày kiểm chứng:** 08/12/2026 (`11:33:24` – `11:39:57` giờ Việt Nam, `+07:00` / `04:33:24` – `04:39:57` UTC — nằm trong khung FinOps Staging `07:05 – 00:50` VN)
- **Nhánh / Commit SHA:** `test/perf-c3-face-edge-ai` @ `4b8bdca532d0b2d07262a8770329ae934e9e0a19`
- **Script kiểm thử:** [03-face-edge-ai-perf.js](../../k6/03-face-edge-ai-perf.js) (dùng chung [auth.js](../../k6/lib/auth.js), [thresholds.js](../../k6/lib/thresholds.js), [summary.js](../../k6/lib/summary.js))
- **Kết luận Gate 5:** **ĐẠT (PASS — 5/5 Test Cases `PERF-C3-001`..`PERF-C3-005` Pass, 100% checks & thresholds đạt, 0 defect hiệu năng, chứng minh đầy đủ cơ chế backpressure `HTTP 503` trên Edge AI)**

---

## 1. Tóm tắt điều hành (Executive Summary)

Bộ kiểm thử hiệu năng Tầng 5 (k6 `v2.2.0`) cho Cụm 3 kiểm chứng đồng thời hai mặt của đường dẫn nhận diện khuôn mặt:

1. **Staging REST Read Load (`RUN-PERF-C3-STAGING-01`):** Đo độ trễ, thông lượng và độ ổn định của `GET /api/v1/known-faces` trên **Staging HTTPS** (`t3.small`, 2 vCPU / 2 GB RAM) ở tải `0 -> 10 -> 20 VUs` với token `caregiver` lấy **1 lần duy nhất trong `setup()`** (tách riêng pha `warmup` 15s @ 3 VUs và `measured` 135s @ 0->10->20->0 VUs, tuyệt đối không gọi `IndexFaces`/`DeleteFaces` hay login lặp trong vòng lặp VU). Kết quả đạt **3.462 requests pha `measured`** (`22.92 req/s`), **`http_req_failed = 0.00%`**, **`p(95) = 127.67ms`** (vượt xa ngưỡng `< 500ms`), **`checks = 100.00%`**.
2. **Local Edge AI Steady (`RUN-PERF-C3-EDGE-STEADY-01`) & Saturation (`RUN-PERF-C3-EDGE-01`):** Đo `POST /face/assess` trên dịch vụ Edge AI (`:8000`, YuNet + ArcFace `w600k_r50.onnx`, cấu hình `FACE_CPU_THREADS=1`, `FACE_MAX_CONCURRENT=2`, `FACE_ACQUIRE_TIMEOUT_SECONDS=1.5`).
   - Ở **tải ổn định 2 req/s** (`cam-front-door`, 60s): `121/121` request trả **`HTTP 200 READY`** (`face_200_count=121`, `face_503_count=0`, `face_other_error_count=0`), **`p(95) = 361.45ms`** (`< 2000ms`), CPU tiêu thụ trung bình `65.48%` của 1 core (`peak = 72.60%`).
   - Ở **tải bão hòa 2 -> 10 -> 25 -> 50 VUs** (`cam-front-door` + `cam-1..cam-4`): tổng `1.115` request pha bão hòa ghi nhận **`446` request `HTTP 200`** (`4.65 req/s`) và **`669` request `HTTP 503 PROVIDER_UNAVAILABLE`** (`6.97 req/s`), **`0` lỗi ngoài dự kiến (`face_other_error_count=0`)**, `p50` toàn cục neo đúng tại **`1525.50ms`** khớp `face_acquire_timeout_seconds = 1.5s`, CPU bão hòa ở mức **`170.05%` của 1 core** (`peak = 213.86%` trên 2 slot `BoundedSemaphore`).

| Chỉ tiêu Gate 5                                                  | Ngưỡng yêu cầu                           | Kết quả đo thực tế                                                                   | Đánh giá |
| ---------------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------ | -------- |
| Staging REST Smoke (`smoke`)                                     | `http_req_failed < 1%`, `p(95) < 500ms`  | `66` reqs (`2.09 req/s`), `0.00%` fail, `p95=428.18ms` (`measured p95=355.59ms`)     | **Pass** |
| Edge AI Smoke (`smoke`)                                          | `0` error, `p(95) < 2000ms`              | `18` reqs (`face_200=16`, `503=0`, `other=0`), `0.00%` fail, `assess p95=359.42ms`   | **Pass** |
| `RUN-PERF-C3-STAGING-01` (`GET /api/v1/known-faces` — measured)  | `http_req_failed < 1%`, `p(95) < 500ms`  | `3462` reqs (`22.92 req/s`), `0.00%` fail, `p95=127.67ms`, `checks=100%`             | **Pass** |
| `RUN-PERF-C3-EDGE-STEADY-01` (`POST /face/assess` steady 2 RPS)  | `503 == 0`, `other == 0`, `p95 < 2000ms` | `121` reqs (`1.99 req/s`), `face_200=121`, `503=0`, `other=0`, `assess p95=361.45ms` | **Pass** |
| `RUN-PERF-C3-EDGE-01` (`POST /face/assess` saturation 2..50 VUs) | `face_503 > 0`, `face_other == 0`        | `1115` reqs (`11.61 req/s`), `face_200=446`, `face_503=669`, `other=0`, `p50=1.53s`  | **Pass** |
| CloudWatch Staging (`i-0f62c3392c7fbc650` `t3.small`)            | Theo dõi CPU & Network trong slot chạy   | Bucket `11:35` VN: `CPU Avg=49.69%`, `Max=82.79%`, `NetOut=58.64 MB`                 | **Pass** |
| Bảo mật & Chuẩn mã nguồn                                         | Không lộ secret/token, đúng Prettier     | `pnpm check:secrets` sạch; `prettier --write` pass                                   | **Pass** |

---

## 2. Phạm vi, Môi trường & Ma trận Test Case

### 2.1. Hạ tầng & Cấu hình thực thi

| Thành phần                  | Môi trường / Định danh                        | Thông số kỹ thuật & Ghi chú vận hành                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Staging Orchestrator**    | `https://argusai-staging.duckdns.org/api/v1`  | EC2 `i-0f62c3392c7fbc650` (`t3.small`, 2 vCPU, 2 GB RAM, `ap-southeast-1`), release `1f643ff39358e2ea28859f3e3715e45fc4d99f54-47983543270-1`, `AUTH_PROVIDER=cognito`, `FACE_PROVIDER=rekognition`.                                                                                                                                                                                                                                                                                                                        |
| **Local Edge AI (`:8000`)** | `http://127.0.0.1:8000`                       | Staging Edge AI (`i-06db3145c0a19ed98`, `m7i-flex.large`) nằm trong VPC private và máy kiểm thử không có `session-manager-plugin`, đồng thời Docker Desktop daemon không khả dụng (pipe trả `500`), nên `services/ai-service` được chạy trực tiếp bằng `uvicorn app.main:app` (Python `3.11.13`, PID `30256`, YuNet + ArcFace `w600k_r50.onnx`) với tham số Edge chuẩn: `FACE_PROVIDER=local`, `FACE_CPU_THREADS=1`, `FACE_MAX_CONCURRENT=2`, `FACE_ACQUIRE_TIMEOUT_SECONDS=1.5`, `M2A_ENABLED=false`, `M3_ENABLED=false`. |
| **Xác thực & Fixture**      | `apps/web/e2e/.env` + `.env` (gitignored)     | Caregiver token lấy **1 lần duy nhất** qua `setupAuth({ roles: ['caregiver'] })` trong `setup()`; Edge AI dùng `aiHeaders()` (`X-Internal-Token`). Ảnh test: `TC02-no-glasses-final-1795410461.084077-hx9jgm-r1.png` (`186.082` bytes).                                                                                                                                                                                                                                                                                    |
| **Công cụ & Telemetry**     | `k6 v2.2.0`, `aws-cli/2.38.5` (`camerai-lab`) | Summary JSON/stdout lưu tại `artifacts/perf/`; Process CPU/WorkingSet telemetry (`Get-Process`, chu kỳ 2s) thay cho `docker stats` do Docker Desktop daemon tắt; CloudWatch EC2 lấy qua `--profile camerai-lab`.                                                                                                                                                                                                                                                                                                           |

### 2.2. Danh sách Test Cases (`PERF-C3-001` .. `PERF-C3-005`)

| Case ID       | Tên kịch bản & Endpoint                                       | Profile tải (`03-face-edge-ai-perf.js`)                                                                                                                   | Ngưỡng SLO / Tiêu chí Pass                                                                                                                                       | Run ID                       | Kết quả  |
| ------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | :------: |
| `PERF-C3-001` | Staging REST Warm-up (`GET /api/v1/known-faces`)              | `rest_warmup`: `constant-vus` (`3 VUs`, `15s` staging / `1 VU`, `5s` smoke), `sleep(0.5s)`                                                                | `200 OK`, làm nóng TLS/JWKS/DB pool trước pha đo, `http_reqs{phase:warmup} > 0`, 0 `IndexFaces`/`DeleteFaces`                                                    | `RUN-PERF-C3-STAGING-01`     | **Pass** |
| `PERF-C3-002` | Staging REST Read Load (`GET /api/v1/known-faces`)            | `rest_measured`: `ramping-vus` (`0->10` 15s, giữ `10` 30s, `10->20` 15s, giữ `20` 60s, `20->0` 15s = 135s)                                                | `200` JSON `{ data: [] }`, `http_req_failed < 0.01`, `p(95) < 500ms`, `checks > 0.99`, 0 Rekognition writes                                                      | `RUN-PERF-C3-STAGING-01`     | **Pass** |
| `PERF-C3-003` | Edge AI Health & Warm-up (`GET /health`, `POST /face/assess`) | `setup()` pre-flight: `GET /health` + `POST /face/assess` (`cameraSlug='cam-warmup'`, `includeEmbedding=true`)                                            | `200`, `passed===true`, `gateStatus==='READY'`, `embeddingDim===512`, `modelVersion==='yunet-2023mar-w600k-r50'`                                                 | `RUN-PERF-C3-EDGE-STEADY-01` | **Pass** |
| `PERF-C3-004` | Edge AI Steady Single-Cam Load (`POST /face/assess`)          | `edge_steady`: `constant-arrival-rate` `2 req/s` trong `60s` (`cam-front-door`, `maxVUs=8`)                                                               | `face_200_count > 0`, `face_503_count == 0`, `face_other_error_count == 0`, `http_req_failed < 0.01`, `p(95) < 2000ms`                                           | `RUN-PERF-C3-EDGE-STEADY-01` | **Pass** |
| `PERF-C3-005` | Edge AI Saturation & 503 Backpressure (`POST /face/assess`)   | `edge_saturation`: `ramping-vus` `0->2` (15s) -> `10` (20s) -> `25` (25s) -> `50` (25s) -> `0` (10s), `mixed` cameras (`cam-front-door` + `cam-1..cam-4`) | Chứng minh ngưỡng bão hòa kích hoạt `HTTP 503 PROVIDER_UNAVAILABLE`: `face_503_count > 0`, `face_200_count > 0`, `face_other_error_count == 0`, `checks == 100%` | `RUN-PERF-C3-EDGE-01`        | **Pass** |

---

## 3. Kết quả chi tiết & Bảng chỉ số hiệu năng

### 3.1. Tổng hợp Metrics từ Raw JSON (`artifacts/perf/*.json`)

| Lượt chạy (Run ID)                 | Phạm vi / Pha đo                                   |  Requests |       RPS | Max VUs |       avg |      min |           p50 |           p90 |           p95 |           p99 |       max |                      `http_req_failed` |                   Checks | SLO Status |
| ---------------------------------- | -------------------------------------------------- | --------: | --------: | ------: | --------: | -------: | ------------: | ------------: | ------------: | ------------: | --------: | -------------------------------------: | -----------------------: | :--------: |
| Smoke Staging (`03-staging-smoke`) | Toàn bộ (setup + warmup + measured)                |        66 |      2.09 |       3 |  238.28ms |  80.20ms |      231.73ms |      345.57ms |      428.18ms |           n/a |  600.08ms |                                  0.00% |                   100.0% |  **Pass**  |
| Smoke Edge (`03-edge-smoke`)       | Toàn bộ (setup + steady 1 req/s)                   |        18 |      1.14 |       2 |  331.08ms |   3.74ms |      340.67ms |      360.22ms |      389.09ms |      469.32ms |  489.38ms |                                  0.00% |                   100.0% |  **Pass**  |
| **`RUN-PERF-C3-STAGING-01`**       | Tổng thể (4 setup + 83 warmup + 3462 measured)     | **3.549** | **23.49** |  **20** |   60.76ms |  30.36ms |   **45.63ms** |   **87.37ms** |  **127.87ms** |  **324.45ms** |  702.47ms |                              **0.00%** |               **100.0%** |  **Pass**  |
| **`RUN-PERF-C3-STAGING-01`**       | Chỉ pha `measured` (`GET /known-faces`)            | **3.462** | **22.92** |  **20** |   60.89ms |  32.88ms |   **45.90ms** |   **87.70ms** |  **127.67ms** |  **326.10ms** |  702.47ms |                   **0.00%** (`0/3462`) | **100.0%** (`6924/6924`) |  **Pass**  |
| **`RUN-PERF-C3-EDGE-STEADY-01`**   | Tổng thể (1 health + 1 setup + 121 steady)         |       123 |      2.03 |       4 |  333.57ms |   2.69ms |      332.58ms |      354.66ms |      361.32ms |      376.89ms |  414.08ms |                                  0.00% |                   100.0% |  **Pass**  |
| **`RUN-PERF-C3-EDGE-STEADY-01`**   | Chỉ pha `edge_steady` (`face_assess_duration`)     |   **121** |  **1.99** |   **4** |  336.36ms | 314.69ms |  **333.25ms** |  **355.15ms** |  **361.45ms** |  **376.98ms** |  414.08ms |                    **0.00%** (`0/121`) |               **100.0%** |  **Pass**  |
| **`RUN-PERF-C3-EDGE-01`**          | Tổng thể (1 health + 1 setup + 1115 saturation)    |     1.117 |     11.63 |      50 | 1582.22ms |   3.64ms |     1525.48ms |     1878.46ms |     1925.96ms |     2251.66ms | 2437.55ms |          **59.89%** _(controlled 503)_ |               **100.0%** |  **Pass**  |
| **`RUN-PERF-C3-EDGE-01`**          | Chỉ pha `edge_saturation` (`face_assess_duration`) | **1.115** | **11.61** |  **50** | 1584.72ms | 315.04ms | **1525.50ms** | **1878.52ms** | **1926.63ms** | **2251.95ms** | 2437.55ms | **60.00%** (`669/1115` 503; `0` other) |               **100.0%** |  **Pass**  |

> [!NOTE]
> Trong `RUN-PERF-C3-EDGE-01`, k6 tính mặc định các phản hồi `HTTP 503` vào `http_req_failed` (`59.89%` = `669/1117`). Tuy nhiên **100% các `503` này đều trả JSON `{"detail":"PROVIDER_UNAVAILABLE"}`** đúng hợp đồng backpressure trong `services/ai-service/app/routers/face.py:67-69`, còn số lỗi ngoài dự kiến (`face_other_error_count`) bằng **`0`** và tỷ lệ đạt `checks` là **`100.00%`**.

### 3.2. Chi tiết thời gian thực thi & Dấu vết Artifact

| Run ID                       | Bắt đầu (UTC)          | Kết thúc (UTC)         | Giờ VN (`+07:00`)     | Artifact Raw JSON & Telemetry                                                                                                         |
| ---------------------------- | ---------------------- | ---------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Smoke Staging                | `2026-12-08T04:33:24Z` | `2026-12-08T04:33:56Z` | `11:33:24 – 11:33:56` | `artifacts/perf/03-staging-smoke-summary.json`                                                                                        |
| Smoke Edge AI                | `2026-12-08T04:34:17Z` | `2026-12-08T04:34:33Z` | `11:34:17 – 11:34:33` | `artifacts/perf/03-edge-smoke-summary.json`                                                                                           |
| `RUN-PERF-C3-STAGING-01`     | `2026-12-08T04:36:49Z` | `2026-12-08T04:39:21Z` | `11:36:49 – 11:39:21` | `artifacts/perf/03-staging-rest-summary.json`, `artifacts/perf/03-staging-cloudwatch.json`                                            |
| `RUN-PERF-C3-EDGE-STEADY-01` | `2026-12-08T04:37:09Z` | `2026-12-08T04:38:11Z` | `11:37:09 – 11:38:11` | `artifacts/perf/03-edge-steady-summary.json`, `artifacts/perf/03-edge-steady-telemetry.json`, `03-edge-steady-stdout.log`             |
| `RUN-PERF-C3-EDGE-01`        | `2026-12-08T04:38:19Z` | `2026-12-08T04:39:57Z` | `11:38:19 – 11:39:57` | `artifacts/perf/03-edge-saturation-summary.json`, `artifacts/perf/03-edge-saturation-telemetry.json`, `03-edge-saturation-stdout.log` |

---

## 4. Chứng minh Cơ chế Concurrency & Backpressure `503` trên Edge AI

### 4.1. Kiến trúc bảo vệ 2 tầng trong mã nguồn

Dịch vụ nhận diện khuôn mặt được bảo vệ bởi **hai tầng kiểm soát đồng thời** phối hợp giữa Orchestrator và AI Service:

1. **Tầng Orchestrator — Per-Camera Gate (`FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA=1`):**
   - Trong [face-recognition-coordinator.service.ts](../../apps/orchestrator/src/face-recognition/face-recognition-coordinator.service.ts#L145-L153) và [face-track-optimization.config.ts](../../apps/orchestrator/src/face-recognition/face-track-optimization.config.ts#L218-L222), `inFlightAssessByCamera` giới hạn tối đa **1 request `/face/assess` đang bay cho mỗi `cameraSlug`**. Khi 1 camera có nhiều người xuất hiện cùng lúc, các track được xếp hàng ưu tiên theo `samplesCollected === 0 && state === 'COLLECTING'` thay vì bắn đồng loạt sang `:8000`.
2. **Tầng AI Service — `BoundedSemaphore` + Timeout (`FACE_MAX_CONCURRENT=2`, `FACE_ACQUIRE_TIMEOUT_SECONDS=1.5`, `FACE_CPU_THREADS=1`):**
   - Trong [face.py](../../services/ai-service/app/routers/face.py#L50-L75) và [config.py](../../services/ai-service/app/config.py#L45-L47), endpoint `POST /face/assess` giữ `BoundedSemaphore(FACE_MAX_CONCURRENT)` (`2` slot) và gọi `_acquire_slot(slots, 1.5)`. Nếu tất cả slot bận quá `1.5s`, request lập tức trả **`HTTP 503` (`{"detail":"PROVIDER_UNAVAILABLE"}`)** thay vì dồn RAM/CPU đến timeout hàng loạt.
   - Trong [main.py](../../services/ai-service/app/main.py#L44-L48) và [face_arcface.py](../../services/ai-service/app/services/face_arcface.py#L83-L85), `FACE_CPU_THREADS=1` ép `cv2.setNumThreads(1)` và ONNXRuntime `intra_op_num_threads=1`, `inter_op_num_threads=1` để mỗi inference chỉ tiêu tốn 1 luồng CPU, tránh tranh chấp context-switch (thread thrashing) trên Edge 2 vCPU.

### 4.2. Đối chiếu thực nghiệm Steady (`1..2 req/s`) vs Saturation (`2 -> 50 VUs`)

| Chỉ số đo Edge AI (`POST /face/assess`)       | Smoke Steady (`1 req/s`) | Steady Load (`2 req/s`, `RUN-PERF-C3-EDGE-STEADY-01`) | Saturation (`2..50 VUs`, `RUN-PERF-C3-EDGE-01`) | Giải thích cơ chế đối chiếu mã nguồn                                                                                                                            |
| --------------------------------------------- | -----------------------: | ----------------------------------------------------: | ----------------------------------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tổng requests pha đo                          |                       16 |                                                   121 |                                           1.115 | Steady giữ dưới năng lực 2 slot (~5–6 req/s max); Saturation đẩy đồng thời tới 50 VUs (`mixed` `cam-front-door` + `cam-1..4`).                                  |
| **`face_200_count`** (`200 READY`)            |                   **16** |                                               **121** |                                         **446** | Ở steady, 100% thành công (`1.99 req/s`). Ở saturation, 2 slot xử lý tối đa **`4.65 req/s`** (`446/1115` = `40.00%` trong `1m36.0s`).                           |
| **`face_503_count`** (`PROVIDER_UNAVAILABLE`) |                    **0** |                                                 **0** |                                         **669** | Vượt ngưỡng ~`4.65 req/s` (`> 2` slot × ~`336–430ms`), hàng đợi vượt `face_acquire_timeout_seconds=1.5s` kích hoạt `503` (`6.97 req/s`).                        |
| **`face_other_error_count`** (`!=200/503`)    |                    **0** |                                                 **0** |                                           **0** | Không có bất kỳ HTTP 500, socket reset, hay client timeout nào trong suốt đợt bão hòa 50 VUs.                                                                   |
| `face_assess_duration` `p50`                  |                 340.67ms |                                              333.25ms |                                   **1525.50ms** | Ở steady `p50 ≈ 333ms` (chỉ có thời gian suy luận YuNet+ArcFace). Ở saturation `p50 = 1525.50ms` khớp chính xác timeout **`1.5s`**!                             |
| `face_assess_duration` `p95` / `max`          |      359.42ms / 371.39ms |                                   361.45ms / 414.08ms |                           1926.63ms / 2437.55ms | Với các request qua được semaphore trong bão hòa (`http_req_duration{expected_response:true}`), `p50=1828.72ms` (`~1.5s` chờ + `~330ms` chạy), `max=2437.55ms`. |

**Ý nghĩa thực tế cho Edge AI & Per-Camera Gate:**

- Một inference `YuNet + ArcFace w600k_r50` với `FACE_CPU_THREADS=1` mất trung bình **`336.36ms`** (`p50=333.25ms`).
- Với `FACE_MAX_CONCURRENT=2`, thông lượng lý thuyết tối đa của node là $2 / 0.336\text{s} \approx 5.95\text{ req/s}$ (thực tế đo dưới contention là **`4.65 req/s`**, tức `446` request `200` trong `1m36.0s`).
- Nếu không có `FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA=1` ở Orchestrator, chỉ 1 camera có 4–5 người trong khung hình gửi dồn 10–50 request đồng thời sẽ chiếm toàn bộ `BoundedSemaphore(2)` và đẩy các camera khác vào `503 PROVIDER_UNAVAILABLE` như đã tái hiện ở `RUN-PERF-C3-EDGE-01` (`60.00%` request bị từ chối sau `1.5s` chờ). Nhờ `FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA=1`, mỗi camera chỉ giữ tối đa 1 request in-flight (`<= 2 req/s` ở tải steady), giữ tỷ lệ thành công **100%** và `p(95) = 361.45ms`.

---

## 5. Phân tích Bottleneck: Telemetry CPU/RAM Edge & CloudWatch Staging

### 5.1. Edge AI Resource Telemetry — Steady vs 503 Saturation (so sánh trên mô hình 2 vCPU)

> [!NOTE]
> Trên máy Windows chạy test, Docker Desktop daemon không phản hồi (pipe trả `500`), nên không thu thập được `docker stats` trực tiếp mà thay bằng bộ thu thập telemetry tiến trình `uvicorn` (`PID 30256`, `12` logical CPUs, chu kỳ lấy mẫu `2s`) tại [03-edge-steady-telemetry.json](../../artifacts/perf/03-edge-steady-telemetry.json) và [03-edge-saturation-telemetry.json](../../artifacts/perf/03-edge-saturation-telemetry.json). Chỉ số `% của 1 core` (`cpuPctOneCore = cpuPctAllCores × 12`) cho phép quy chiếu trực tiếp mức bão hòa lên máy Edge chuẩn **2 vCPU (`200%` tổng công suất 2 core)**.

| Chỉ số tài nguyên tiến trình (`PID 30256`)  | Steady Load (`RUN-PERF-C3-EDGE-STEADY-01`, `62.73s`) | Saturation (`RUN-PERF-C3-EDGE-01`, `97.11s`) | Quy chiếu lên Edge 2 vCPU (`200%` capacity)                                             |
| ------------------------------------------- | ---------------------------------------------------: | -------------------------------------------: | --------------------------------------------------------------------------------------- |
| `avgCpuPctAllCores` (trên host 12 vCPU)     |                                                5.46% |                                       14.17% | —                                                                                       |
| **`avgCpuPctOneCore`** (số core sử dụng TB) |                                           **65.48%** |                                  **170.05%** | Steady ~**32.7%** / Saturation ~**85.0%** của 2 vCPU _(suy dẫn từ `cpuPctOneCore / 2`)_ |
| **`peakCpuPctOneCore`** (đỉnh core sử dụng) |                                           **72.60%** |                                  **213.86%** | Steady ~**36.3%** / Saturation ~**106.9%** của 2 vCPU (chạm trần 2 core)                |
| **`peakWorkingSetMB`** (RAM tiêu thụ đỉnh)  |                                        **378.10 MB** |                                **405.05 MB** | Chỉ tăng **`+26.95 MB`** khi tải tăng từ 4 -> 50 VUs (không leak RAM / không OOM)       |

**Phân tích điểm nghẽn (Bottleneck Analysis) trên Edge AI:**

1. **Điểm nghẽn chính là CPU-bound ONNX Inference, không phải RAM hay Network:** Ở Steady `2 req/s`, tiến trình chỉ dùng trung bình `0.65` core (`65.48%` 1 core) và `378.10 MB` RAM. Khi tăng lên Saturation (tới `50 VUs`), `BoundedSemaphore(2)` + `FACE_CPU_THREADS=1` khóa số luồng suy luận đồng thời ở 2 worker -> mức dùng CPU tăng vọt lên **`170.05%` trung bình (`peak 213.86%`)**, chạm đúng trần **2 vCPU**, trong khi RAM chỉ nhích `+26.95 MB` (`405.05 MB`) nhờ `503` từ chối sớm các request chờ quá `1.5s`.
2. **Hiệu quả của `FACE_CPU_THREADS=1`:** Việc giới hạn 1 thread mỗi phiên ONNX/OpenCV ngăn hiện tượng 2 request đồng thời sinh 12–24 thread tranh chấp CPU trên host 2 vCPU. Độ trễ mỗi ca xử lý thành công vẫn ổn định (~`333ms` ở steady), không bị suy thoái theo cấp số nhân.

### 5.2. CloudWatch Staging EC2 (`i-0f62c3392c7fbc650`, `t3.small`)

Dữ liệu từ [03-staging-cloudwatch.json](../../artifacts/perf/03-staging-cloudwatch.json) (cửa sổ `2026-12-08T04:25:00Z..04:45:00Z`, chu kỳ 5 phút):

| Mốc thời gian (`+07:00`) | Hoạt động trong cửa sổ                             | `CPUUtilization` Avg | `CPUUtilization` Max |          `NetworkIn` (Sum) |          `NetworkOut` (Sum) |
| ------------------------ | -------------------------------------------------- | -------------------: | -------------------: | -------------------------: | --------------------------: |
| `11:25:00`               | Nền trước khi chạy k6 Cụm 3                        |               12.07% |               21.68% |      6.380.192 B (6.08 MB) |     14.943.720 B (14.25 MB) |
| `11:30:00`               | Gồm các bước chuẩn bị & Staging smoke (`11:33`)    |               56.80% |               97.22% | 1.743.563.673 B (~1.62 GB) |   168.854.259 B (161.03 MB) |
| **`11:35:00`**           | **`RUN-PERF-C3-STAGING-01` (`11:36:49–11:39:21`)** |           **49.69%** |           **82.79%** |  **8.403.365 B (8.01 MB)** | **58.641.517 B (55.92 MB)** |

**Nhận xét Staging REST (`GET /api/v1/known-faces`):**

- Với `20 VUs` (`22.92 req/s`, `3.462` requests trong `measured`), EC2 `t3.small` (2 vCPU, 2 GB RAM) chỉ tiêu thụ **`49.69%` CPU trung bình** (đỉnh `82.79%`), độ trễ `p(95) = 127.67ms` (chưa bằng `26%` ngưỡng `500ms`), `0%` lỗi. Đường `GET /known-faces` chỉ truy vấn PostgreSQL (`LIMIT 1000`) và hoàn toàn không gọi AWS Rekognition nên không bị nghẽn I/O bên ngoài.

---

## 6. Ghi nhận Defect (`DEF-PERF-C3-xxx`)

- **Số defect phát hiện:** **0** (`0` defect được mở trong `10_Defect` cho Gate 5 Cụm 3).
- **Giải trình:**
  - Tất cả **5 test cases (`PERF-C3-001`..`PERF-C3-005`)** đều đạt 100% ngưỡng SLO đặt ra.
  - Tỷ lệ `http_req_failed = 59.89%` (`669/1117`) trong `RUN-PERF-C3-EDGE-01` là **hành vi backpressure chủ đích (By Design)** của `BoundedSemaphore(2)` + `face_acquire_timeout_seconds=1.5s` nhằm bảo vệ node Edge AI khỏi sập OOM/timeout khi quá tải 50 VUs; toàn bộ `669` phản hồi này đều trả đúng mã `503` + `{"detail":"PROVIDER_UNAVAILABLE"}`, với `face_other_error_count = 0`.
  - Về môi trường, Docker Desktop daemon không chạy được trên máy test Windows nên dùng `uvicorn` trực tiếp + `Get-Process` telemetry để đo trên cùng cấu hình luồng (`FACE_CPU_THREADS=1`, `FACE_MAX_CONCURRENT=2`, `FACE_ACQUIRE_TIMEOUT_SECONDS=1.5`); đây là giới hạn hạ tầng cục bộ, không phải lỗi phần mềm.

---

## 7. Xác minh Bảo mật, Định dạng & Lệnh tái lập

- **Bảo mật:** Không hardcode mật khẩu, JWT/Bearer token, `X-Internal-Token` hay AWS key trong [03-face-edge-ai-perf.js](../../k6/03-face-edge-ai-perf.js) và báo cáo này; `setupAuth({ roles: ['caregiver'] })` chỉ chạy 1 lần trong `setup()`.
- **Prettier:** Định dạng sạch [03-face-edge-ai-perf.js](../../k6/03-face-edge-ai-perf.js) và [PERF_STAGING_C3_PHAT_REPORT.md](../../docs/test/PERF_STAGING_C3_PHAT_REPORT.md).

```powershell
# 1. Smoke check (Staging REST + Local Edge AI :8000)
$env:K6_SCENARIO="staging_rest"; $env:K6_MODE="smoke"
$env:K6_SUMMARY_OUT="artifacts/perf/03-staging-smoke-summary.json"
k6 run k6/03-face-edge-ai-perf.js

$env:K6_SCENARIO="edge_concurrency"; $env:K6_MODE="smoke"; $env:K6_EDGE_PROFILE="steady"
$env:K6_SUMMARY_OUT="artifacts/perf/03-edge-smoke-summary.json"
k6 run k6/03-face-edge-ai-perf.js

# 2. RUN-PERF-C3-STAGING-01 (Staging REST Load: 10 -> 20 VUs)
$env:BASE_URL="https://argusai-staging.duckdns.org/api/v1"
$env:K6_SCENARIO="staging_rest"; $env:K6_MODE="staging"
$env:K6_SUMMARY_OUT="artifacts/perf/03-staging-rest-summary.json"
k6 run k6/03-face-edge-ai-perf.js

# 3. RUN-PERF-C3-EDGE-STEADY-01 (Edge AI Steady 2 req/s, FACE_CPU_THREADS=1, FACE_MAX_CONCURRENT=2)
$env:AI_BASE_URL="http://127.0.0.1:8000"
$env:K6_SCENARIO="edge_concurrency"; $env:K6_MODE="staging"; $env:K6_EDGE_PROFILE="steady"
$env:K6_SUMMARY_OUT="artifacts/perf/03-edge-steady-summary.json"
k6 run k6/03-face-edge-ai-perf.js

# 4. RUN-PERF-C3-EDGE-01 (Edge AI Saturation 2 -> 50 VUs, chứng minh 503 backpressure)
$env:AI_BASE_URL="http://127.0.0.1:8000"
$env:K6_SCENARIO="edge_concurrency"; $env:K6_MODE="stress"
$env:K6_EDGE_PROFILE="saturation"; $env:K6_CAMERA_MODE="mixed"
$env:K6_SUMMARY_OUT="artifacts/perf/03-edge-saturation-summary.json"
k6 run k6/03-face-edge-ai-perf.js
```
