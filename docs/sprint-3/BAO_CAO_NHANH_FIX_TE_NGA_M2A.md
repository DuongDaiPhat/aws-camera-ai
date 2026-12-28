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
    - Cho phép giữ trạng thái `CANDIDATE` với ca ngã dọc (`is_3d_axial_fall` cho phép `frozen_drop >= -0.10`; `is_3d_axial_hysteresis` đồng bộ theo `FALL_RECOVERY_ANGLE_DEG = 60°` kèm ràng buộc `frozen_drop >= fall_center_drop_ratio` để loại bỏ vùng chết `45°–60°`).
    - Chỉ hủy/re-arm `RECOVERED` khi **cả** góc thân `>= FALL_RECOVERY_ANGLE_DEG` (`60°`) **và** trọng tâm đã nhấc lên (`frozen_drop < fall_center_drop_ratio`).
  - Đặt `num_poses=1` cho landmarker mặc định trong [`pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py) để tránh `AMBIGUOUS_POSE` khi crop ROI dính cạnh người khác, đồng thời bổ sung nhánh _guarded containment_ (`containment >= 0.70`, `IoU >= 0.12`, tâm thân trong bbox) để cứu các frame ngã dọc trực diện ~90° bị che thân dưới.
- **Script benchmark & test hồi quy:**
  - [`services/ai-service/scripts/extract_pose_cache.py`](../../services/ai-service/scripts/extract_pose_cache.py), [`benchmark_fall_thresholds.py`](../../services/ai-service/scripts/benchmark_fall_thresholds.py), [`evaluate_recovery_multicam.py`](../../services/ai-service/scripts/evaluate_recovery_multicam.py): trích xuất pose cache và kiểm chứng Precision/Recall trên tập dataset.
  - Bổ sung test ca ngã dọc có `center_y` trôi nhẹ vẫn `CONFIRMED` trong [`test_fall_tracker.py`](../../services/ai-service/tests/unit/pose_fall/test_fall_tracker.py).
- **Tài liệu & Hạ tầng local:**
  - Thêm bộ báo cáo kỹ thuật và hướng dẫn triển khai trong `docs/sprint-3/` (`BAO_CAO_AI_TE_NGA_GIUA_KY.md`, `BAO_CAO_TRIEN_KHAI_PRODUCTION_TE_NGA.md`, `CHUNG_MINH_NGUONG_VA_THUAT_TOAN_TE_NGA.md`, `GIAI_THICH_TRUC_QUAN_CONG_THUC_TE_NGA.md`, `KICH_BAN_QUAY_VIDEO_DEMO_TE_NGA.md`).
  - Cập nhật [`.gitignore`](../../.gitignore) bỏ qua `.venv-*`.

### Phần B — Khắc phục bug chặn luồng E2E & Tối ưu Staging/Production

| Vấn đề trước đây                                                                                                                                                                                                                                                             | Cách đã sửa                                                                                                                                                                                                                                                                                                                                                          | File liên quan                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Orchestrator chặn ngã dọc (`torsoAngleDeg >= 30°` và crop hẹp `>= 60°`):** Validator trước đây khóa cứng `torsoAngleDeg < 30` (rồi `< 60` mà bỏ qua `centerDropRatio`) nên các ca `CONFIRMED` ngã dọc có góc `>= 60°` khi `centerDropRatio >= 0.20` vẫn bị vứt bỏ âm thầm. | Đồng bộ `hasFallenPosture` trong `isValidFallResponse`: nhận cả `FALL_RECOVERY_ANGLE_DEG` (mặc định `60`) và `FALL_CENTER_DROP_RATIO` (mặc định `0.20`, hợp lệ `(0, 1]`), chấp nhận `0 <= torsoAngleDeg < recoveryAngleDeg` **hoặc** `torsoAngleDeg <= 90` kèm `centerDropRatio >= centerDropThreshold` (khớp phủ định `_is_recovered_posture`).                     | [`validate-fall-response.ts`](../../apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts)<br>[`pose-inference.adapter.ts`](../../apps/orchestrator/src/fall-detection/adapter/pose-inference.adapter.ts)<br>[`fall-incident.coordinator.ts`](../../apps/orchestrator/src/fall-detection/coordinator/fall-incident.coordinator.ts) |
| **Lệch `FALL_IMMOBILITY_SECONDS` giữa `ai-service` (`15`) và `orchestrator` (`3`):** Validator kiểm tra cứng `thresholdSeconds === threshold`, chỉ cần một bên không set env là 100% ca té ngã bị reject.                                                                    | Đồng bộ fallback mặc định `FALL_IMMOBILITY_SECONDS:-3` cho cả `ai-service` và `orchestrator` trong `docker-compose.yml` (khớp với `config.py`, `coordinator.ts`, `.env.example`), và đưa đầy đủ các biến mới vào compose/env mẫu.                                                                                                                                    | [`docker-compose.yml`](../../docker-compose.yml)<br>[`.env.example`](../../.env.example)                                                                                                                                                                                                                                                            |
| **Nghẽn concurrency & sai thứ tự frame:** MQTT đẩy thẳng `5 FPS` không hàng đợi; AI Service dùng `BoundedSemaphore(2, blocking=False)` nên request thứ 3 nhận ngay `PROVIDER_UNAVAILABLE` hoặc vào `FallTracker` lệch thứ tự (`isReplay=True`).                              | • `PoseFrameConsumer` áp dụng queue tuần tự per-camera (`QUEUE_PER_CAMERA = 2`, drop frame cũ nhất khi quá tải, giới hạn `POSE_MAX_CONCURRENT_CAMERAS = 2`), kiểm tra lại độ tươi trước khi dispatch và dọn queue ở `onModuleDestroy`.<br>• `POST /pose/fall` chờ slot tối đa `POSE_ACQUIRE_TIMEOUT_SECONDS` (mặc định `0.5s`) trước khi trả `PROVIDER_UNAVAILABLE`. | [`pose-frame.consumer.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.ts)<br>[`pose.py`](../../services/ai-service/app/routers/pose.py)<br>[`config.py`](../../services/ai-service/app/config.py)                                                                                                                      |
| **Rớt 1 frame pose là reset `immobile_seconds = 0.0`:** Khi chuỗi nằm bất động kéo dài 15s (75 frame), chỉ 1 frame nhiễu mất pose là phải đếm lại từ đầu.                                                                                                                    | Thêm biến `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS` (mặc định `0.0` giữ nguyên chuẩn AC16-3 trên test suite; có thể đặt `0.45s` trên Staging/Prod): tạm giữ (`freeze`) `immobile_seconds` qua dropout ngắn mà không cộng thời gian mù, chỉ reset nếu mất pose vượt grace.                                                                                              | [`config.py`](../../services/ai-service/app/config.py)<br>[`fall_tracker.py`](../../services/ai-service/app/services/fall_tracker.py)                                                                                                                                                                                                               |
| **Fallback full-frame bỏ sót người ngã khi có ≥ 2 người:** `num_poses=1` khi quét toàn ảnh dễ bắt nhầm người đứng rõ hơn.                                                                                                                                                    | Giữ `_landmarker` (`num_poses=1`) cho crop ROI, tách thêm `_full_frame_landmarker` (`num_poses=3`) chỉ dùng cho `_fallback_full_frame` (đóng cả hai trong `close()`).                                                                                                                                                                                                | [`pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py)                                                                                                                                                                                                                                                                     |
| **Nhảy ID Frigate & Ảnh JPEG quá nặng qua 2 EC2:** Người ngã biến dạng làm Frigate đổi `obj["id"]` (mất baseline đứng), ảnh JPEG quality `98` tốn CPU/băng thông MQTT.                                                                                                       | `build_pose_frame_header` ưu tiên `canonicalTrackId` (do `TrackStabilizer` gán) thay cho raw `id`; cho phép cấu hình `POSE_JPEG_QUALITY` (mặc định `85`).                                                                                                                                                                                                            | [`bridge.py`](../../infra/frigate/frame-metadata/bridge.py)                                                                                                                                                                                                                                                                                         |

---

## 3. Danh sách File thay đổi trên nhánh

### Backend Orchestrator (`apps/orchestrator`)

- [`src/fall-detection/adapter/validate-fall-response.ts`](../../apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts) & [`pose-inference.adapter.spec.ts`](../../apps/orchestrator/test/unit/fall-detection/pose-inference.adapter.spec.ts)
- [`src/fall-detection/adapter/pose-inference.adapter.ts`](../../apps/orchestrator/src/fall-detection/adapter/pose-inference.adapter.ts)
- [`src/fall-detection/coordinator/fall-incident.coordinator.ts`](../../apps/orchestrator/src/fall-detection/coordinator/fall-incident.coordinator.ts) & [`fall-incident.coordinator.spec.ts`](../../apps/orchestrator/test/unit/fall-detection/fall-incident.coordinator.spec.ts)
- [`src/fall-detection/consumer/pose-frame.consumer.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.ts) & [`pose-frame.consumer.spec.ts`](../../apps/orchestrator/test/unit/fall-detection/pose-frame.consumer.spec.ts)
- [`test/unit/fall-detection/qa-fall.spec.ts`](../../apps/orchestrator/test/unit/fall-detection/qa-fall.spec.ts)

### AI Service & Frigate Bridge (`services/ai-service`, `infra/frigate`)

- [`services/ai-service/app/config.py`](../../services/ai-service/app/config.py)
- [`services/ai-service/app/routers/pose.py`](../../services/ai-service/app/routers/pose.py) & [`tests/unit/pose_fall/test_pose_router.py`](../../services/ai-service/tests/unit/pose_fall/test_pose_router.py)
- [`services/ai-service/app/services/fall_tracker.py`](../../services/ai-service/app/services/fall_tracker.py) & [`tests/unit/pose_fall/test_fall_tracker.py`](../../services/ai-service/tests/unit/pose_fall/test_fall_tracker.py)
- [`services/ai-service/app/services/pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py) & [`tests/integration/pose_fall/test_pose_estimator.py`](../../services/ai-service/tests/integration/pose_fall/test_pose_estimator.py)
- [`services/ai-service/scripts/extract_pose_cache.py`](../../services/ai-service/scripts/extract_pose_cache.py), [`benchmark_fall_thresholds.py`](../../services/ai-service/scripts/benchmark_fall_thresholds.py), [`evaluate_recovery_multicam.py`](../../services/ai-service/scripts/evaluate_recovery_multicam.py)
- [`infra/frigate/frame-metadata/bridge.py`](../../infra/frigate/frame-metadata/bridge.py) & [`test_bridge.py`](../../infra/frigate/frame-metadata/test_bridge.py)

### Hạ tầng & Tài liệu

- [`docker-compose.yml`](../../docker-compose.yml), [`.env.example`](../../.env.example), [`.gitignore`](../../.gitignore)
- [`docs/sprint-3/PLAN_FIX_FALL_M2A_STAGING_PROD.md`](./PLAN_FIX_FALL_M2A_STAGING_PROD.md) cùng 5 tài liệu benchmark/triển khai/demo trong [`docs/sprint-3/`](./)

---

## 4. Hướng dẫn cấu hình toàn bộ khi Deploy lên Staging / Production

### 4.1. Kiến trúc triển khai & nguyên tắc bắt buộc

1. **GitHub CD chỉ deploy Cloud EC2 (`orchestrator`, `web`, Lambdas), KHÔNG chạm vào Edge EC2:**
   Sau khi PR được merge vào `main`, người phụ trách hạ tầng phải **đồng bộ thủ công** các file đã sửa trong `services/ai-service/` và `infra/frigate/frame-metadata/bridge.py` lên `/opt/camerai-edge`, sau đó rebuild `ai-service` và restart `frigate` qua `/opt/camerai-edge/compose.sh`.
2. **Bắt buộc khớp cấu hình giữa Cloud SSM và Edge (`.edge.env` / `edge-runtime.override.yml`):**
   - `M2A_ENABLED=true` (cả Edge `ai-service` và Cloud `orchestrator`), `FRIGATE_POSE_FRAMES_ENABLED=true` (Edge `frigate`).
   - `FALL_IMMOBILITY_SECONDS` **phải giống hệt nhau** ở cả Edge và Cloud (ví dụ `5` cho Staging/UAT hoặc `15` cho Production). Nếu lệch dù chỉ 1 giây, Orchestrator sẽ reject 100% cảnh báo `CONFIRMED` vì kiểm tra `data.thresholdSeconds === threshold`.
   - `FALL_RECOVERY_ANGLE_DEG=60` và `FALL_CENTER_DROP_RATIO=0.20` ở cả Edge và Cloud.
   - `AI_INTERNAL_TOKEN` ở Cloud `orchestrator` và Edge `ai-service` phải trùng khớp (giữ secret hiện tại trên từng môi trường, không commit vào Git).
   - Đồng hồ NTP giữa Edge EC2 và Cloud EC2 phải đồng bộ lệch `< 200ms` để kiểm tra `POSE_MAX_STALE_FRAME_SECONDS` chính xác.
   - Trên Edge `ai-service`, phải khai báo đầy đủ bộ ngưỡng tinh chỉnh thay vì bỏ trống — nếu bỏ trống sẽ rơi về giá trị mặc định chặt của `config.py`.

---

### 4.2. Bảng đối chiếu toàn bộ biến môi trường M2a (Local Default vs Staging / Production)

> Ký hiệu trạng thái: **`[MỚI]`** biến bổ sung ở nhánh này · **`[ĐỒNG BỘ]`** biến đồng bộ lại giữa Edge & Cloud · **`[TINH CHỈNH]`** biến đã đổi/bổ sung default trong `.env.example` hoặc `docker-compose.yml`.

#### A. Edge `frigate` (`.edge.env` / `edge-runtime.override.yml`)

| Biến môi trường                            | Trạng thái     | Default (Code / `.env.example` / Compose)               | Staging / Production          | Ghi chú                                                          |
| ------------------------------------------ | -------------- | ------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| `FRIGATE_POSE_FRAMES_ENABLED`              | `[TINH CHỈNH]` | `false` (compose/code)                                  | `true`                        | Bật gửi frame sang MQTT cho pipeline pose                        |
| `FRIGATE_FACE_FRAMES_ENABLED`              | Hiện có        | `true`                                                  | `true`                        | `bridge.py` đang OR flag này với `FRIGATE_POSE_FRAMES_ENABLED`   |
| `POSE_SAMPLE_FPS` / `FRIGATE_POSE_MAX_FPS` | `[TINH CHỈNH]` | `5` (`POSE_SAMPLE_FPS` map sang `FRIGATE_POSE_MAX_FPS`) | `5`                           | Nên set cả `FRIGATE_POSE_MAX_FPS=5` nếu `edge-compose` không map |
| `POSE_JPEG_QUALITY`                        | **`[MỚI]`**    | `85`                                                    | `85`                          | Chất lượng JPEG encode pose frame (`bridge.py`)                  |
| `FRIGATE_FRAME_OBJECT_MAX_AGE_SECONDS`     | Hiện có        | `0.25` (code/`.env.example`) / `2.0` (compose)          | `2.0`                         | Tuổi tối đa của detection cached trong bridge                    |
| `FRIGATE_TRACK_STABILIZER_ENABLED`         | Hiện có        | `true`                                                  | `true`                        | Bật ổn định `track_id`                                           |
| `MQTT_TOPIC_POSE_FRAMES`                   | Hiện có        | `frigate/camerai/pose/frames`                           | `frigate/camerai/pose/frames` | Phải khớp topic Orchestrator subscribe                           |

#### B. Edge `ai-service` (`.edge.env` / `edge-runtime.override.yml`)

| Biến môi trường                         | Trạng thái                 | Default (`config.py` / `.env.example` / Compose)     | Staging / Production                    | Ghi chú                                                         |
| --------------------------------------- | -------------------------- | ---------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------- |
| `M2A_ENABLED`                           | Hiện có                    | `false`                                              | `true`                                  | Bật endpoint `/api/v1/pose/fall`                                |
| `POSE_MODEL_PATH`                       | Hiện có                    | `artifacts/models/pose_landmarker_lite.task` (code)  | `/app/models/pose_landmarker_lite.task` | Đường dẫn model MediaPipe đã mount trong container              |
| `POSE_MODEL_VERSION`                    | Hiện có                    | `pose-landmarker-lite-v1`                            | `pose-landmarker-lite-v1`               | Metadata version gắn vào response                               |
| `POSE_MIN_VISIBILITY`                   | `[TINH CHỈNH]`             | `0.30` (đã cập nhật từ `0.60`; code chặn `<= 0.30`)  | `0.30`                                  | Ngưỡng visibility keypoint                                      |
| `POSE_MIN_ASSOCIATION_IOU`              | Hiện có                    | `0.30`                                               | `0.30`                                  | IoU tối thiểu để ghép bbox với pose                             |
| `POSE_ROI_PADDING_RATIO`                | Hiện có                    | `0.10` (code/`.env.example`) / `0.20` (compose)      | `0.20`                                  | Padding ROI giúp landmarker nhận đủ cơ thể                      |
| `FALL_HISTORY_FRAME_COUNT`              | Hiện có                    | `10` (code/`.env.example`) / `5` (compose)           | `5`                                     | Số frame lịch sử tối thiểu                                      |
| `FALL_HISTORY_MAX_SECONDS`              | Hiện có                    | `3.0` (code/`.env.example`) / `4.0` (compose)        | `4.0`                                   | Cửa sổ thời gian lịch sử tư thế                                 |
| `FALL_TORSO_ANGLE_THRESHOLD_DEG`        | Hiện có                    | `30`                                                 | `30`                                    | Góc nghiêng thân người xác định ngã                             |
| `FALL_TORSO_SHRINK_RATIO`               | **`[MỚI ở .env.example]`** | `0.55`                                               | `0.55`                                  | Tỷ lệ co ngắn chiều cao thân người                              |
| `FALL_ASPECT_RATIO_THRESHOLD`           | **`[MỚI ở .env.example]`** | `0.90`                                               | `0.90`                                  | Ngưỡng aspect ratio bbox (`w/h`)                                |
| `FALL_CENTER_DROP_RATIO`                | Hiện có                    | `0.20`                                               | `0.20`                                  | Tỷ lệ hạ thấp tâm người                                         |
| `FALL_MOTION_SPEED_THRESHOLD`           | Hiện có                    | `0.05` (code/`.env.example`) / `0.20` (compose)      | `0.20`                                  | Ngưỡng vận tốc được xem là bất động                             |
| `FALL_MAX_VALID_FRAME_GAP_SECONDS`      | Hiện có                    | `0.60` (code/`.env.example`) / `5.0` (compose)       | `5.0`                                   | Khoảng cách frame hợp lệ tối đa                                 |
| `FALL_MISSING_POSE_GRACE_SECONDS`       | Hiện có                    | `5.0` (code/`.env.example`) / `10` (compose)         | `10`                                    | Grace period khi mất pose trước khi reset track                 |
| `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS` | **`[MỚI]`**                | `0.0` (giữ strict cho unit test)                     | `0.45`                                  | Đóng băng bộ đếm bất động tối đa `0.45s` khi mất pose 1–2 frame |
| `FALL_RECOVERY_ANGLE_DEG`               | `[ĐỒNG BỘ]`                | `60`                                                 | `60`                                    | Góc đứng dậy để tính là đã hồi phục                             |
| `FALL_CANDIDATE_MAX_SECONDS`            | Hiện có                    | `60`                                                 | `60`                                    | TTL tối đa của trạng thái `FALL_CANDIDATE`                      |
| `FALL_IMMOBILITY_SECONDS`               | `[ĐỒNG BỘ]`                | `3` (đồng bộ ở `config.py`, compose, `.env.example`) | `5` (Staging UAT) / `15` (Prod)         | **Bắt buộc bằng đúng Cloud `orchestrator`**                     |
| `POSE_TRACK_TTL_SECONDS`                | Hiện có                    | `60`                                                 | `60`                                    | TTL dọn track idle                                              |
| `POSE_MAX_CONCURRENT_REQUESTS`          | Hiện có                    | `2`                                                  | `2`                                     | Giới hạn request `/pose/fall` đồng thời                         |
| `POSE_ACQUIRE_TIMEOUT_SECONDS`          | **`[MỚI]`**                | `0.5`                                                | `0.5`                                   | Chờ slot thay vì trả `429` ngay                                 |
| `POSE_MAX_TRACKS`                       | Hiện có                    | `128`                                                | `128`                                   | Số track tối đa lưu trong RAM                                   |
| `POSE_MAX_IMAGE_BYTES`                  | Hiện có                    | `1048576`                                            | `1048576`                               | Giới hạn kích thước ảnh `1 MiB`                                 |
| `POSE_MAX_IMAGE_PIXELS`                 | Hiện có                    | `2073600`                                            | `2073600`                               | Giới hạn độ phân giải (`1920x1080`)                             |
| `POSE_REQUEST_TIMEOUT_MS`               | Hiện có                    | `2000`                                               | `2000`                                  | Budget timeout xử lý nội bộ tại AI Service                      |
| `POSE_TRACK_SWEEP_INTERVAL_MS`          | Hiện có                    | `250`                                                | `250`                                   | Chu kỳ sweep các track hết hạn                                  |
| `AI_INTERNAL_TOKEN`                     | Hiện có (Secret)           | `<local-dev-token>`                                  | `<giữ secret môi trường>`               | Phải khớp với `orchestrator`                                    |

#### C. Cloud `orchestrator` (SSM `/camerai/<env>/runtime-env`)

| Biến môi trường                | Trạng thái                 | Default (Code / Compose)                        | Staging / Production            | Ghi chú                                       |
| ------------------------------ | -------------------------- | ----------------------------------------------- | ------------------------------- | --------------------------------------------- |
| `M2A_ENABLED`                  | Hiện có                    | `false`                                         | `true`                          | Bật `PoseFrameConsumer` trên Orchestrator     |
| `AI_SERVICE_URL`               | Hiện có                    | `http://ai-service:8000`                        | `http://<EDGE_PRIVATE_IP>:8000` | Endpoint Edge AI Service trên Staging/Prod    |
| `AI_INTERNAL_TOKEN`            | Hiện có (Secret)           | `<local-dev-token>`                             | `<giữ secret môi trường>`       | Khớp Edge `ai-service`                        |
| `FALL_IMMOBILITY_SECONDS`      | `[ĐỒNG BỘ]`                | `3` (đã đồng bộ từ `15` ở code / `5` ở compose) | `5` (Staging UAT) / `15` (Prod) | **Bắt buộc bằng đúng Edge `ai-service`**      |
| `FALL_RECOVERY_ANGLE_DEG`      | **`[MỚI ở Orchestrator]`** | `60`                                            | `60`                            | Ngưỡng hồi phục khớp với AI Service           |
| `FALL_CENTER_DROP_RATIO`       | **`[ĐỒNG BỘ]`**            | `0.20`                                          | `0.20`                          | Ngưỡng hạ trọng tâm khớp AI Service (`>0..1`) |
| `POSE_MAX_STALE_FRAME_SECONDS` | Hiện có                    | `1` (code/compose)                              | `3`                             | Chịu độ trễ mạng liên EC2 (cần NTP `< 200ms`) |
| `POSE_REQUEST_TIMEOUT_MS`      | Hiện có                    | `2000` (code) / `2500` (compose)                | `2500`                          | Lớn hơn AI Service (`2000ms`) để trừ RTT mạng |
| `POSE_MAX_CONCURRENT_CAMERAS`  | **`[MỚI]`**                | `2`                                             | `2`                             | Số camera gọi pose song song tối đa ở Cloud   |
| `MQTT_TOPIC_POSE_FRAMES`       | Hiện có                    | `frigate/camerai/pose/frames`                   | `frigate/camerai/pose/frames`   | Topic nhận pose frame từ Edge Bridge          |

---

### 4.3. Snippet cấu hình mẫu để copy lên Staging / Production

#### 1) Edge `.edge.env` — block `frigate`

```dotenv
FRIGATE_POSE_FRAMES_ENABLED=true
FRIGATE_FACE_FRAMES_ENABLED=true
POSE_SAMPLE_FPS=5
FRIGATE_POSE_MAX_FPS=5
POSE_JPEG_QUALITY=85
FRIGATE_FRAME_OBJECT_MAX_AGE_SECONDS=2.0
FRIGATE_TRACK_STABILIZER_ENABLED=true
MQTT_TOPIC_POSE_FRAMES=frigate/camerai/pose/frames
```

#### 2) Edge `.edge.env` — block `ai-service`

```dotenv
M2A_ENABLED=true
POSE_MODEL_PATH=/app/models/pose_landmarker_lite.task
POSE_MODEL_VERSION=pose-landmarker-lite-v1

# Ngưỡng nhận diện & ghép keypoint
POSE_MIN_VISIBILITY=0.30
POSE_MIN_ASSOCIATION_IOU=0.30
POSE_ROI_PADDING_RATIO=0.20

# Ngưỡng phát hiện té ngã (Production: FALL_IMMOBILITY_SECONDS=15 | Staging UAT: 5)
FALL_IMMOBILITY_SECONDS=15
FALL_RECOVERY_ANGLE_DEG=60
FALL_HISTORY_FRAME_COUNT=5
FALL_HISTORY_MAX_SECONDS=4.0
FALL_TORSO_ANGLE_THRESHOLD_DEG=30
FALL_TORSO_SHRINK_RATIO=0.55
FALL_ASPECT_RATIO_THRESHOLD=0.90
FALL_CENTER_DROP_RATIO=0.20
FALL_MOTION_SPEED_THRESHOLD=0.20
FALL_MAX_VALID_FRAME_GAP_SECONDS=5.0
FALL_MISSING_POSE_GRACE_SECONDS=10
FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS=0.45
FALL_CANDIDATE_MAX_SECONDS=60

# Concurrency, memory & timeout guard
POSE_TRACK_TTL_SECONDS=60
POSE_MAX_CONCURRENT_REQUESTS=2
POSE_ACQUIRE_TIMEOUT_SECONDS=0.5
POSE_MAX_TRACKS=128
POSE_MAX_IMAGE_BYTES=1048576
POSE_MAX_IMAGE_PIXELS=2073600
POSE_REQUEST_TIMEOUT_MS=2000
POSE_TRACK_SWEEP_INTERVAL_MS=250

# Secret nội bộ (giữ nguyên giá trị khớp với Cloud Orchestrator, không commit)
AI_INTERNAL_TOKEN=<REPLACE_WITH_ENV_SECRET>
```

#### 3) Cloud `orchestrator` — SSM `/camerai/<env>/runtime-env`

```dotenv
M2A_ENABLED=true
AI_SERVICE_URL=http://<EDGE_PRIVATE_IP>:8000
AI_INTERNAL_TOKEN=<REPLACE_WITH_ENV_SECRET>

# Production: FALL_IMMOBILITY_SECONDS=15 | Staging UAT: 5 (PHẢI KHỚP EDGE)
FALL_IMMOBILITY_SECONDS=15
FALL_RECOVERY_ANGLE_DEG=60
FALL_CENTER_DROP_RATIO=0.20

POSE_MAX_STALE_FRAME_SECONDS=3
POSE_REQUEST_TIMEOUT_MS=2500
POSE_MAX_CONCURRENT_CAMERAS=2
MQTT_TOPIC_POSE_FRAMES=frigate/camerai/pose/frames
```

---

## 5. Kết quả kiểm thử đã xác minh trên nhánh (sau rebase `4aea7e0`)

> Ký hiệu trạng thái: **`[MỚI]`** biến bổ sung ở nhánh này · **`[ĐỒNG BỘ]`** biến đồng bộ lại giữa Edge & Cloud · **`[TINH CHỈNH]`** biến đã đổi/bổ sung default trong `.env.example` hoặc `docker-compose.yml`.

#### A. Edge `frigate` (`.edge.env` / `edge-runtime.override.yml`)

| Biến môi trường                            | Trạng thái     | Default (Code / `.env.example` / Compose)               | Staging / Production          | Ghi chú                                                          |
| ------------------------------------------ | -------------- | ------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| `FRIGATE_POSE_FRAMES_ENABLED`              | `[TINH CHỈNH]` | `false` (compose/code)                                  | `true`                        | Bật gửi frame sang MQTT cho pipeline pose                        |
| `FRIGATE_FACE_FRAMES_ENABLED`              | Hiện có        | `true`                                                  | `true`                        | `bridge.py` đang OR flag này với `FRIGATE_POSE_FRAMES_ENABLED`   |
| `POSE_SAMPLE_FPS` / `FRIGATE_POSE_MAX_FPS` | `[TINH CHỈNH]` | `5` (`POSE_SAMPLE_FPS` map sang `FRIGATE_POSE_MAX_FPS`) | `5`                           | Nên set cả `FRIGATE_POSE_MAX_FPS=5` nếu `edge-compose` không map |
| `POSE_JPEG_QUALITY`                        | **`[MỚI]`**    | `85`                                                    | `85`                          | Chất lượng JPEG encode pose frame (`bridge.py`)                  |
| `FRIGATE_FRAME_OBJECT_MAX_AGE_SECONDS`     | Hiện có        | `0.25` (code/`.env.example`) / `2.0` (compose)          | `2.0`                         | Tuổi tối đa của detection cached trong bridge                    |
| `FRIGATE_TRACK_STABILIZER_ENABLED`         | Hiện có        | `true`                                                  | `true`                        | Bật ổn định `track_id`                                           |
| `MQTT_TOPIC_POSE_FRAMES`                   | Hiện có        | `frigate/camerai/pose/frames`                           | `frigate/camerai/pose/frames` | Phải khớp topic Orchestrator subscribe                           |

#### B. Edge `ai-service` (`.edge.env` / `edge-runtime.override.yml`)

| Biến môi trường                         | Trạng thái                 | Default (`config.py` / `.env.example` / Compose)     | Staging / Production                    | Ghi chú                                                         |
| --------------------------------------- | -------------------------- | ---------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------- |
| `M2A_ENABLED`                           | Hiện có                    | `false`                                              | `true`                                  | Bật endpoint `/api/v1/pose/fall`                                |
| `POSE_MODEL_PATH`                       | Hiện có                    | `artifacts/models/pose_landmarker_lite.task` (code)  | `/app/models/pose_landmarker_lite.task` | Đường dẫn model MediaPipe đã mount trong container              |
| `POSE_MODEL_VERSION`                    | Hiện có                    | `pose-landmarker-lite-v1`                            | `pose-landmarker-lite-v1`               | Metadata version gắn vào response                               |
| `POSE_MIN_VISIBILITY`                   | `[TINH CHỈNH]`             | `0.30` (đã cập nhật từ `0.60`; code chặn `<= 0.30`)  | `0.30`                                  | Ngưỡng visibility keypoint                                      |
| `POSE_MIN_ASSOCIATION_IOU`              | Hiện có                    | `0.30`                                               | `0.30`                                  | IoU tối thiểu để ghép bbox với pose                             |
| `POSE_ROI_PADDING_RATIO`                | Hiện có                    | `0.10` (code/`.env.example`) / `0.20` (compose)      | `0.20`                                  | Padding ROI giúp landmarker nhận đủ cơ thể                      |
| `FALL_HISTORY_FRAME_COUNT`              | Hiện có                    | `10` (code/`.env.example`) / `5` (compose)           | `5`                                     | Số frame lịch sử tối thiểu                                      |
| `FALL_HISTORY_MAX_SECONDS`              | Hiện có                    | `3.0` (code/`.env.example`) / `4.0` (compose)        | `4.0`                                   | Cửa sổ thời gian lịch sử tư thế                                 |
| `FALL_TORSO_ANGLE_THRESHOLD_DEG`        | Hiện có                    | `30`                                                 | `30`                                    | Góc nghiêng thân người xác định ngã                             |
| `FALL_TORSO_SHRINK_RATIO`               | **`[MỚI ở .env.example]`** | `0.55`                                               | `0.55`                                  | Tỷ lệ co ngắn chiều cao thân người                              |
| `FALL_ASPECT_RATIO_THRESHOLD`           | **`[MỚI ở .env.example]`** | `0.90`                                               | `0.90`                                  | Ngưỡng aspect ratio bbox (`w/h`)                                |
| `FALL_CENTER_DROP_RATIO`                | Hiện có                    | `0.20`                                               | `0.20`                                  | Tỷ lệ hạ thấp tâm người                                         |
| `FALL_MOTION_SPEED_THRESHOLD`           | Hiện có                    | `0.05` (code/`.env.example`) / `0.20` (compose)      | `0.20`                                  | Ngưỡng vận tốc được xem là bất động                             |
| `FALL_MAX_VALID_FRAME_GAP_SECONDS`      | Hiện có                    | `0.60` (code/`.env.example`) / `5.0` (compose)       | `5.0`                                   | Khoảng cách frame hợp lệ tối đa                                 |
| `FALL_MISSING_POSE_GRACE_SECONDS`       | Hiện có                    | `5.0` (code/`.env.example`) / `10` (compose)         | `10`                                    | Grace period khi mất pose trước khi reset track                 |
| `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS` | **`[MỚI]`**                | `0.0` (giữ strict cho unit test)                     | `0.45`                                  | Đóng băng bộ đếm bất động tối đa `0.45s` khi mất pose 1–2 frame |
| `FALL_RECOVERY_ANGLE_DEG`               | `[ĐỒNG BỘ]`                | `60`                                                 | `60`                                    | Góc đứng dậy để tính là đã hồi phục                             |
| `FALL_CANDIDATE_MAX_SECONDS`            | Hiện có                    | `60`                                                 | `60`                                    | TTL tối đa của trạng thái `FALL_CANDIDATE`                      |
| `FALL_IMMOBILITY_SECONDS`               | `[ĐỒNG BỘ]`                | `3` (đồng bộ ở `config.py`, compose, `.env.example`) | `5` (Staging UAT) / `15` (Prod)         | **Bắt buộc bằng đúng Cloud `orchestrator`**                     |
| `POSE_TRACK_TTL_SECONDS`                | Hiện có                    | `60`                                                 | `60`                                    | TTL dọn track idle                                              |
| `POSE_MAX_CONCURRENT_REQUESTS`          | Hiện có                    | `2`                                                  | `2`                                     | Giới hạn request `/pose/fall` đồng thời                         |
| `POSE_ACQUIRE_TIMEOUT_SECONDS`          | **`[MỚI]`**                | `0.5`                                                | `0.5`                                   | Chờ slot thay vì trả `429` ngay                                 |
| `POSE_MAX_TRACKS`                       | Hiện có                    | `128`                                                | `128`                                   | Số track tối đa lưu trong RAM                                   |
| `POSE_MAX_IMAGE_BYTES`                  | Hiện có                    | `1048576`                                            | `1048576`                               | Giới hạn kích thước ảnh `1 MiB`                                 |
| `POSE_MAX_IMAGE_PIXELS`                 | Hiện có                    | `2073600`                                            | `2073600`                               | Giới hạn độ phân giải (`1920x1080`)                             |
| `POSE_REQUEST_TIMEOUT_MS`               | Hiện có                    | `2000`                                               | `2000`                                  | Budget timeout xử lý nội bộ tại AI Service                      |
| `POSE_TRACK_SWEEP_INTERVAL_MS`          | Hiện có                    | `250`                                                | `250`                                   | Chu kỳ sweep các track hết hạn                                  |
| `AI_INTERNAL_TOKEN`                     | Hiện có (Secret)           | `<local-dev-token>`                                  | `<giữ secret môi trường>`               | Phải khớp với `orchestrator`                                    |

#### C. Cloud `orchestrator` (SSM `/camerai/<env>/runtime-env`)

| Biến môi trường                | Trạng thái                 | Default (Code / Compose)                        | Staging / Production            | Ghi chú                                       |
| ------------------------------ | -------------------------- | ----------------------------------------------- | ------------------------------- | --------------------------------------------- |
| `M2A_ENABLED`                  | Hiện có                    | `false`                                         | `true`                          | Bật `PoseFrameConsumer` trên Orchestrator     |
| `AI_SERVICE_URL`               | Hiện có                    | `http://ai-service:8000`                        | `http://<EDGE_PRIVATE_IP>:8000` | Endpoint Edge AI Service trên Staging/Prod    |
| `AI_INTERNAL_TOKEN`            | Hiện có (Secret)           | `<local-dev-token>`                             | `<giữ secret môi trường>`       | Khớp Edge `ai-service`                        |
| `FALL_IMMOBILITY_SECONDS`      | `[ĐỒNG BỘ]`                | `3` (đã đồng bộ từ `15` ở code / `5` ở compose) | `5` (Staging UAT) / `15` (Prod) | **Bắt buộc bằng đúng Edge `ai-service`**      |
| `FALL_RECOVERY_ANGLE_DEG`      | **`[MỚI ở Orchestrator]`** | `60`                                            | `60`                            | Ngưỡng hồi phục khớp với AI Service           |
| `FALL_CENTER_DROP_RATIO`       | **`[ĐỒNG BỘ]`**            | `0.20`                                          | `0.20`                          | Ngưỡng hạ trọng tâm khớp AI Service (`>0..1`) |
| `POSE_MAX_STALE_FRAME_SECONDS` | Hiện có                    | `1` (code/compose)                              | `3`                             | Chịu độ trễ mạng liên EC2 (cần NTP `< 200ms`) |
| `POSE_REQUEST_TIMEOUT_MS`      | Hiện có                    | `2000` (code) / `2500` (compose)                | `2500`                          | Lớn hơn AI Service (`2000ms`) để trừ RTT mạng |
| `POSE_MAX_CONCURRENT_CAMERAS`  | **`[MỚI]`**                | `2`                                             | `2`                             | Số camera gọi pose song song tối đa ở Cloud   |
| `MQTT_TOPIC_POSE_FRAMES`       | Hiện có                    | `frigate/camerai/pose/frames`                   | `frigate/camerai/pose/frames`   | Topic nhận pose frame từ Edge Bridge          |

---

### 4.3. Snippet cấu hình mẫu để copy lên Staging / Production

#### 1) Edge `.edge.env` — block `frigate`

```dotenv
FRIGATE_POSE_FRAMES_ENABLED=true
FRIGATE_FACE_FRAMES_ENABLED=true
POSE_SAMPLE_FPS=5
FRIGATE_POSE_MAX_FPS=5
POSE_JPEG_QUALITY=85
FRIGATE_FRAME_OBJECT_MAX_AGE_SECONDS=2.0
FRIGATE_TRACK_STABILIZER_ENABLED=true
MQTT_TOPIC_POSE_FRAMES=frigate/camerai/pose/frames
```

#### 2) Edge `.edge.env` — block `ai-service`

```dotenv
M2A_ENABLED=true
POSE_MODEL_PATH=/app/models/pose_landmarker_lite.task
POSE_MODEL_VERSION=pose-landmarker-lite-v1

# Ngưỡng nhận diện & ghép keypoint
POSE_MIN_VISIBILITY=0.30
POSE_MIN_ASSOCIATION_IOU=0.30
POSE_ROI_PADDING_RATIO=0.20

# Ngưỡng phát hiện té ngã (Production: FALL_IMMOBILITY_SECONDS=15 | Staging UAT: 5)
FALL_IMMOBILITY_SECONDS=15
FALL_RECOVERY_ANGLE_DEG=60
FALL_HISTORY_FRAME_COUNT=5
FALL_HISTORY_MAX_SECONDS=4.0
FALL_TORSO_ANGLE_THRESHOLD_DEG=30
FALL_TORSO_SHRINK_RATIO=0.55
FALL_ASPECT_RATIO_THRESHOLD=0.90
FALL_CENTER_DROP_RATIO=0.20
FALL_MOTION_SPEED_THRESHOLD=0.20
FALL_MAX_VALID_FRAME_GAP_SECONDS=5.0
FALL_MISSING_POSE_GRACE_SECONDS=10
FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS=0.45
FALL_CANDIDATE_MAX_SECONDS=60

# Concurrency, memory & timeout guard
POSE_TRACK_TTL_SECONDS=60
POSE_MAX_CONCURRENT_REQUESTS=2
POSE_ACQUIRE_TIMEOUT_SECONDS=0.5
POSE_MAX_TRACKS=128
POSE_MAX_IMAGE_BYTES=1048576
POSE_MAX_IMAGE_PIXELS=2073600
POSE_REQUEST_TIMEOUT_MS=2000
POSE_TRACK_SWEEP_INTERVAL_MS=250

# Secret nội bộ (giữ nguyên giá trị khớp với Cloud Orchestrator, không commit)
AI_INTERNAL_TOKEN=<REPLACE_WITH_ENV_SECRET>
```

#### 3) Cloud `orchestrator` — SSM `/camerai/<env>/runtime-env`

```dotenv
M2A_ENABLED=true
AI_SERVICE_URL=http://<EDGE_PRIVATE_IP>:8000
AI_INTERNAL_TOKEN=<REPLACE_WITH_ENV_SECRET>

# Production: FALL_IMMOBILITY_SECONDS=15 | Staging UAT: 5 (PHẢI KHỚP EDGE)
FALL_IMMOBILITY_SECONDS=15
FALL_RECOVERY_ANGLE_DEG=60
FALL_CENTER_DROP_RATIO=0.20

POSE_MAX_STALE_FRAME_SECONDS=3
POSE_REQUEST_TIMEOUT_MS=2500
POSE_MAX_CONCURRENT_CAMERAS=2
MQTT_TOPIC_POSE_FRAMES=frigate/camerai/pose/frames
```

---

## 5. Kết quả kiểm thử đã xác minh trên nhánh (sau rebase `4aea7e0`)

- **Python (`services/ai-service/.venv-3.11`):**
  - `ruff check app tests` trên toàn bộ `services/ai-service`: **PASS**.
  - `pytest` (toàn bộ suite `services/ai-service`): **182 passed**, Lines **2164/2348 (92.16%)**, Branches **460/582 (79.04%)**.
  - `unittest discover -s infra/frigate/frame-metadata -p "test_*.py"`: **23 tests OK**.
- **Orchestrator (`apps/orchestrator`):**
  - Unit + Integration suite (`fall`, `pose-frame`, `pose-inference`, `fall-runtime.integration.spec.ts`): **7 suites, 57/57 tests PASS** (53 unit tests + 4 integration tests; M2a Lines **322/363 = 88.71%**, Branches **194/245 = 79.18%**).
  - `eslint` trên các file `src/fall-detection/**` và `test/qa-fall.spec.ts`: **0 errors**.
  - `prettier --check` trên toàn bộ file đã sửa: **PASS**.
- **Local Docker Compose (`--profile cv`):**
  - Đã rebuild `orchestrator` + recreate `ai-service` / `frigate`, chạy `pnpm db:migrate` (tới `0027_household_ai_modules.sql`), xác nhận `ai-service` (`:8000/health`) và `orchestrator` (`:3001/api/v1/health`) phản hồi `ok`.
