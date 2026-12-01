# Kế hoạch Chi tiết Khắc phục & Tối ưu Module Té ngã (M2a) cho Staging / Production

> **Ngày lập:** 30/11/2026  
> **Tham chiếu gốc:** [`PLAN_FIX_STAGING_FIRE_FALL_INFRA.md`](./PLAN_FIX_STAGING_FIRE_FALL_INFRA.md) · [`BAO_CAO_TRIEN_KHAI_PRODUCTION_TE_NGA.md`](./BAO_CAO_TRIEN_KHAI_PRODUCTION_TE_NGA.md) · [`FACE_STAGING_ACCEPTANCE_HANDOFF.md`](../FACE_STAGING_ACCEPTANCE_HANDOFF.md)  
> **Phạm vi sở hữu:** `apps/orchestrator/src/fall-detection/`, `services/ai-service/` (Pose/Fall), `infra/frigate/frame-metadata/bridge.py`, `docker-compose.yml`, `.env.example`

---

## 1. Tổng hợp Bug đã xác nhận & Nguyên nhân gốc

| STT    | Thành phần                                                                                                                                                                   | Hiện trạng / Bug                                                                                                                                                                                                                         | Vì sao phát sinh & Tác động trên Staging                                                                                                                                                                                                                                                                                                                                                |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **B1** | [`apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts`](../../apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts#L52-L53)             | Khóa cứng `finiteRange(data.torsoAngleDeg, 0, 30) && data.torsoAngleDeg < 30` (kèm test `{ torsoAngleDeg: 30 }` ở `qa-fall.spec.ts`).                                                                                                    | Commit `402affa` khóa góc 2D `< 30°` theo rule ban đầu. Sau này nhánh AI thêm nhận diện ngã dọc (`AXIAL_FALL_CANDIDATE`, `is_3d_axial_hysteresis < 45°`, `is_shrink_or_aspect`) ở `188afd5` / `dc5a636` nhưng quên nới validator phía TS → mọi ca ngã dọc có `torsoAngleDeg` từ `30..59°` bị Orchestrator âm thầm loại bỏ.                                                              |
| **B2** | [`docker-compose.yml`](../../docker-compose.yml#L213) vs [`validate-fall-response.ts`](../../apps/orchestrator/src/fall-detection/adapter/validate-fall-response.ts#L51)     | `ai-service` fallback `FALL_IMMOBILITY_SECONDS:-15`, còn `orchestrator` fallback `FALL_IMMOBILITY_SECONDS:-3`; validator kiểm tra cứng `data.thresholdSeconds === threshold`; `fall_tracker.py` ép `int(...)`.                           | Khi đổi default từ `15s` về `3s` và merge nhánh ở `2a59005`, hai service trong `docker-compose.yml` giữ 2 fallback khác nhau. Trên Staging (Cloud dùng SSM, Edge dùng `.edge.env`), chỉ cần thiếu hoặc lệch biến này là 100% ca `CONFIRMED` bị vứt bỏ.                                                                                                                                  |
| **B3** | [`pose-frame.consumer.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.ts) & [`pose.py`](../../services/ai-service/app/routers/pose.py#L34)      | `mqtt-consumer.service.ts` gọi `handlePoseFrame` fire-and-forget ở `5 FPS`; `pose.py` dùng `BoundedSemaphore(2)` với `acquire(blocking=False)`.                                                                                          | Khi Edge 2 vCPU chạy đồng thời M1/M3/Frigate hoặc RTT giữa 2 EC2 > `200ms`, các request chồng chéo gây ra `PROVIDER_UNAVAILABLE` (`poseAvailable=False`) hoặc đến AI Service lệch thứ tự (`isReplay=True`).                                                                                                                                                                             |
| **B4** | [`fall_tracker.py`](../../services/ai-service/app/services/fall_tracker.py#L224-L225)                                                                                        | `_handle_missing_pose` đặt ngay `self.immobile_seconds = 0.0` khi gặp **1 frame** `poseAvailable=False`.                                                                                                                                 | Thiết kế ban đầu giữ strict AC16-3 (`test_qa_pose.py` test `1.0s` missing reset về `0`). Khi chạy luồng RTSP thực tế `15s` (75 frame), chỉ cần 1 frame nhiễu nhẹ mất khớp vai/hông là reset sạch bộ đếm. Cần cơ chế grace ngắn có thể cấu hình (`FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS`), giữ default `0.0` để bảo toàn AC tests và cho phép bật ở Staging/Prod sau khi benchmark Le2i. |
| **B5** | [`pose_estimator.py`](../../services/ai-service/app/services/pose_estimator.py#L70)                                                                                          | Đổi `num_poses=1` để tránh `AMBIGUOUS_POSE` trên crop 1 người nhưng dùng chung landmarker này cho `_fallback_full_frame`.                                                                                                                | Khi fallback toàn khung hình ở cảnh có ≥ 2 người, `num_poses=1` chỉ trả về 1 người nổi bật nhất (thường là người đứng), làm rơi người đang nằm ngã (`NO_POSE` / `POSE_ASSOCIATION_FAILED`).                                                                                                                                                                                             |
| **B6** | [`bridge.py`](../../infra/frigate/frame-metadata/bridge.py#L117) & [`pose-frame.consumer.ts`](../../apps/orchestrator/src/fall-detection/consumer/pose-frame.consumer.ts#L7) | `bridge.py` chưa tận dụng `canonicalTrackId` cho header Pose và encode JPEG `98%`; `POSE_MAX_STALE_FRAME_SECONDS` mặc định `1s` quá gắt khi đi qua 2 EC2; Edge thiếu các biến tinh chỉnh `FALL_*`/`POSE_*` trong `.edge.env` / override. | Khi người ngã đổi dáng đột ngột, Frigate dễ đổi raw `obj["id"]` làm mất lịch sử đứng; đường truyền Edge → Cloud + encode ảnh nặng dễ vượt `1s` gây drop stale frame; Edge rơi về default gắt của `config.py` (`gap=0.6s`, `motion=0.05`).                                                                                                                                               |

---

## 2. Checklist Thực hiện Chỉnh sửa

### Pha 1 — Sửa Orchestrator (`apps/orchestrator`)

- [x] **1.1. Đồng bộ validator `torsoAngleDeg` & ngưỡng cấu hình (`validate-fall-response.ts`, `pose-inference.adapter.ts`, `fall-incident.coordinator.ts`):**
  - Cho phép truyền `recoveryAngleDeg` (đọc từ `FALL_RECOVERY_ANGLE_DEG`, mặc định `60`) vào `isValidFallResponse`.
  - Thay điều kiện `finiteRange(data.torsoAngleDeg, 0, 30) && data.torsoAngleDeg < 30` thành `finiteRange(data.torsoAngleDeg, 0, recoveryAngleDeg) && data.torsoAngleDeg < recoveryAngleDeg`.
  - Kiểm tra `thresholdSeconds` khớp với `FALL_IMMOBILITY_SECONDS` đã cấu hình.
  - **Lý do:** Khớp với ngưỡng hồi phục `60°` của `FallTracker` (`AXIAL_FALL_CANDIDATE`, `is_3d_axial_hysteresis`), không làm rơi các ca ngã dọc trong khoảng `30..59°`.
- [x] **1.2. Thêm hàng đợi tuần tự per-camera trong `pose-frame.consumer.ts`:**
  - Áp dụng pattern tương tự `FireFramesConsumer`: mỗi `cameraSlug` giữ queue tối đa `QUEUE_PER_CAMERA = 2` frame mới nhất (drop frame cũ nhất khi quá tải), xử lý tuần tự `1` frame tại một thời điểm cho mỗi camera, giới hạn số camera xử lý đồng thời qua `POSE_MAX_CONCURRENT_CAMERAS` (mặc định `2`).
  - Kiểm tra lại freshness (`POSE_MAX_STALE_FRAME_SECONDS`) cả khi vào queue và ngay trước khi dispatch tới `FallIncidentCoordinator`.
  - Giữ nguyên signature `handlePoseFrame(buffer: Buffer): Promise<void>` (Promise chỉ resolve khi frame xử lý xong hoặc bị drop) để tương thích 100% với caller & test hiện tại.
  - Bổ sung `OnModuleDestroy` dọn dẹp queue khi shutdown.
  - **Lý do:** Giữ đúng thứ tự thời gian frame (tránh `isReplay=True`), triệt tiêu dội request đồng thời lên Edge 2 vCPU.
- [x] **1.3. Cập nhật & bổ sung unit tests Orchestrator:**
  - Cập nhật `qa-fall.spec.ts` (đổi boundary reject từ `30` sang `60`, giữ fail-closed cho mọi field lỗi khác).
  - Bổ sung test trong `pose-inference.adapter.spec.ts` & `fall-incident.coordinator.spec.ts` cho ca `CONFIRMED` ngã dọc với `torsoAngleDeg` ở khoảng `30..59°` và reject khi `>= 60°`.
  - Bổ sung test trong `pose-frame.consumer.spec.ts` cho hàng đợi tuần tự per-camera, drop frame cũ khi quá tải queue và drop frame stale khi chờ queue.

### Pha 2 — Gia cố AI Service (`services/ai-service`) & Bridge (`infra/frigate`)

- [x] **2.1. Chờ slot ngắn trên `POST /pose/fall` (`config.py`, `pose.py`):**
  - Thêm `pose_acquire_timeout_seconds: float = Field(0.5, ge=0.0, le=10.0, allow_inf_nan=False)` (`POSE_ACQUIRE_TIMEOUT_SECONDS`).
  - Trong `pose.py`, dùng `inference_slots.acquire(timeout=settings.pose_acquire_timeout_seconds)` (an toàn vì `evaluate_fall` là sync endpoint chạy trên worker threadpool của FastAPI).
  - **Lý do:** Khi đa camera hoặc Face/Fire cùng chạy trên Edge 2 vCPU, các request đến sát nhau sẽ chờ nhau tối đa `0.5s` thay vì lập tức rơi thành `PROVIDER_UNAVAILABLE`.
- [x] **2.2. Hỗ trợ grace ngắn cho dropout mất pose trong `CANDIDATE` (`config.py`, `fall_tracker.py`):**
  - Thêm `fall_immobility_dropout_grace_seconds: float = Field(0.0, ge=0.0, le=2.0, allow_inf_nan=False)` (`FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS`).
  - Trong `_handle_missing_pose`: nếu `state == "CANDIDATE"` và `missing_pose_seconds <= fall_immobility_dropout_grace_seconds` (khi > 0), **tạm giữ (`freeze`)** `self.immobile_seconds` thay vì reset ngay về `0.0` (chỉ reset khi vượt grace hoặc `state != "CANDIDATE"`). Khi frame valid quay lại sau dropout ngắn, cập nhật `last_observation = current_obs` mà không cộng khoảng thời gian mù vào `immobile_seconds`.
  - Thống nhất `thresholdSeconds` (nếu cấu hình số nguyên như `3`/`15` thì khớp hoàn toàn, tránh lệch kiểu).
  - **Lý do:** Giữ nguyên hành vi strict mặc định (`0.0s`) cho toàn bộ AC16-3 tests hiện tại, đồng thời cho phép bật grace `0.4–0.5s` (1–2 frame ở 5 FPS) trên Staging/Production để chống nhiễu mất pose đơn lẻ.
- [x] **2.3. Tách landmarker fallback đa người (`pose_estimator.py`):**
  - Giữ `self._landmarker` với `num_poses=1` cho crop ROI 1 người (tránh `AMBIGUOUS_POSE`).
  - Thêm `self._full_frame_landmarker` với `num_poses=3` chỉ dùng trong `_fallback_full_frame`, và gọi `close()` cả 2 trong `PoseEstimator.close()`.
  - **Lý do:** Khi crop ROI bị trượt ở cảnh ≥ 2 người, fallback toàn khung hình vẫn phát hiện được cả người đang nằm ngã và người đứng để `_select_pose` ghép đúng theo IoU `person_bbox`.
- [x] **2.4. Ổn định track ID & tối ưu JPEG trong `bridge.py`:**
  - Dùng `str(p.get("canonicalTrackId") or p["id"])` khi tạo `persons` trong `build_pose_frame_header`.
  - Cho phép cấu hình `POSE_JPEG_QUALITY` (mặc định `85`) thay cho hardcode `98`.
  - **Lý do:** Giữ `FallTracker` không bị reset `history` khi Frigate nhảy raw ID lúc người ngã, đồng thời giảm CPU & băng thông MQTT giữa 2 EC2.
- [x] **2.5. Bổ sung unit tests Python:**
  - `test_fall_tracker.py`: test `fall_immobility_dropout_grace_seconds` (tạm giữ khi missing ngắn trong grace, reset khi vượt grace, không cộng thời gian mù).
  - `test_pose_estimator.py`: test `_fallback_full_frame` chọn đúng pose khớp `person_bbox` trong cảnh có ≥ 2 pose.
  - `test_pose_router.py`: test chờ slot thành công trong `pose_acquire_timeout_seconds` và trả `PROVIDER_UNAVAILABLE` khi hết timeout.
  - `test_bridge.py`: test `build_pose_frame_header` ưu tiên `canonicalTrackId` khi có.

### Pha 3 — Đồng bộ cấu hình mặc định & Tài liệu triển khai

- [x] **3.1. Đồng bộ `docker-compose.yml` & `.env.example`:**
  - Đặt cùng fallback `FALL_IMMOBILITY_SECONDS:-3` ở cả `ai-service` và `orchestrator` trong `docker-compose.yml` (nhất quán với `config.py`, `coordinator.ts`, `.env.example`; còn môi trường chạy `.env` hoặc Staging/Prod override lên `15` đồng thời ở cả 2 bên).
  - Bổ sung `POSE_ACQUIRE_TIMEOUT_SECONDS`, `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS`, `POSE_MAX_CONCURRENT_CAMERAS`, `POSE_JPEG_QUALITY`, `FALL_RECOVERY_ANGLE_DEG` (orchestrator), cập nhật `POSE_MAX_STALE_FRAME_SECONDS` & `POSE_MIN_VISIBILITY=0.30` trong `.env.example` / `docker-compose.yml`.

### Pha 4 — Kiểm thử & Bàn giao

- [x] **4.1. Chạy toàn bộ test Python (`pytest`, `unittest`, `ruff`)**
- [x] **4.2. Chạy unit test & format/lint cho phần sửa đổi ở Orchestrator (`jest`, `eslint`, `prettier`)** _(lưu ý: `tsc --noEmit` toàn repo cần `pnpm install` + build `@cam/contracts` trên CI; riêng thư mục `fall-detection/` và `qa-fall.spec.ts` không phát sinh lỗi TS)_
- [ ] **4.3. Đồng bộ lên Staging Cloud (SSM) & Edge (`/opt/camerai-edge`) rồi nghiệm thu E2E thật** (người phụ trách hạ tầng thực hiện theo bảng env mục 3 bên dưới).

---

## 3. Bảng biến môi trường chuẩn cho Staging / Production

| Biến môi trường                         | Edge `ai-service`                       | Edge `frigate` | Cloud `orchestrator` (SSM)  | Ghi chú                                                 |
| --------------------------------------- | --------------------------------------- | -------------- | --------------------------- | ------------------------------------------------------- |
| `M2A_ENABLED`                           | `true`                                  | —              | `true`                      | Bật đồng thời cả 2 phía                                 |
| `FRIGATE_POSE_FRAMES_ENABLED`           | —                                       | `true`         | —                           | Bật gửi pose frames từ bridge                           |
| `FRIGATE_FRAME_OBJECT_MAX_AGE_SECONDS`  | —                                       | `2.0`          | —                           | Tránh drop person khi detect chậm                       |
| `POSE_SAMPLE_FPS`                       | —                                       | `5`            | —                           | 5 FPS (`200ms/frame`)                                   |
| `POSE_JPEG_QUALITY`                     | —                                       | `85`           | —                           | Giảm tải băng thông Edge → Cloud                        |
| `POSE_MODEL_PATH`                       | `/app/models/pose_landmarker_lite.task` | —              | —                           | Khớp volume mount                                       |
| `POSE_MIN_VISIBILITY`                   | `0.30`                                  | —              | —                           | Khớp cap trong `config.py`                              |
| `POSE_MIN_ASSOCIATION_IOU`              | `0.30`                                  | —              | —                           | —                                                       |
| `POSE_ROI_PADDING_RATIO`                | `0.20`                                  | —              | —                           | Mở rộng crop 20% tránh cắt khớp                         |
| `POSE_ACQUIRE_TIMEOUT_SECONDS`          | `0.5`                                   | —              | —                           | Chờ slot ngắn tránh `PROVIDER_UNAVAILABLE`              |
| `FALL_HISTORY_FRAME_COUNT`              | `5`                                     | —              | —                           | Đủ baseline ở 5 FPS trong 1s                            |
| `FALL_HISTORY_MAX_SECONDS`              | `4.0`                                   | —              | —                           | —                                                       |
| `FALL_TORSO_ANGLE_THRESHOLD_DEG`        | `30`                                    | —              | —                           | —                                                       |
| `FALL_TORSO_SHRINK_RATIO`               | `0.55`                                  | —              | —                           | Hỗ trợ ngã dọc                                          |
| `FALL_ASPECT_RATIO_THRESHOLD`           | `0.90`                                  | —              | —                           | Hỗ trợ ngã dọc / nằm bẹp                                |
| `FALL_CENTER_DROP_RATIO`                | `0.20`                                  | —              | —                           | —                                                       |
| `FALL_MOTION_SPEED_THRESHOLD`           | `0.20`                                  | —              | —                           | Ngưỡng bất động thực địa                                |
| `FALL_MAX_VALID_FRAME_GAP_SECONDS`      | `5.0`                                   | —              | —                           | Chịu được jitter mạng Edge ↔ Cloud                      |
| `FALL_MISSING_POSE_GRACE_SECONDS`       | `10`                                    | —              | —                           | —                                                       |
| `FALL_IMMOBILITY_DROPOUT_GRACE_SECONDS` | `0.45`                                  | —              | —                           | (Tùy chọn) chịu trượt pose 1–2 frame; test kỹ trên Le2i |
| `FALL_RECOVERY_ANGLE_DEG`               | `60`                                    | —              | `60`                        | Khớp validator ở cả 2 bên                               |
| `FALL_CANDIDATE_MAX_SECONDS`            | `60`                                    | —              | —                           | —                                                       |
| `FALL_IMMOBILITY_SECONDS`               | `15` _(hoặc `5` khi UAT)_               | —              | `15` _(bắt buộc khớp Edge)_ | **Bắt buộc giống hệt nhau giữa Edge & Cloud**           |
| `POSE_MAX_STALE_FRAME_SECONDS`          | —                                       | —              | `3`                         | Nới cho độ trễ mạng qua 2 EC2                           |
| `POSE_REQUEST_TIMEOUT_MS`               | `2000`                                  | —              | `2500`                      | Timeout HTTP ở Orchestrator nhỉnh hơn AI Service        |
| `POSE_MAX_CONCURRENT_CAMERAS`           | —                                       | —              | `2`                         | Giới hạn số camera chạy song song từ Orchestrator       |
