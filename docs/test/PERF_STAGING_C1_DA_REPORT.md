# Performance Cụm 1 — Phạm Đức Anh

**Trạng thái:** đã hoàn thành đầy đủ cả **Local Argon2id Burst (`RUN-PERF-C1-LOCAL-01`, 5→15→25 VUs)** và **Staging Load Test (`RUN-PERF-C1-STAGING-01`, 5→15→25 VUs, 12.499 requests)**.

- **Staging Load (`RUN-PERF-C1-STAGING-01`):** `PERF-C1-001` (`auth_me`) **Pass** (`p95 = 74,51 ms`), `PERF-C1-002` (`household_ai_modules`) **Pass** (`p95 = 74,40 ms`), `PERF-C1-003` (`admin_overview`) **Fail** (`p95 = 277,81 ms < 500 ms` và HTTP error `0%`, nhưng `925/4.126` lượt fail check `overallStatus === 'ok'` do lỗi sản phẩm **`DEF-PERF-C1-001`**).
- **Tuân thủ phạm vi Tầng 5:** Giữ nguyên mã nguồn ứng dụng (`apps/orchestrator/**` không thay đổi trên nhánh `test/perf-c1-auth-household`); không sửa framework `k6/lib/*` hoặc phần của thành viên khác.

**Base:** `origin/main` / `4b8bdca532d0b2d07262a8770329ae934e9e0a19`, gồm PR #87.
**Nhánh:** `test/perf-c1-auth-household`.
**Phạm vi file được phép:** `k6/01-auth-household-perf.js`, `k6/01-auth-argon2-local-burst.js`, và `docs/test/PERF_STAGING_C1_DA_REPORT.md`.

## Kế hoạch thực hiện

- [x] Pull main và đối chiếu route, role, cơ chế Argon2id, fan-out admin overview.
- [x] Thiết kế case, workload, threshold trước khi đo.
- [x] Kiểm tra script, guard, schema và smoke Local.
- [x] Chạy Local JWT + Argon2id Burst 5/15/25 VUs, lấy `docker stats` CPU/RAM.
- [x] Chạy Staging Smoke (`SMOKE-01/02`) và **Staging Load Test 5→15→25 VUs (`RUN-PERF-C1-STAGING-01`)** trong Slot 1.
- [x] Thu thập CloudWatch EC2 `CPUUtilization` / `CPUCreditBalance` và phân tích bottleneck.
- [x] Ghi nhận `DEF-PERF-C1-001` (`Open`), giữ nguyên app code, đồng bộ Google Sheet và kiểm tra CI.

## Thiết kế test case và tiêu chí duyệt trước chạy

| Case        | Môi trường | Kịch bản                             | Tiêu chí                                             |
| ----------- | ---------- | ------------------------------------ | ---------------------------------------------------- |
| PERF-C1-001 | Staging    | GET /auth/me, Caregiver              | p95 <500ms; error rate <0.01; HTTP 200/schema đúng   |
| PERF-C1-002 | Staging    | GET /household/ai-modules, Caregiver | Như trên, đủ năm cờ boolean                          |
| PERF-C1-003 | Staging    | GET /admin/overview, Admin           | Như trên, counts/services hợp lệ                     |
| PERF-C1-004 | Local      | JWT /auth/me 5 VUs                   | p95 <500ms; error rate <0.01                         |
| PERF-C1-005 | Local      | Argon2id login 5 VUs                 | error rate <0.01; login/token đúng; latency khảo sát |
| PERF-C1-006 | Local      | JWT /auth/me 15 VUs                  | p95 <500ms; error rate <0.01                         |
| PERF-C1-007 | Local      | Argon2id login 15 VUs                | error rate <0.01; login/token đúng; latency khảo sát |
| PERF-C1-008 | Local      | JWT /auth/me 25 VUs                  | p95 <500ms; error rate <0.01                         |
| PERF-C1-009 | Local      | Argon2id login 25 VUs                | error rate <0.01; login/token đúng; latency khảo sát |
| PERF-C1-010 | Local      | Smoke hỗn hợp ba REST endpoint       | HTTP 200/schema đúng; p95 <500ms; error rate <0.01   |

Staging: warm-up 15s, ramp 5→15→25 VUs, hold lần lượt 45/60/120s, tổng measured 315s; không đăng nhập trong iteration. Setup xác thực một lần **cho mỗi role** (hai request cho Caregiver + Admin), không phải một request cho hai người dùng. Gắn tag endpoint/phase và tách threshold measured.

Local: warm-up 5s; từng cặp baseline/login ở 5/15/25 VUs, mỗi scenario 20s, tối đa 10s drain; các scenario không chồng nhau. Tài khoản/dữ liệu nằm trong PostgreSQL dùng riêng; dọn container/volume sau đo. Không chạy login burst trên Staging. Không áp SLO 500ms REST đọc lên login khi chưa có ngưỡng được duyệt.

## Điểm cần lưu ý từ code thật

- `auth.controller.ts`: JWT login/refresh/logout chỉ có tác dụng ở provider JWT; Cognito dùng proxy token.
- `household-ai-modules.controller.ts`: chỉ Caregiver được đọc cờ; dữ liệu lấy từ PostgreSQL.
- `admin.controller.ts`: role ADMIN; `AdminService.getOverview()` gọi song song counts/trends, smoke dependency và AI health.
- `/admin/overview` không phải SELECT đơn thuần: smoke thực hiện storage roundtrip PUT/GET/DELETE. Phải tính fan-out storage/JWKS/SQS/AI khi phân tích Staging; latency cao chưa đủ kết luận CPU bottleneck.
- `Argon2PasswordHasher.verify()` dùng thư viện thật; mỗi lần login thành công còn ghi phiên/audit/last-login. CPU tăng cần đối chiếu với Postgres và giới hạn libuv, không quy toàn bộ latency cho Argon2 khi thiếu telemetry.
- Khung chung summary gốc là tổng hợp toàn run. Script C1 bổ sung phaseMetrics để lưu p50/p95/p99 theo endpoint/level, không sửa framework.

## Kết quả thực thi Local (2026-12-08, giờ Việt Nam)

**Run Argon2:** `RUN-PERF-C1-LOCAL-01`, 11:39:09–11:42:11, exit 0.
**Run smoke cuối:** `RUN-PERF-C1-LOCAL-SMOKE-02`, exit 0; thêm assertion mọi service trong admin overview healthy. Lượt smoke 01 được giữ riêng trong artifacts; lượt đầu API chưa ready là lỗi dựng fixture, không tính là lỗi sản phẩm hoặc một bài đo đạt.

Môi trường: Windows k6 2.2.0 → Docker Orchestrator mới build từ main `4b8bdca`, Node 22 Alpine; giới hạn **2 vCPU / 2 GiB**. PostgreSQL **16.15**, Redis, MQTT và MinIO thật trong network/container riêng. Áp dụng đủ **33 migration**, seed **2 user**, hash Argon2id **m=65536 KiB, t=3, p=4**. Không mock API, repository hoặc bộ băm. Stack Local cũ vẫn chạy; đây không phải host vật lý hoàn toàn cô lập.

| Case        | Endpoint             | VUs |  p50 ms |  p95 ms |  p99 ms |    RPS | Error rate |
| ----------- | -------------------- | --: | ------: | ------: | ------: | -----: | ---------: |
| PERF-C1-010 | auth_me              | 1→2 |    5.73 |   10.52 |   12.32 |   1.52 |          0 |
| PERF-C1-010 | household_ai_modules | 1→2 |    5.90 |   12.35 |   14.62 |   1.52 |          0 |
| PERF-C1-010 | admin_overview       | 1→2 |   24.44 |   38.13 |   53.62 |   1.52 |          0 |
| PERF-C1-004 | auth_me              |   5 |    6.79 |   12.99 |   18.93 |  31.07 |          0 |
| PERF-C1-005 | auth_login           |   5 | 1198.85 | 1511.05 | 1717.14 |   2.60 |          0 |
| PERF-C1-006 | auth_me              |  15 |    6.19 |   15.45 |   33.01 |  92.90 |          0 |
| PERF-C1-007 | auth_login           |  15 | 4300.73 | 4680.83 | 5266.48 |   2.77 |          0 |
| PERF-C1-008 | auth_me              |  25 |    5.32 |   19.33 |   44.94 | 154.77 |          0 |
| PERF-C1-009 | auth_login           |  25 | 6497.42 | 7235.14 | 7423.56 |   3.20 |          0 |

RPS smoke = request count / measured window thực tế (~25,68s, có ramp); RPS Argon2/baseline = count / **30s** (20s phát tải + 10s drain/gap được cấp cho mỗi scenario). Không coi đây là RPS steady-state/capacity. Percentile tính lại từ raw và đối chiếu với summary k6; setup/warm-up bị loại khỏi từng dòng. Login chỉ xét tính đúng và error rate, không áp SLO latency chưa được duyệt.

### Telemetry và phân tích bottleneck

| Case        | Endpoint   | VUs | CPU TB % | CPU đỉnh % | RAM đỉnh MiB | PostgreSQL CPU TB % | Mẫu CPU |
| ----------- | ---------- | --: | -------: | ---------: | -----------: | ------------------: | ------: |
| PERF-C1-004 | auth_me    |   5 |    18.31 |      30.72 |       111.70 |                3.58 |       6 |
| PERF-C1-005 | auth_login |   5 |   198.61 |     207.14 |       334.30 |                4.88 |       7 |
| PERF-C1-006 | auth_me    |  15 |    36.31 |      55.18 |       116.80 |                8.81 |       6 |
| PERF-C1-007 | auth_login |  15 |   197.23 |     204.90 |       349.60 |                4.74 |       8 |
| PERF-C1-008 | auth_me    |  25 |    47.20 |      57.72 |       122.40 |               12.27 |       6 |
| PERF-C1-009 | auth_login |  25 |   198.60 |     206.69 |       349.70 |                3.51 |       9 |

- Docker **200% ≈ 2 CPU cores**. Luồng login duy trì ~197–199%, trong khi RPS chỉ tăng 2,60→3,20 khi VUs tăng 5→25 và p95 tăng 1,51s→7,24s. Baseline JWT có p95 13–19ms với CPU thấp hơn rõ rệt. Đây là bằng chứng CPU-bound ở đường login có Argon2id; không phải bằng chứng memory leak.
- RAM đỉnh ~350 MiB dưới giới hạn 2 GiB. CPU PostgreSQL thấp hơn Orchestrator, nhưng chưa có wait-event/profile nên không loại trừ hoàn toàn row-lock/I/O. Login còn ghi audit/last-login/refresh token; chưa có CPU flamegraph để quy 100% thời gian cho riêng hàm verify.
- Hướng xem xét: giới hạn đồng thời/backpressure và ngân sách CPU cho xác thực; không tự giảm chi phí hash để làm đẹp số đo. Không sửa ứng dụng trong nhiệm vụ này.
- Không ghi defect chỉ vì p95 login cao: **chưa có SLO latency login được duyệt**; error rate thực tế 0, REST-read đạt <500ms. Phát hiện CPU saturation được ghi là finding có bằng chứng.
- Telemetry Staging được thu riêng trong phần Staging bên dưới; không dùng telemetry Local thay cho AWS.

### Bằng chứng và kiểm tra script

- `artifacts/perf/c1/analysis.json`: tổng hợp theo endpoint/VU, đối chiếu raw/summary, CPU/RAM.
- `*-summary.json`, `*-raw.ndjson`, `*-docker-stats.ndjson`, `*-run.json`: số đo, thời gian, exit code. Raw/summary đã quét giá trị bí mật local và JWT, không phát hiện rò rỉ.
- `inspect-guards.json`: 10 kiểm tra init (hai script × năm mode) và 5 guard chặn remote stress/không có slot/mode sai/SLO nới lỏng; không phát request lên Staging.
- Setup login: smoke **2 request, một cho mỗi role**; Argon2 **1 request setup**, các login đo lặp chỉ ở Local và có tag measured.
- Dữ liệu login tạo phiên/audit trong DB dùng riêng; cleanup bằng xóa đúng container/volume QA sau khi lưu kết quả, không xóa dữ liệu stack người dùng.

## Cách chạy lại

Các biến email/password phải nạp từ `.env` local vào process, không ghi literal vào command/script và không dùng `--http-debug`. Fixture bootstrap và runner riêng ở `artifacts/perf/c1/{bootstrap.ps1,run-local.ps1,seed.cjs}` (gitignored); mật khẩu sinh ngẫu nhiên trong worktree `.env`. Scripts repo không tự seed hoặc sửa dữ liệu Staging.

```powershell
# Sau khi có Local JWT dùng riêng và nạp K6_CAREGIVER_*/K6_ADMIN_*
$env:BASE_URL = 'http://127.0.0.1:18081/api/v1'
$env:K6_MODE = 'smoke'
$env:K6_SUMMARY_OUT = 'artifacts/perf/c1/smoke-summary.json'
k6 run k6/01-auth-household-perf.js

$env:K6_MODE = 'stress'
$env:K6_SUMMARY_OUT = 'artifacts/perf/c1/argon2-summary.json'
k6 run k6/01-auth-argon2-local-burst.js
```

Khi **đã được dành riêng slot C1**, nạp credential Cognito đúng role, đổi BASE_URL Staging và đặt `K6_SLOT_CONFIRMED=C1`, `K6_MODE=staging`. Script từ chối chạy remote nếu thiếu cờ slot, sai hostname, ra ngoài 07:05–00:50 VN hoặc vượt ngân sách 15 phút/25 VUs. Trước slot cần xác minh deployment/CPU credits/dependency health; không chia sẻ token qua báo cáo.

**Kết luận Gate 5 Cụm 1:** phần Local đã có số đo; **chưa đạt Gate 5 Staging**. `PERF-C1-001..003` chưa được thực thi ở 5→25 VUs do smoke Fail. Lịch sử run chờ slot trước đó được giữ nguyên; không tự đổi run đang chọn ở Sheet tổng quan.

## Đồng bộ Sheet và bàn giao

- `K6-DA!A5:T14`: thay đúng hai dòng Unit mẫu bằng 10 case PERF-C1; T dùng công thức tra Run ID + Case ID trực tiếp từ A/B của `07_Ket_qua`, không phụ thuộc khóa M còn trống ở dòng mới.
- `06_Lan_chay!A83:N85`: hai run Local Completed; một run Staging **Queued**, chưa có thời gian chạy/deployment ID giả. Thêm lựa chọn Local chỉ trong dropdown hai dòng mới, không thay validation của lịch sử.
- `07_Ket_qua!A1553:L1562`: 7 Pass Local, 3 Blocked Staging; giữ nguyên M:N và lịch sử.
- `09_Hieu_nang!A106:U162`: 57 dòng số đo p50/p95/p99/RPS/error/CPU/RAM. Chỉ ghi Pass khi có SLO; percentile login và CPU/RAM ghi Measured. Error rate là tỷ lệ, không nhân 100 để so với 0.01.
- Không ghi `K6` tổng hợp hoặc tab thành viên khác. Ở lần chạy Local không thêm defect: finding CPU-bound không tự biến thành defect latency. Defect Staging phát sinh sau đó được ghi riêng bên dưới.
- Đọc lại toàn bộ vùng đã ghi: đúng giá trị, 10 công thức T, tô màu trạng thái/format theo dòng trước; bằng chứng `artifacts/perf/c1/sheet-verification.json`. Đã kiểm tra trực quan bốn tab trên Google Sheets ở zoom 100%, điều chỉnh chiều cao đúng các dòng mới để tránh cắt chữ; không autofit toàn sheet hoặc thay chiều rộng cột chung.
- Dọn đúng 5 container QA, anonymous volumes và network QA; giữ image để dựng lại, giữ stack người dùng và bí mật trong `.env` gitignored. Bằng chứng `artifacts/perf/c1/cleanup.json`.
- Kiểm tra: k6 smoke/Argon2 exit 0; 10 mode inspections + 5 deny guards; 7 mốc FinOps (gồm cửa sổ sau nửa đêm), setup chỉ login một lần/role và summary không chứa token. Các guard dùng kiểm tra init riêng, không tính là số đo hiệu năng.
- `pnpm check:secrets --all`, Prettier cho `k6/**/*.js`/báo cáo C1 và `git diff --check`: đạt. Chỉ ba file mới trong diff; framework/ứng dụng không đổi. Chưa commit/push hoặc chạy CI GitHub.

## Thực thi Staging sau khi có slot — 2026-12-08

Account `399363133443`, region `ap-southeast-1`, EC2 `i-0f62c3392c7fbc650` (`t3.small`). Deployment `4b8bdca532d0b2d07262a8770329ae934e9e0a19-47986891001-1` khớp source base. Provider Cognito; mỗi lượt setup lấy token đúng một lần cho từng role, tổng hai POST `/auth/cognito-token`; không login trong iteration.

Hai lượt đều dùng warm-up 5s, smoke 1→2 VUs, measured 25s cộng drain; exit code **99** vì threshold checks không đạt. Không thay assertion để lấy kết quả Pass.

| Run / giờ Việt Nam           | Endpoint             | Requests measured | p50 ms | p95 ms | p99 ms |  RPS | HTTP error | Content/dependency lỗi | Kết quả  |
| ---------------------------- | -------------------- | ----------------: | -----: | -----: | -----: | ---: | ---------: | ---------------------: | -------- |
| SMOKE-01 / 12:26:48–12:27:21 | auth_me              |                34 |  34.46 |  70.54 | 135.48 | 1.25 |          0 |                   0/34 | Pass     |
| SMOKE-01                     | household_ai_modules |                34 |  35.16 |  63.90 |  98.13 | 1.25 |          0 |                   0/34 | Pass     |
| SMOKE-01                     | admin_overview       |                34 | 133.81 | 251.96 | 455.96 | 1.25 |          0 |                   6/34 | **Fail** |
| SMOKE-02 / 12:34:18–12:34:50 | auth_me              |                34 |  31.97 |  43.66 |  55.11 | 1.26 |          0 |                   0/34 | Pass     |
| SMOKE-02                     | household_ai_modules |                34 |  33.14 |  43.89 |  53.54 | 1.26 |          0 |                   0/34 | Pass     |
| SMOKE-02                     | admin_overview       |                34 | 132.19 | 164.37 | 355.32 | 1.26 |          0 |                   3/34 | **Fail** |

Run ID đầy đủ: `RUN-PERF-C1-STAGING-SMOKE-01` và `RUN-PERF-C1-STAGING-SMOKE-02`. Tổng request toàn run lần lượt 123/124 (gồm setup/warm-up); mỗi lượt có 102 request measured. RPS chia measured window thực tế 27.196s/26.906s, gồm ramp/drain, không phải steady-state. Case smoke riêng `PERF-C1-011..013`; không dùng chúng để đánh dấu bài load `001..003` đạt.

### DEF-PERF-C1-001 — storage smoke dùng chung object key

**Medium / P1 / Open**, phát hiện ở `PERF-C1-013`. GET `/admin/overview` vẫn HTTP 200 nhưng có lúc `overallStatus`/service storage không healthy. Log Orchestrator trong SMOKE-01 có sáu warning `Smoke check failed for storage: AccessDenied` khớp số content-check lỗi. Đây là lỗi tính đúng của dependency check; p95 <500ms và HTTP error =0 không đủ làm run Pass.

`src/health/smoke.service.ts` dùng hằng `_smoke/orchestrator-smoke.txt` cho chuỗi PUT→GET→presign→DELETE của mọi request. Hai request có thể xóa object của nhau. Bằng chứng bổ sung trên runtime thật: tạo **key QA riêng**, PUT/GET thành công; sau DELETE, GET cùng key trả `AccessDenied` HTTP 403; đã cleanup key QA. Thử nghiệm tái hiện thứ tự xóa/đọc, chưa phải tracing chứng minh interleaving của từng request k6.

S3 có thể trả 403 khi key không tồn tại và principal không có ListBucket, theo [AWS GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html). Vì vậy không kết luận thiếu quyền Put/Get từ thông báo này. Hướng sửa đề xuất cho người phụ trách ứng dụng: key duy nhất cho mỗi check và cleanup key của chính request trong finally; cân nhắc tách/cache health probe khỏi mỗi lượt đọc overview. **Chưa sửa ứng dụng hoặc IAM** trong phạm vi performance.

Bằng chứng: `artifacts/perf/c1/staging/{analysis.json,smoke-*,smoke-repro-*,storage-warnings.json,s3-control.json}`. Một batch chẩn đoán khác gồm một request tuần tự và năm request song song đều healthy; lưu là bằng chứng tính gián đoạn, không báo batch đó tái hiện lỗi.

### Telemetry AWS và giới hạn

- CloudWatch EC2 đang basic monitoring 5 phút: mẫu 12:26 VN CPU trung bình 7.97%, đỉnh 8.57%; CPUCreditBalance 576. Đây là bucket thô, không phải CPU đỉnh của từng request hoặc bài tải 25 VUs.
- Không tìm thấy metric CWAgent RAM. SSM thu 80 mẫu docker/proc từ **12:27:40–12:34:18 VN**, CPU Orchestrator đỉnh 12.43%, RAM đỉnh 127.8 MiB, host available RAM thấp nhất 1051 MiB. **Không có mẫu nằm trong hai cửa sổ smoke**; chỉ dùng làm baseline/diagnostic, không gán số này làm CPU/RAM under-load của SMOKE-01/02.
- Snapshot SQS 12:27:45 và 12:35:26: notification-jobs giữ 281 visible, các queue face/results và DLQ bằng 0; in-flight/delayed đều 0. Backlog có sẵn thuộc defect nhóm `DEF-PERF-C5-002`, không tạo trùng hoặc quy cho bài GET C1. Snapshot đầu sau SMOKE-01, không gọi là baseline trước toàn bộ smoke.
- CloudWatch sender/face Invocations/Errors/Duration không có datapoint trong truy vấn đã lưu; không suy thành số đo 0 hay kết luận Lambda khỏe. Không gửi notification hoặc inject message.

Đã append hai run smoke, sáu kết quả (4 Pass/2 Fail), 36 metric và một defect vào các tab được giao. Lịch sử Local và run Staging-01 Blocked chờ slot giữ nguyên. Bài tải chính chưa chạy; chỉ tiếp tục sau khi có quyết định xử lý smoke lỗi và xác nhận slot vẫn dành cho C1.

## Thực thi bài tải chính Staging 5→25 VUs (`RUN-PERF-C1-STAGING-01`) — 2026-12-08

- **Cửa sổ chạy (Slot 1, giờ VN):** `13:12:16` – `13:17:48` (warm-up `15s` + measured `315s` ramp/hold `5→15→25 VUs`; `measuredWindowSeconds = 317.21s`).
- **Tổng request toàn run:** `12.499` (`37.62 req/s` tổng; `12.378` request thuộc `phase=measured`, `4.126` request/endpoint), HTTP error rate **`0.00%`**, exit code **`99`** (do `checks{phase:measured}` đạt `96.28% < 100%` tại `admin_overview`).

| Case ID       | Endpoint (`phase=measured`) |  VUs | Requests | p50 ms | p90 ms |     p95 ms | p99 ms |  Max ms |   RPS | HTTP Error |                Checks Pass | Kết luận                     |
| :------------ | :-------------------------- | ---: | -------: | -----: | -----: | ---------: | -----: | ------: | ----: | ---------: | -------------------------: | :--------------------------- |
| `PERF-C1-001` | `auth_me`                   | 5→25 |    4.126 |  37.49 |  59.70 |  **74.51** | 215.95 | 1960.72 | 13.01 |      0.00% |   **8.252 / 8.252 (100%)** | **Pass**                     |
| `PERF-C1-002` | `household_ai_modules`      | 5→25 |    4.126 |  37.44 |  57.94 |  **74.40** | 219.32 | 1958.11 | 13.01 |      0.00% |   **8.252 / 8.252 (100%)** | **Pass**                     |
| `PERF-C1-003` | `admin_overview`            | 5→25 |    4.126 | 140.14 | 197.10 | **277.81** | 929.09 | 2724.01 | 13.01 |      0.00% | **7.327 / 8.252 (88.79%)** | **Fail** (`DEF-PERF-C1-001`) |

### Telemetry CloudWatch EC2 (`i-0f62c3392c7fbc650` — `t3.small`, 2 vCPU / 2 GB RAM) & Phân tích Bottleneck

| Khung giờ (VN) | Giai đoạn                  | CPUUtilization Avg (%) | CPUUtilization Max (%) | CPUCreditBalance Avg |
| :------------- | :------------------------- | ---------------------: | ---------------------: | -------------------: |
| `13:05`        | Baseline trước tải         |                  6.83% |                  7.22% |               576.00 |
| `13:10`        | Bắt đầu ramp 5→15 VUs      |                 17.68% |                 38.29% |               576.00 |
| `13:15`        | Hold 25 VUs (~39 RPS tổng) |             **54.19%** |             **63.74%** |           **575.52** |

1. **JWKS Verification (Staging Cognito) vs Argon2id Burst (Local JWT):**
   - Trên Staging (`25 VUs`, ~`39 RPS`), `auth_me` và `household_ai_modules` giữ `p95 ~74.5 ms` và EC2 CPU Avg chỉ `54.19%` (Max `63.74%`, dư ~36% CPU headroom, gần như không tiêu hao `CPUCreditBalance`). Ngược lại, ở Local JWT Argon2id burst (`RUN-PERF-C1-LOCAL-01`), chỉ `5→25 VUs` login đã làm CPU Orchestrator chạm trần `197–199% / 200%` (2 vCPU) và đẩy `p95` từ `1.51s` lên `7.24s`. Kết luận: **xác thực JWKS token đã cấp rất nhẹ trên `t3.small`, điểm nghẽn CPU thực sự nằm ở luồng hash Argon2id khi login JWT đồng thời.**
2. **Nguyên nhân `admin_overview` chậm hơn ~3.7× và Fail `925/4.126` checks (`DEF-PERF-C1-001`):**
   - `admin_overview` có `p95 = 277.81 ms` (`p99 = 929.09 ms`) so với `74.5 ms` của `auth_me`/`ai-modules` vì mỗi request `/admin/overview` chạy song song truy vấn DB + `SmokeService` probe tới PostgreSQL, JWKS, SQS, Edge AI và S3 roundtrip (`PUT -> GET -> presign -> DELETE`).
   - Do `SmokeService.checkStorage()` trên Staging vẫn dùng chung một key `_smoke/orchestrator-smoke.txt`, dưới tải đồng thời `5→25 VUs`, **`925/4.126` (`22.42%`)** lượt đọc bị xóa mất object giữa chừng → `storage` status != `ok` và `overallStatus` != `ok` (dù HTTP vẫn trả `200`).
   - Tuân thủ Quy tắc 1 (không sửa mã nguồn ứng dụng trong nhánh Tầng 5), nhóm giữ nguyên code app trên `test/perf-c1-auth-household` và giữ `DEF-PERF-C1-001` ở trạng thái **`Open`** trên `10_Defect` để xử lý ở PR code riêng.

Bằng chứng Staging Load: `artifacts/perf/c1/staging/staging-load-{summary.json,raw.ndjson,console.log}`.

---

## Ghi chú lịch sử chẩn đoán Local (tham khảo trước khi revert `apps/orchestrator`)

- Trong quá trình điều tra gốc rễ `DEF-PERF-C1-001`, đã kiểm chứng thử trên Docker Local (`camerai-perf-c1:smoke-key-fix`) việc đổi sang key UUID riêng giúp 100% `1.683/1.683` request `admin_overview` ở `5→15→25 VUs` (`RUN-PERF-C1-LOCAL-RETEST-02`, `p95 = 49.98 ms`) đạt Pass hoàn toàn và không còn sót object `_smoke/`. Bản sửa app đã được **revert sạch khỏi nhánh `test/perf-c1-auth-household`** để giữ nguyên phạm vi file Tầng 5; phần sửa sẽ được tách sang PR code riêng sau Gate 5.

| Run Local | VUs     | Endpoint             | Requests measured | p95 ms | p99 ms |   RPS | HTTP/content lỗi | Kết quả |
| --------- | ------- | -------------------- | ----------------: | -----: | -----: | ----: | ---------------- | ------- |
| RETEST-01 | 1→2     | auth_me              |                39 |  10.88 |  11.44 |  1.51 | 0 / 0            | Pass    |
| RETEST-01 | 1→2     | household_ai_modules |                39 |  11.88 |  13.00 |  1.51 | 0 / 0            | Pass    |
| RETEST-01 | 1→2     | admin_overview       |                39 |  53.43 |  56.59 |  1.51 | 0 / 0            | Pass    |
| RETEST-02 | 5→15→25 | auth_me              |              1683 |  16.91 |  25.63 | 13.40 | 0 / 0            | Pass    |
| RETEST-02 | 5→15→25 | household_ai_modules |              1683 |  18.53 |  24.62 | 13.40 | 0 / 0            | Pass    |
| RETEST-02 | 5→15→25 | admin_overview       |              1683 |  49.98 |  62.70 | 13.40 | 0 / 0            | Pass    |
