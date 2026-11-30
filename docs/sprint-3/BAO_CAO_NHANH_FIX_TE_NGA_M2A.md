# Báo cáo Tổng hợp Thay đổi Nhánh `test/us-17-fall-threshold-validation` (Module Té ngã — M2a)

> **Nhánh:** `test/us-17-fall-threshold-validation` (so với `origin/main`)  
> **Ngày cập nhật:** 30/11/2026  
> **Mục tiêu:** (1) Hoàn thiện & kiểm chứng thực nghiệm thuật toán phát hiện té ngã (kể cả ngã dọc hướng camera) cùng bộ ngưỡng Production; (2) Khắc phục toàn bộ các lỗi code, concurrency và cấu hình khiến Module M2a bị chặn hoặc mất ổn định khi chạy trên môi trường Staging / Production tách Edge EC2 và Cloud EC2.

---

## 1. Tóm tắt nhanh cho Reviewer & Thành viên khác

Nhánh này giải quyết **2 nhóm vấn đề lớn** của Module Phát hiện Té ngã (**M2a**):

1. **Cải tiến thuật toán & Kiểm chứng bộ ngưỡng (`188afd5` → `cb8bcdc`):**
   - Hỗ trợ ổn định **ngã dọc hướng camera** (`AXIAL_FALL_CANDIDATE`, hysteresis góc 3D, kiểm tra `frozen_drop` khi hồi phục) và tránh lỗi `AMBIGUOUS_POSE` trên crop 1 người (`num_poses=1`).
   - Bổ sung bộ script benchmark tự động trên 3 tập dữ liệu chuẩn (795 video) và bộ tài liệu chứng minh ngưỡng, kịch bản demo, hướng dẫn triển khai Production.
2. **Sửa các bug chặn M2a trên Staging/Production & Chống nghẽn Edge 2 vCPU:**
   - Sửa bug `validate-fall-response.ts` khóa cứng `torsoAngleDeg < 30°` (đang âm thầm vứt bỏ các ca ngã dọc `30..59°` từ AI Service).
   - Đồng bộ mặc định `FALL_IMMOBILITY_SECONDS` giữa `ai-service` và `orchestrator` trong `docker-compose.yml` (tránh lệch `15` vs `3` khiến 100% ca `CONFIRMED` bị reject).
   - Thêm hàng đợi tuần tự per-camera ở Orchestrator (`PoseFrameConsumer`) và cơ chế chờ slot ngắn ở AI Service (`/pose/fall`) để tránh dội request `5 FPS` gây `PROVIDER_UNAVAILABLE` / `isReplay=True` trên Edge 2 vCPU.
   - Tách landmarker `num_poses=3` cho nhánh fallback toàn khung hình (cảnh ≥ 2 người), thêm tùy chọn grace ngắn chống reset bộ đếm khi rớt pose 1–2 frame, và dùng `canonicalTrackId` + cấu hình chất lượng JPEG trong `bridge.py`.

---

## 2. Chi tiết các thay đổi theo từng phần

### Phần A — Cải tiến thuật toán & Bộ kiểm chứng ngưỡng (đã commit)

- **Ổn định state machine té ngã ([`fall_tracker.py`](../../services/ai-service/app/services/fall_tracker.py)):**
  - Tách `_is_candidate_posture_abnormal` và `_is_recovered_posture`:
    - Cho phép giữ trạng thái `CANDIDATE` với ca ngã dọc (`is_3d_axial_fall` cho phép `frozen_drop >= -0.10`; thêm `is_3d_axial_hysteresis` cho `torso_angle_3d_deg < 45°`).
    - Chỉ hủy/re-arm `RECOVERED` khi **cả** góc thân `>= FALL_RECOVERY_ANGLE_DEG` (`60°`) **và** trọng tâm đã nhấc lên (`frozen_drop < fall_center_drop_ratio`).
  - Đặt `num_poses=1` cho landmarker mặc định trong [`pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py) để tránh `AMBIGUOUS_POSE` khi crop ROI dính cạnh người khác.
- **Script benchmark & test hồi quy:**
  - [`services/ai-service/scripts/extract_pose_cache.py`](../../services/ai-service/scripts/extract_pose_cache.py), [`benchmark_fall_thresholds.py`](../../services/ai-service/scripts/benchmark_fall_thresholds.py), [`evaluate_recovery_multicam.py`](../../services/ai-service/scripts/evaluate_recovery_multicam.py): trích xuất pose cache và kiểm chứng Precision/Recall trên tập dataset.
  - Bổ sung test ca ngã dọc có `center_y` trôi nhẹ vẫn `CONFIRMED` trong [`test_fall_tracker.py`](../../services/ai-service/tests/test_fall_tracker.py).
- **Tài liệu & Hạ tầng local:**
  - Thêm bộ báo cáo kỹ thuật và hướng dẫn triển khai trong `docs/sprint-3/` (`BAO_CAO_AI_TE_NGA_GIUA_KY.md`, `BAO_CAO_TRIEN_KHAI_PRODUCTION_TE_NGA.md`, `CHUNG_MINH_NGUONG_VA_THUAT_TOAN_TE_NGA.md`, `GIAI_THICH_TRUC_QUAN_CONG_THUC_TE_NGA.md`, `KICH_BAN_QUAY_VIDEO_DEMO_TE_NGA.md`).
  - Cập nhật [`.gitignore`](../../.gitignore) bỏ qua `.venv-*`.

### Phần B — Khắc phục bug chặn luồng E2E & Tối ưu Staging/Production

| Vấn đề trước đây                                                                                                                                                                                                                                | Cách đã sửa                                                                                                                                                                                                                                                                                                                                                          | File liên quan                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Orchestrator chặn ngã dọc (`torsoAngleDeg >= 30°`):** Validator khóa cứng `torsoAngleDeg < 30` (theo rule 2D cũ) nên mọi ca `CONFIRMED` ngã dọc có góc `30..59°` đều bị vứt bỏ âm thầm.                                                       | Cho `isValidFallResponse` nhận `recoveryAngleDeg` (đọc từ `FALL_RECOVERY_ANGLE_DEG`, mặc định `60`) và kiểm tra `0 <= torsoAngleDeg < recoveryAngleDeg`.                                                                                                                                                                                                             | [`validate-fall-response.ts`](../../apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts)<br>[`pose-inference.adapter.ts`](../../apps/orchestrator/src/fall-detection/adapter/pose-inference.adapter.ts)<br>[`fall-incident.coordinator.ts`](../../apps/orchestrator/src/fall-detection/coordinator/fall-incident.coordinator.ts) |
| **Lệch `FALL_IMMOBILITY_SECONDS` giữa `ai-service` (`15`) và `orchestrator` (`3`):** Validator kiểm tra cứng `thresholdSeconds === threshold`, chỉ cần một bên không set env là 100% ca té ngã bị reject.                                       | Đồng bộ fallback mặc định `FALL_IMMOBILITY_SECONDS:-3` cho cả `ai-service` và `orchestrator` trong `docker-compose.yml` (khớp với `config.py`, `coordinator.ts`, `.env.example`), và đưa đầy đủ các biến mới vào compose/env mẫu.                                                                                                                                    | [`docker-compose.yml`](../../docker-compose.yml)<br>[`.env.example`](../../.env.example)                                                                                                                                                                                                                                                            |
| **Nghẽn concurrency & sai thứ tự frame:** MQTT đẩy thẳng `5 FPS` không hàng đợi; AI Service dùng `BoundedSemaphore(2, blocking=False)` nên request thứ 3 nhận ngay `PROVIDER_UNAVAILABLE` hoặc vào `FallTracker` lệch thứ tự (`isReplay=True`). | • `PoseFrameConsumer` áp dụng queue tuần tự per-camera (`QUEUE_PER_CAMERA = 2`, drop frame cũ nhất khi quá tải, giới hạn `POSE_MAX_CONCURRENT_CAMERAS = 2`), kiểm tra lại độ tươi trước khi dispatch và dọn queue ở `onModuleDestroy`.<br>• `POST /pose/fall` chờ slot tối đa `POSE_ACQUIRE_TIMEOUT_SECONDS` (mặc định `0.5s`) trước khi trả `PROVIDER_UNAVAILABLE`. | [`pose-frame.consumer.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.ts)<br>[`pose.py`](../../services/ai-service/app/routers/pose.py)<br>[`config.py`](../../services/ai-service/app/config.py)                                                                                                                      |
| **Rớt 1 frame pose là reset `immobile_seconds = 0.0`:** Khi chuỗi nằm bất động kéo dài 15s (75 frame), chỉ 1 frame nhiễu mất pose là phải đếm lại từ đầu.                                                                                       | Thêm biến `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS` (mặc định `0.0` giữ nguyên chuẩn AC16-3 trên test suite; có thể đặt `0.45s` trên Staging/Prod): tạm giữ (`freeze`) `immobile_seconds` qua dropout ngắn mà không cộng thời gian mù, chỉ reset nếu mất pose vượt grace.                                                                                              | [`config.py`](../../services/ai-service/app/config.py)<br>[`fall_tracker.py`](../../services/ai-service/app/services/fall_tracker.py)                                                                                                                                                                                                               |
| **Fallback full-frame bỏ sót người ngã khi có ≥ 2 người:** `num_poses=1` khi quét toàn ảnh dễ bắt nhầm người đứng rõ hơn.                                                                                                                       | Giữ `_landmarker` (`num_poses=1`) cho crop ROI, tách thêm `_full_frame_landmarker` (`num_poses=3`) chỉ dùng cho `_fallback_full_frame` (đóng cả hai trong `close()`).                                                                                                                                                                                                | [`pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py)                                                                                                                                                                                                                                                                     |
| **Nhảy ID Frigate & Ảnh JPEG quá nặng qua 2 EC2:** Người ngã biến dạng làm Frigate đổi `obj["id"]` (mất baseline đứng), ảnh JPEG quality `98` tốn CPU/băng thông MQTT.                                                                          | `build_pose_frame_header` ưu tiên `canonicalTrackId` (do `TrackStabilizer` gán) thay cho raw `id`; cho phép cấu hình `POSE_JPEG_QUALITY` (mặc định `85`).                                                                                                                                                                                                            | [`bridge.py`](../../infra/frigate/frame-metadata/bridge.py)                                                                                                                                                                                                                                                                                         |

---

## 3. Danh sách File thay đổi trên nhánh

### Backend Orchestrator (`apps/orchestrator`)

- [`src/fall-detection/adapter/validate-fall-response.ts`](../../apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts) & [`pose-inference.adapter.spec.ts`](../../apps/orchestrator/src/fall-detection/adapter/pose-inference.adapter.spec.ts)
- [`src/fall-detection/adapter/pose-inference.adapter.ts`](../../apps/orchestrator/src/fall-detection/adapter/pose-inference.adapter.ts)
- [`src/fall-detection/coordinator/fall-incident.coordinator.ts`](../../apps/orchestrator/src/fall-detection/coordinator/fall-incident.coordinator.ts) & [`fall-incident.coordinator.spec.ts`](../../apps/orchestrator/src/fall-detection/coordinator/fall-incident.coordinator.spec.ts)
- [`src/fall-detection/consumer/pose-frame.consumer.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.ts) & [`pose-frame.consumer.spec.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.spec.ts)
- [`test/qa-fall.spec.ts`](../../apps/orchestrator/test/qa-fall.spec.ts)

### AI Service & Frigate Bridge (`services/ai-service`, `infra/frigate`)

- [`services/ai-service/app/config.py`](../../services/ai-service/app/config.py)
- [`services/ai-service/app/routers/pose.py`](../../services/ai-service/app/routers/pose.py) & [`tests/test_pose_router.py`](../../services/ai-service/tests/test_pose_router.py)
- [`services/ai-service/app/services/fall_tracker.py`](../../services/ai-service/app/services/fall_tracker.py) & [`tests/test_fall_tracker.py`](../../services/ai-service/tests/test_fall_tracker.py)
- [`services/ai-service/app/services/pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py) & [`tests/test_pose_estimator.py`](../../services/ai-service/tests/test_pose_estimator.py)
- [`services/ai-service/scripts/extract_pose_cache.py`](../../services/ai-service/scripts/extract_pose_cache.py), [`benchmark_fall_thresholds.py`](../../services/ai-service/scripts/benchmark_fall_thresholds.py), [`evaluate_recovery_multicam.py`](../../services/ai-service/scripts/evaluate_recovery_multicam.py)
- [`infra/frigate/frame-metadata/bridge.py`](../../infra/frigate/frame-metadata/bridge.py) & [`test_bridge.py`](../../infra/frigate/frame-metadata/test_bridge.py)

### Hạ tầng & Tài liệu

- [`docker-compose.yml`](../../docker-compose.yml), [`.env.example`](../../.env.example), [`.gitignore`](../../.gitignore)
- [`docs/sprint-3/PLAN_FIX_FALL_M2A_STAGING_PROD.md`](./PLAN_FIX_FALL_M2A_STAGING_PROD.md) cùng 5 tài liệu benchmark/triển khai/demo trong [`docs/sprint-3/`](./)

---

## 4. Lưu ý quan trọng khi Deploy lên Staging / Production

1. **GitHub CD chỉ deploy Cloud EC2 (`orchestrator`, `web`, Lambdas), KHÔNG chạm vào Edge EC2:**
   Sau khi PR được merge vào `main`, người phụ trách hạ tầng phải **đồng bộ thủ công** các file đã sửa trong `services/ai-service/` và `infra/frigate/frame-metadata/bridge.py` lên `/opt/camerai-edge`, sau đó rebuild `ai-service` và restart `frigate` qua `/opt/camerai-edge/compose.sh`.
2. **Bắt buộc khớp biến môi trường giữa Cloud SSM và Edge (`.edge.env` / `edge-runtime.override.yml`):**
   - `M2A_ENABLED=true` (cả Edge `ai-service` và Cloud `orchestrator`), `FRIGATE_POSE_FRAMES_ENABLED=true` (Edge `frigate`).
   - `FALL_IMMOBILITY_SECONDS` **phải giống hệt nhau** ở cả Edge và Cloud (ví dụ `15` cho Production, hoặc `5` khi UAT; nếu lệch nhau Orchestrator sẽ reject 100%).
   - `FALL_RECOVERY_ANGLE_DEG=60` ở cả Edge và Cloud.
   - Đảm bảo Edge `ai-service` có đủ bộ ngưỡng tinh chỉnh (`POSE_ROI_PADDING_RATIO=0.20`, `POSE_MIN_VISIBILITY=0.30`, `FALL_HISTORY_FRAME_COUNT=5`, `FALL_HISTORY_MAX_SECONDS=4.0`, `FALL_MOTION_SPEED_THRESHOLD=0.20`, `FALL_MAX_VALID_FRAME_GAP_SECONDS=5.0`, `FALL_MISSING_POSE_GRACE_SECONDS=10`, `POSE_ACQUIRE_TIMEOUT_SECONDS=0.5`, `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS=0.45`) để không rơi về default gắt của `config.py`.
   - Đảm bảo Cloud `orchestrator` đặt `POSE_MAX_STALE_FRAME_SECONDS=3`, `POSE_REQUEST_TIMEOUT_MS=2500`, `POSE_MAX_CONCURRENT_CAMERAS=2` và đồng hồ NTP giữa 2 EC2 lệch `< 200ms`.

---

## 5. Kết quả kiểm thử đã xác minh trên nhánh

- **Python (`services/ai-service/.venv-3.11`):**
  - `ruff check app tests` & `ruff format --check` trên các file sửa: **PASS**.
  - `pytest` (toàn bộ suite `services/ai-service`): **174 passed**, coverage **92.74%**.
  - `unittest discover -s infra/frigate/frame-metadata -p "test_*.py"`: **23 tests OK**.
- **Orchestrator (`apps/orchestrator`):**
  - `pnpm --filter @cam/orchestrator exec jest --runInBand fall pose-frame pose-inference`: **6 suites, 53/53 tests PASS**.
  - `eslint` trên các file `src/fall-detection/**` và `test/qa-fall.spec.ts`: **0 errors**.
  - `prettier --check` trên toàn bộ file đã sửa: **PASS**.
- **Local Docker Compose (`--profile cv`):**
  - Đã rebuild `orchestrator` + recreate `ai-service` / `frigate`, chạy `pnpm db:migrate` (tới `0027_household_ai_modules.sql`), xác nhận `ai-service` (`:8000/health`) và `orchestrator` (`:3001/api/v1/health`) phản hồi `ok`.
