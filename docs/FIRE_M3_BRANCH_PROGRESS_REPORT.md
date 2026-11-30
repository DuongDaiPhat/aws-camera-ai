# Báo cáo Tiến độ & Ngữ cảnh Kỹ thuật Model Lửa (M3) — Nhánh `fix/m3-fire-staging-freshness-and-manifest`

> **Ngày cập nhật:** 30/11/2026  
> **Trọng tâm:** Toàn bộ hiện trạng và thay đổi của **Model Lửa (M3 / US-18)** trên nhánh `fix/m3-fire-staging-freshness-and-manifest` để các AI agent và thành viên tiếp theo đọc là nắm ngay trạng thái và tránh phá vỡ các ràng buộc kỹ thuật.

---

## 1. Trạng thái nhánh & Model Lửa (M3) hiện tại

- **Nhánh:** `fix/m3-fire-staging-freshness-and-manifest` (đã push lên `origin`, chờ review & merge vào `main`).
- **Nền tảng M3 đang có trên `main` (từ PR #54 `9797cf0`):**
  - Stage-1 detector: `fire-smoke-yolo26n-checkpoint-nms-v2.onnx` (`sha256: 2d21e8c8278c2887f3a8e1c0eca4b78218781b9124ce0c5969f5107eab77959c`) + sidecar `.contract.json`.
  - Stage-2 verifier tùy chọn: `fire-verifier-mobilenetv3-v1.onnx` (`sha256: b9d4c2f5c506cbf083e144595c1898677fd05d870f0ea8a213d26dd407905202`), tắt mặc định (`FIRE_VERIFIER_ENABLED=false`).
  - `FireTracker` đã có spatial association, peak-confidence hysteresis (`0.50` / `0.65`) và static light suppression (`0.015` / bypass `0.85`).
- **3 commit đã hoàn thiện trên nhánh này (0 `.env`, 0 file model `.onnx`):**
  1. `98dc279` — `feat(ai): register stage-2 fire verifier metadata and checksum staging`
  2. `56ffa44` — `fix(orchestrator): process freshest queued fire frame and align post-inference freshness budget`
  3. `2552604` — `fix(infra): publish newest fire frame and sync cloud-edge fire runtime config`

---

## 2. Các vấn đề của Model Lửa đã phát hiện & xử lý trên nhánh này

### 2.1. Lỗi `Fire rule/model snapshot mismatch` do lệch env giữa Orchestrator và AI Service

- **Nguyên nhân:** `docker-compose.yml` trước đây chỉ truyền `FIRE_MODEL_VERSION` và các rule `FIRE_*` cho `ai-service` mà không truyền tường minh cho `orchestrator`. Khi 2 container lệch version (`v1` vs `v2`) hoặc lệch rule, `validateFireObservation` tại [`apps/orchestrator/src/fire/fire-evidence.validator.ts`](../apps/orchestrator/src/fire/fire-evidence.validator.ts) từ chối 100% kết quả.
- **Đã sửa:** khai báo tường minh đầy đủ bộ biến `FIRE_*` (`FIRE_MODEL_VERSION`, `FIRE_CONFIDENCE_THRESHOLD`, `FIRE_MIN_CONSECUTIVE_FRAMES`, `FIRE_CONFIRMATION_WINDOW_SECONDS`, `FIRE_MAX_FRAME_GAP_SECONDS`, `FIRE_CLEAR_SECONDS`, `FIRE_REQUEST_TIMEOUT_MS`, `FIRE_FRAME_MAX_AGE_SECONDS`, `FIRE_FRAME_FUTURE_TOLERANCE_SECONDS`) trên cả `frigate`, `ai-service` và `orchestrator` trong [`docker-compose.yml`](../docker-compose.yml).

### 2.2. Vòng xoáy `STALE_FRAME` khiến model nhận ra lửa nhưng không tạo cảnh báo

- **Hiện tượng đo được thực tế:** Stage-1 `v2` nhận ngọn lửa đạt `87.66%` và Stage-2 Verifier chấm `1.0000`, nhưng hệ thống vẫn không báo cháy do `FireProcessorService` liên tục reject `Stale fire frame` và gọi `restartEvidence(state)` xóa chuỗi 3 frame liên tiếp về 0.
- **2 nguyên nhân gốc đã xử lý triệt để:**
  1. **Hàng đợi FIFO đẩy frame cũ vào chạy AI:** Khi `FIRE_SAMPLE_FPS=5` (200ms/frame) nhanh hơn tốc độ suy luận trên CPU (~440ms/frame), cả `FireFramePublisher._run()` (`popleft()`) và `FireFramesConsumer.pump()` (`queue.shift()`) đều lấy frame cũ đã nằm chờ thêm 200–400ms thay vì frame mới nhất.
     - **Đã sửa:** đổi cả [`infra/frigate/frame-metadata/fire_publisher.py`](../infra/frigate/frame-metadata/fire_publisher.py) và [`apps/orchestrator/src/fire/fire-frames.consumer.ts`](../apps/orchestrator/src/fire/fire-frames.consumer.ts) sang lấy **frame mới nhất (`pop()`)**, bỏ frame cũ bị thay thế (cộng đủ vào `queueDroppedFrames`), đồng thời sửa lỗi closure `.finally()` xóa nhầm hàng đợi mới vừa nhận trong `FireFramesConsumer` và sửa lỗi Ruff `FURB162` trong `fire_publisher.py`.
  2. **Kiểm tra lại `isFresh(frame)` (`<= 1s`) sau khi AI inference đã xong:** tại [`apps/orchestrator/src/fire/fire-processor.service.ts`](../apps/orchestrator/src/fire/fire-processor.service.ts), frame vào tươi (`~500ms <= 1000ms`), chạy AI hết `~550ms` (hợp lệ trong `FIRE_REQUEST_TIMEOUT_MS=2000ms`), nhưng bước kiểm tra hậu inference lại so tổng `1050ms <= 1000ms` rồi hủy toàn bộ chuỗi 3 frame.
     - **Đã sửa:** giữ chặt cổng nhận đầu vào `isFresh(frame)` (`<= maxAgeSeconds`), và tách kiểm tra hậu inference sang `isWithinProcessingBudget(frame)` (`<= maxAgeSeconds + timeoutMs / 1000`). Frame cũ đầu vào hoặc phản hồi treo quá hạn vẫn bị chặn nghiêm ngặt.

### 2.3. Chuẩn hóa Stage-2 Verifier & bàn giao triển khai Cloud ↔ Edge

- [`services/ai-service/model-manifest.json`](../services/ai-service/model-manifest.json): đăng ký metadata + SHA-256 của `fire-verifier-mobilenetv3-v1.onnx` dưới khóa `fire.verifier`.
- [`services/ai-service/scripts/prepare_fire_model.py`](../services/ai-service/scripts/prepare_fire_model.py): bổ sung cờ `--verifier` để xác minh checksum/dung lượng và stage Stage-2 Verifier.
- [`.env.example`](../.env.example): điền sẵn `FIRE_VERIFIER_MODEL_SHA256`, cập nhật bộ mặc định phù hợp 2 EC2 / 2 vCPU (`FIRE_SAMPLE_FPS=3`, `FIRE_FRAME_MAX_AGE_SECONDS=2`, `FIRE_MAX_FRAME_GAP_SECONDS=2`, giữ `FIRE_HEALTH_STALE_SECONDS=5`).
- [`docs/sprint-3/US-18_RUNTIME_RUNBOOK.md`](./sprint-3/US-18_RUNTIME_RUNBOOK.md): tổng hợp checklist model, SHA-256 và env cho Staging/Production.

---

## 3. Danh sách 12 file đã sửa trên nhánh này

| Nhóm                  | File                                                   | Tóm tắt thay đổi                                                                          |
| --------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| AI Service            | `services/ai-service/model-manifest.json`              | Thêm `fire.verifier` (`fire-verifier-mobilenetv3-v1.onnx`, SHA-256, shape, size)          |
| AI Service            | `services/ai-service/scripts/prepare_fire_model.py`    | Thêm cờ `--verifier` để verify/stage Stage-2 Verifier                                     |
| AI Service (Test)     | `services/ai-service/tests/test_fire_verifier.py`      | Thêm test kiểm tra metadata `fire.verifier` trong manifest                                |
| Orchestrator          | `apps/orchestrator/src/fire/fire-frames.consumer.ts`   | Lấy frame mới nhất (`queue.pop()`), tính `queueDroppedFrames`, sửa `.finally()`           |
| Orchestrator          | `apps/orchestrator/src/fire/fire-processor.service.ts` | Tách `isWithinProcessingBudget` (`maxAgeSeconds + timeoutMs`) sau inference               |
| Orchestrator (Test)   | `apps/orchestrator/test/fire.spec.ts`                  | Thêm test ngân sách sau inference & chặn phản hồi treo                                    |
| Orchestrator (Test)   | `apps/orchestrator/test/fire-health.spec.ts`           | Thêm test xử lý frame mới nhất sau khi AI bận                                             |
| Frigate Bridge        | `infra/frigate/frame-metadata/fire_publisher.py`       | Lấy frame mới nhất (`pop()`), sửa Ruff `FURB162`                                          |
| Frigate Bridge (Test) | `infra/frigate/frame-metadata/test_fire_publisher.py`  | Thêm test ưu tiên publish frame mới nhất khi worker bị chậm                               |
| Infra / Config        | `.env.example`                                         | Điền `FIRE_VERIFIER_MODEL_SHA256`, cập nhật `FIRE_SAMPLE_FPS=3`, `MAX_AGE=2`, `MAX_GAP=2` |
| Infra / Config        | `docker-compose.yml`                                   | Đồng bộ đầy đủ biến `FIRE_*` giữa `frigate`, `ai-service` và `orchestrator`               |
| Docs                  | `docs/sprint-3/US-18_RUNTIME_RUNBOOK.md`               | Bổ sung mục bàn giao Cloud ↔ Edge Staging/Production                                      |

---

## 4. Kết quả kiểm thử đã xác minh

- **Python AI (`services/ai-service`):** **51/51 test PASS** (đủ 9 file `test_fire*.py`), `prepare_fire_model.py --verifier` khớp SHA-256, `ruff check .` & `ruff format --check .` sạch.
- **Frigate Bridge (`infra/frigate/frame-metadata`):** **24/24 test OK**, `ruff check` sạch.
- **Orchestrator (`apps/orchestrator`):** **9/9 bộ test Fire PASS**, `typecheck` 0 lỗi, `eslint` 0 lỗi.
- **Repo & Bảo mật:** `docker compose config --quiet` 0 lỗi, Prettier sạch, `node tools/scripts/check-secrets.mjs` sạch, `pnpm test:tools` **122/122 PASS**.
- **Chạy thực tế trên Docker local:** recreate `frigate`, `ai-service`, `orchestrator` thành công, `pnpm fire:health` khớp `fire-smoke-yolo26n-checkpoint-nms-v2`, bật webcam test lửa thực tế lên cảnh báo `P0` ổn định.

---

## 5. Các bất biến kỹ thuật của M3 cần bảo vệ (dành cho AI agent sau)

1. **Snapshot match giữa AI & Orchestrator:** [`fire-evidence.validator.ts`](../apps/orchestrator/src/fire/fire-evidence.validator.ts) so khớp cứng `modelVersion`, `thresholdUsed`, `requiredFrames`, `windowSeconds`, `maxFrameGapSeconds`. Sửa 1 bên mà bỏ quên bên kia sẽ reject 100% frame.
2. **Ràng buộc config bắt buộc:**
   - `FIRE_HEALTH_STALE_SECONDS >= FIRE_FRAME_MAX_AGE_SECONDS` (`fire.config.ts`).
   - `FIRE_MAX_FRAME_GAP_SECONDS <= FIRE_CONFIRMATION_WINDOW_SECONDS` (`fire.config.ts`, `config.py`).
   - `FIRE_OUTPUT_CONFIDENCE_FLOOR <= FIRE_CONFIDENCE_THRESHOLD` và `>= 0.10` khớp `.contract.json`.
   - `FIRE_MODEL_SHA256` (64 hex) bắt buộc tại `fire_detector.py`; `FIRE_VERIFIER_MODEL_SHA256` (64 hex) bắt buộc khi `FIRE_VERIFIER_ENABLED=true`.
3. **Giữ nguyên default constructor trong code (`1s`, `QUEUE_PER_CAMERA = 2`):** các unit test hiện có kiểm chứng trực tiếp mặc định này; cấu hình vận hành 2 EC2 được áp qua `.env.example`, `docker-compose.yml`, Edge override và SSM.
4. **Quy tắc test & dev Windows:**
   - Khi commit file `.py`, set `$env:CAMERAI_VENV = "services/ai-service/.venv-311"` để `tools/scripts/py.mjs` chạy đúng Python `3.11.13`.
   - Không commit `.env`, `infra/frigate/config.yml`, hoặc file `*.onnx` / `*.pt`.
   - `FIRE_STATIC_SUPPRESSION_ENABLED=true` sẽ chặn ảnh tĩnh / video pause ở dải confidence `0.50–0.84` — luôn test bằng video lửa thật có chuyển động.

---

## 6. Bước tiếp theo cho Model Lửa (M3)

1. Chờ CI xanh + approve để Squash and Merge PR `fix/m3-fire-staging-freshness-and-manifest` vào `main`.
2. Bàn giao mục **Staging / Production Cloud ↔ Edge handoff (M3)** trong [`docs/sprint-3/US-18_RUNTIME_RUNBOOK.md`](./sprint-3/US-18_RUNTIME_RUNBOOK.md) cùng bộ file model `v2` cho Người 3 (Hạ tầng EC2) đồng bộ lên Edge Staging và Cloud SSM.
3. Nghiệm thu lửa E2E trên `https://argusai-staging.duckdns.org` (`/api/v1/internal/fire/health` = `READY`, video lửa thật → event `FIRE_SMOKE_DETECTED` `P0` + snapshot + clip + SSE + thông báo, không `STALE_FRAME`), sau đó promote cùng cấu hình lên Production.
