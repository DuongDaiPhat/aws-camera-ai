# Cấu hình chính thức Model Lửa (M3) & Hướng dẫn điều chỉnh (EC2 Orchestrator & EC2 Edge)

> **Cập nhật:** 26/12/2026 · **Phạm vi:** Module phát hiện lửa (`M3` — `FIRE_SMOKE_DETECTED`, mức `P0`) trên **EC2 Edge** (`frigate` + `ai-service`) và **EC2 Cloud** (`orchestrator`).  
> **Bảo mật:** Tài liệu này chỉ chứa thông số kỹ thuật và checksum model công khai, **không** chứa mật khẩu, token hay nội dung secret.  
> **Nguồn chân lý mã nguồn:**
>
> - [`services/ai-service/model-manifest.json`](../services/ai-service/model-manifest.json)
> - [`services/ai-service/app/config.py`](../services/ai-service/app/config.py)
> - [`services/ai-service/app/services/fire_detector.py`](../services/ai-service/app/services/fire_detector.py)
> - [`services/ai-service/app/services/fire_tracker.py`](../services/ai-service/app/services/fire_tracker.py)
> - [`services/ai-service/app/services/fire_verifier.py`](../services/ai-service/app/services/fire_verifier.py)
> - [`infra/frigate/frame-metadata/fire_publisher.py`](../infra/frigate/frame-metadata/fire_publisher.py)
> - [`apps/orchestrator/src/fire/fire.config.ts`](../apps/orchestrator/src/fire/fire.config.ts)
> - [`apps/orchestrator/src/fire/fire-evidence.validator.ts`](../apps/orchestrator/src/fire/fire-evidence.validator.ts)

---

## 1. Tổng quan pipeline & Danh sách Model chính thức

Pipeline phát hiện lửa chạy qua **4 tầng lọc liên tiếp**:

```text
Edge Frigate (YUV → JPEG mới nhất)
  ──MQTT──► Cloud Orchestrator (kiểm tra tươi + xếp hàng lấy frame mới nhất)
  ──HTTP──► Edge AI Service:
              [1] Stage-1 Detector (YOLO26n v2 — chỉ giữ class 0 = fire)
              [2] Stage-2 Context Verifier (MobileNetV3 — crop bối cảnh 2.5×, tùy chọn)
              [3] FireTracker (ghép vùng IoU + peak confidence + chống vật thể tĩnh)
  ──Response──► Cloud Orchestrator (validateFireObservation + validateFireConfirmation)
  ──► Tạo sự kiện FIRE_SMOKE_DETECTED (P0) + snapshot S3 + clip + SSE + thông báo
```

### A. Model chính thức (đặt tại `/opt/camerai-edge/services/ai-service/models/`)

| Vai trò                                        | Tên file                                             | `modelVersion`                         | `sha256sum`                                                        |        Kích thước | Input / Output                       | Ghi chú                                                                                                                                                                                                                                           |
| ---------------------------------------------- | ---------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------ | ----------------: | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stage-1 Detector (Bắt buộc)**                | `fire-smoke-yolo26n-checkpoint-nms-v2.onnx`          | `fire-smoke-yolo26n-checkpoint-nms-v2` | `2d21e8c8278c2887f3a8e1c0eca4b78218781b9124ce0c5969f5107eab77959c` | `9,779,409` bytes | `[1,3,640,640]` → `[1,300,6]` (FP32) | `one-to-many-embedded-nms`, `outputConfidenceFloor: 0.1`, `nmsIou: 0.7`, class `{0: "fire", 1: "smoke"}` (runtime chỉ expose `fire`).                                                                                                             |
| **Sidecar Contract (Bắt buộc)**                | `fire-smoke-yolo26n-checkpoint-nms-v2.contract.json` | _(đi kèm Stage-1)_                     | _(phải khớp `model_sha256` bên trong file)_                        |                 — | JSON                                 | Bắt buộc phải nằm cùng thư mục với file `.onnx` khi `end2end=False`.                                                                                                                                                                              |
| **Stage-2 Verifier (Tùy chọn — mặc định tắt)** | `fire-verifier-mobilenetv3-v1.onnx`                  | `fire-verifier-mobilenetv3-v1`         | `b9d4c2f5c506cbf083e144595c1898677fd05d870f0ea8a213d26dd407905202` | `6,089,234` bytes | `[1,3,224,224]` → `[1,2]` (FP32)     | Trạng thái `OPTIONAL_STAGE2`, tắt mặc định (`FIRE_VERIFIER_ENABLED=false`); bật `true` khi cần lọc đèn/chói/màn hình. Logits `[false_alarm, real_fire]`, `softmax[1]` là `P(real_fire)`. Context scale mặc định `2.5`, ngưỡng khuyến nghị `0.55`. |

### B. Model cũ dùng cho rollback (`previousArtifacts`)

| Tên file                                 | `modelVersion`                         | `sha256sum`                                                        | Prediction mode            | Embedded floor |
| ---------------------------------------- | -------------------------------------- | ------------------------------------------------------------------ | -------------------------- | -------------: |
| `fire-smoke-yolo26n-checkpoint-nms.onnx` | `fire-smoke-yolo26n-checkpoint-nms-v1` | `773e23d1896d82787819f665694bfbc33825081f7f7a0f5fa5b1c6a22cb54650` | `one-to-many-embedded-nms` |          `0.1` |
| `fire-smoke-yolo26n.onnx`                | `fire-smoke-yolo26n-v1`                | `1bd4ef98ef14f714b60474dd0bd87696bd0e4118efe1ae36c1a55c26bc92d6ed` | `nms-free-one-to-one`      |            `0` |

> **Lưu ý khi rollback Stage-1:** Bắt buộc đổi đồng thời `FIRE_MODEL_PATH`, `FIRE_MODEL_VERSION`, `FIRE_MODEL_SHA256` trên Edge **và** `FIRE_MODEL_VERSION` trên Cloud Orchestrator (kèm file `.contract.json` tương ứng nếu dùng `checkpoint-nms-v1`).

---

## 2. Quy tắc đồng bộ & Ràng buộc cứng bắt buộc

### A. 5 biến bắt buộc giống nhau TUYỆT ĐỐI giữa EC2 Edge (`ai-service`) và EC2 Cloud (`orchestrator`)

Hàm `validateFireObservation` tại [`apps/orchestrator/src/fire/fire-evidence.validator.ts`](../apps/orchestrator/src/fire/fire-evidence.validator.ts) so khớp cứng 5 trường sau. **Chỉ cần lệch 1 biến, Orchestrator sẽ reject 100% kết quả với lỗi `Fire rule/model snapshot mismatch`:**

1. `FIRE_MODEL_VERSION`
2. `FIRE_CONFIDENCE_THRESHOLD`
3. `FIRE_MIN_CONSECUTIVE_FRAMES`
4. `FIRE_CONFIRMATION_WINDOW_SECONDS`
5. `FIRE_MAX_FRAME_GAP_SECONDS`

_(Ngoài ra `M3_ENABLED`, `MQTT_TOPIC_FIRE_FRAMES`, `FIRE_FRAME_MAX_AGE_SECONDS`, `FIRE_FRAME_FUTURE_TOLERANCE_SECONDS`, `FIRE_MAX_IMAGE_BYTES`, `FIRE_MAX_IMAGE_PIXELS`, `FIRE_MAX_CAMERAS`, `FIRE_MAX_CONCURRENT_REQUESTS`, `FIRE_REQUEST_TIMEOUT_MS` và `FIRE_CLEAR_SECONDS` cũng nên giữ đồng bộ giữa các thành phần tương ứng.)_

### B. Ràng buộc kiểm tra khi khởi động (vi phạm sẽ crash hoặc trả `MODEL_NOT_LOADED`)

| Ràng buộc                                                                                                 | Kiểm tra ở đâu                  | Hệ quả nếu vi phạm                                                                                          |
| --------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `0.10 <= FIRE_OUTPUT_CONFIDENCE_FLOOR <= FIRE_CONFIDENCE_THRESHOLD <= 1.0`                                | `config.py`, `fire_detector.py` | Crash startup hoặc `MODEL_NOT_LOADED` do thấp hơn graph floor `0.10` trong `.contract.json`.                |
| `FIRE_MAX_FRAME_GAP_SECONDS <= FIRE_CONFIRMATION_WINDOW_SECONDS`                                          | `config.py`, `fire.config.ts`   | Crash khi khởi động service.                                                                                |
| `FIRE_HEALTH_STALE_SECONDS >= FIRE_FRAME_MAX_AGE_SECONDS`                                                 | `fire.config.ts`                | Orchestrator throw lỗi khi khởi động.                                                                       |
| `FIRE_MODEL_SHA256` phải đúng 64 ký tự hex và khớp file `.onnx`                                           | `fire_detector.py`              | Trả `MODEL_NOT_LOADED` cho mọi request.                                                                     |
| `FIRE_VERIFIER_MODEL_SHA256` phải đúng 64 ký tự hex và khớp file `.onnx` khi `FIRE_VERIFIER_ENABLED=true` | `fire_verifier.py`              | Lỗi `MODEL_NOT_LOADED` (nếu `fail_open=true` sẽ lặng lẽ bỏ qua Verifier và giữ toàn bộ detection Stage-1!). |
| `0 < FIRE_SAMPLE_FPS <= 5`, `1 <= FIRE_JPEG_QUALITY <= 100`                                               | `fire_publisher.py`             | Frigate bridge throw `ValueError` khi khởi động.                                                            |
| `FIRE_MIN_CONSECUTIVE_FRAMES` là số nguyên trong `[3, 60]`                                                | `config.py`, `fire.config.ts`   | Crash khi khởi động service.                                                                                |
| Độ lệch đồng hồ NTP giữa Cloud EC2 và Edge EC2 `< 200 ms`                                                 | `preflight()` / `isFresh()`     | Frame bị đánh dấu `STALE_FRAME` hoặc `OUT_OF_ORDER` hàng loạt.                                              |

---

## 3. Block cấu hình chính thức (Copy-Paste Ready)

> Đây là **Preset A (Chuẩn vận hành — khuyến nghị cho Staging ổn định & Production)**. Các tham số chống báo giả (`FIRE_STATIC_SUPPRESSION_ENABLED`, `FIRE_PEAK_CONFIDENCE_THRESHOLD`) được đặt về mức chuẩn thay vì giá trị nới lỏng từng dùng lúc debug; Stage-2 Verifier (`FIRE_VERIFIER_ENABLED`) giữ mặc định `false` khớp repo và `model-manifest.json` (chỉ bật `true` khi môi trường có đèn/chói/màn hình gây báo giả — xem Preset B).

### A. EC2 Edge — `ai-service` (`/opt/camerai-edge/edge-runtime.override.yml`)

Đủ toàn bộ **31 biến** mà [`services/ai-service/app/config.py`](../services/ai-service/app/config.py) đọc:

```yaml
services:
  ai-service:
    environment:
      # --- Bật/tắt & Định danh Model Stage-1 ---
      M3_ENABLED: 'true'
      FIRE_MODEL_PATH: /app/models/fire-smoke-yolo26n-checkpoint-nms-v2.onnx
      FIRE_MODEL_VERSION: fire-smoke-yolo26n-checkpoint-nms-v2
      FIRE_MODEL_SHA256: 2d21e8c8278c2887f3a8e1c0eca4b78218781b9124ce0c5969f5107eab77959c
      FIRE_OUTPUT_CONFIDENCE_FLOOR: '0.10'

      # --- Ngưỡng phát hiện & Xác nhận thời gian (SYNC với Cloud Orchestrator) ---
      FIRE_CONFIDENCE_THRESHOLD: '0.50'
      FIRE_MIN_CONSECUTIVE_FRAMES: '3'
      FIRE_CONFIRMATION_WINDOW_SECONDS: '5'
      FIRE_MAX_FRAME_GAP_SECONDS: '2'
      FIRE_CLEAR_SECONDS: '10'

      # --- Chống báo giả không gian & vật thể tĩnh (chỉ Edge AI) ---
      FIRE_PEAK_CONFIDENCE_THRESHOLD: '0.65'
      FIRE_MIN_ASSOCIATION_IOU: '0.10'
      FIRE_ASSOCIATION_BOX_PADDING: '0.05'
      FIRE_STATIC_SUPPRESSION_ENABLED: 'true'
      FIRE_MIN_TEMPORAL_MOTION: '0.015'
      FIRE_STATIC_BYPASS_CONFIDENCE: '0.85'

      # --- Stage-2 Context Verifier (tùy chọn — chỉ Edge AI; mặc định false khớp repo/manifest) ---
      FIRE_VERIFIER_ENABLED: 'false' # đổi 'true' khi cần lọc đèn/chói/màn hình (Preset B)
      FIRE_VERIFIER_MODEL_PATH: /app/models/fire-verifier-mobilenetv3-v1.onnx
      FIRE_VERIFIER_MODEL_SHA256: b9d4c2f5c506cbf083e144595c1898677fd05d870f0ea8a213d26dd407905202
      FIRE_VERIFIER_CONFIDENCE_THRESHOLD: '0.55'
      FIRE_VERIFIER_CONTEXT_SCALE: '2.5'
      FIRE_VERIFIER_FAIL_OPEN: 'true'

      # --- Độ tươi khung hình & Giới hạn tài nguyên ---
      FIRE_FRAME_MAX_AGE_SECONDS: '2'
      FIRE_FRAME_FUTURE_TOLERANCE_SECONDS: '0.5'
      FIRE_REQUEST_TIMEOUT_MS: '2000'
      FIRE_MAX_CONCURRENT_REQUESTS: '1'
      FIRE_MAX_CAMERAS: '16'
      FIRE_MAX_IMAGE_BYTES: '1048576'
      FIRE_MAX_IMAGE_PIXELS: '2073600'
      FIRE_CPU_THREADS: '2'
      FIRE_STATE_SWEEP_INTERVAL_MS: '250'
```

### B. EC2 Edge — `frigate` (`/opt/camerai-edge/edge-runtime.override.yml`)

Đủ toàn bộ **9 biến** mà [`infra/frigate/frame-metadata/fire_publisher.py`](../infra/frigate/frame-metadata/fire_publisher.py) đọc:

```yaml
services:
  frigate:
    environment:
      FRIGATE_FIRE_FRAMES_ENABLED: 'true'
      MQTT_TOPIC_FIRE_FRAMES: frigate/camerai/fire/frames
      FIRE_SAMPLE_FPS: '3'
      FIRE_JPEG_QUALITY: '85'
      FIRE_MAX_CAMERAS: '16'
      FIRE_MAX_IMAGE_BYTES: '1048576'
      FIRE_MAX_IMAGE_PIXELS: '2073600'
      FIRE_FRAME_MAX_AGE_SECONDS: '2'
      FIRE_FRAME_FUTURE_TOLERANCE_SECONDS: '0.5'
```

### C. EC2 Cloud — `orchestrator` (SSM `/camerai/staging/runtime-env` hoặc `/camerai/production/runtime-env`)

Đủ toàn bộ **20 biến** mà [`apps/orchestrator/src/fire/fire.config.ts`](../apps/orchestrator/src/fire/fire.config.ts) đọc:

```dotenv
# --- Bật/tắt & MQTT ---
M3_ENABLED=true
MQTT_TOPIC_FIRE_FRAMES=frigate/camerai/fire/frames

# --- 5 biến bắt buộc khớp tuyệt đối với Edge ai-service ---
FIRE_MODEL_VERSION=fire-smoke-yolo26n-checkpoint-nms-v2
FIRE_CONFIDENCE_THRESHOLD=0.50
FIRE_MIN_CONSECUTIVE_FRAMES=3
FIRE_CONFIRMATION_WINDOW_SECONDS=5
FIRE_MAX_FRAME_GAP_SECONDS=2

# --- Thời gian kết thúc episode & Độ tươi ---
FIRE_CLEAR_SECONDS=10
FIRE_FRAME_MAX_AGE_SECONDS=2
FIRE_FRAME_FUTURE_TOLERANCE_SECONDS=0.5

# --- Giới hạn payload & HTTP sang Edge ---
FIRE_MAX_IMAGE_BYTES=1048576
FIRE_MAX_IMAGE_PIXELS=2073600
FIRE_MAX_CAMERAS=16
FIRE_MAX_CONCURRENT_REQUESTS=1
FIRE_REQUEST_TIMEOUT_MS=2000

# --- Delivery & Health Check (riêng Cloud Orchestrator) ---
FIRE_DELIVERY_POLL_MS=1000
FIRE_DELIVERY_LEASE_SECONDS=30
FIRE_DELIVERY_RETRY_SECONDS=5
FIRE_HEALTH_STALE_SECONDS=5
FIRE_HEALTH_TIMEOUT_MS=1000
```

> **Lưu ý SSM:** **Không** thêm các biến chỉ dành cho Edge AI hoặc Frigate (`FRIGATE_FIRE_FRAMES_ENABLED`, `FIRE_MODEL_PATH`, `FIRE_MODEL_SHA256`, `FIRE_OUTPUT_CONFIDENCE_FLOOR`, `FIRE_PEAK_*`, `FIRE_MIN_ASSOCIATION_*`, `FIRE_ASSOCIATION_*`, `FIRE_STATIC_*`, `FIRE_MIN_TEMPORAL_MOTION`, `FIRE_VERIFIER_*`, `FIRE_CPU_THREADS`, `FIRE_STATE_SWEEP_INTERVAL_MS`) vào SSM Cloud. `FireConfig` trên Orchestrator không đọc các biến đó, giữ SSM gọn giúp tránh chạm trần 8 KB của `Advanced` tier và tránh gây hiểu nhầm khi Lead chỉnh ngưỡng chống báo giả. _(Ngoài 20 biến của `FireConfig`, 8 biến phụ về media/clip và ghi hình `FIRE_MEDIA_*`, `FIRE_CLIP_*`, `FIRE_CONTINUOUS_RECORDING_DAYS` đã có giá trị mặc định ổn định trong code nên không bắt buộc thêm vào SSM.)_

---

## 4. Từ điển thông số đầy đủ & Hướng dẫn điều chỉnh (cho Lead)

### Nhóm 1 — Bật/tắt & Định danh Model Stage-1

| Biến                           | Nơi áp dụng                | Chính thức                                              | Miền hợp lệ                         |   Đồng bộ Orches?    | Ý nghĩa & Hướng dẫn điều chỉnh                                                                                              |
| ------------------------------ | -------------------------- | ------------------------------------------------------- | ----------------------------------- | :------------------: | --------------------------------------------------------------------------------------------------------------------------- |
| `M3_ENABLED`                   | Edge AI, Cloud Orches      | `true`                                                  | `true` / `false`                    |     Nên đồng bộ      | Bật/tắt toàn bộ module phát hiện lửa. Khi rollback khẩn cấp đặt `false` ở cả 2 bên.                                         |
| `FRIGATE_FIRE_FRAMES_ENABLED`  | Edge Frigate               | `true`                                                  | `true` / `false`                    |        Không         | Bật/tắt xuất frame JPEG từ shared memory Frigate lên MQTT cho M3. Đặt `false` khi rollback để tiết kiệm CPU Edge.           |
| `MQTT_TOPIC_FIRE_FRAMES`       | Edge Frigate, Cloud Orches | `frigate/camerai/fire/frames`                           | chuỗi topic                         | **Có** (với Frigate) | Topic MQTT chuyển tiếp khung hình lửa. Lệch giữa Frigate và Orchestrator sẽ làm mất 100% frame.                             |
| `FIRE_MODEL_PATH`              | Edge AI                    | `/app/models/fire-smoke-yolo26n-checkpoint-nms-v2.onnx` | đường dẫn file                      |        Không         | Đường dẫn tới file ONNX Stage-1 bên trong container `ai-service`. File `.contract.json` phải nằm cạnh cùng tên.             |
| `FIRE_MODEL_VERSION`           | Edge AI, Cloud Orches      | `fire-smoke-yolo26n-checkpoint-nms-v2`                  | chuỗi phiên bản                     |     **BẮT BUỘC**     | Định danh phiên bản model. Đổi model bắt buộc cập nhật cả Edge AI và Cloud SSM.                                             |
| `FIRE_MODEL_SHA256`            | Edge AI                    | `2d21e8c8...7959c` _(đầy đủ ở mục 1A)_                  | 64 hex                              |        Không         | Checksum SHA-256 xác thực toàn vẹn model Stage-1 trước khi load. Sai hoặc bỏ trống → `MODEL_NOT_LOADED`.                    |
| `FIRE_OUTPUT_CONFIDENCE_FLOOR` | Edge AI                    | `0.10`                                                  | `[0.10, FIRE_CONFIDENCE_THRESHOLD]` |        Không         | Ngưỡng lọc đầu ra thô của Stage-1 trước khi trả list detections. Không được hạ dưới `0.10` (embedded graph floor của `v2`). |

### Nhóm 2 — Ngưỡng phát hiện & Xác nhận chuỗi thời gian (Temporal Confirmation)

| Biến                               | Nơi áp dụng           | Chính thức | Miền hợp lệ         | Đồng bộ Orches? | Ý nghĩa & Hướng dẫn điều chỉnh                                                                                                                                                          |
| ---------------------------------- | --------------------- | ---------- | ------------------- | :-------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIRE_CONFIDENCE_THRESHOLD`        | Edge AI, Cloud Orches | `0.50`     | `(0, 1]`            |  **BẮT BUỘC**   | Ngưỡng điểm tối thiểu để **một frame** được tính là phát hiện lửa. **Tăng** (`0.55–0.65`) → giảm báo giả nhưng dễ sót lửa nhỏ/xa. **Giảm** (`0.40–0.45`) → nhạy hơn nhưng tăng báo giả. |
| `FIRE_MIN_CONSECUTIVE_FRAMES`      | Edge AI, Cloud Orches | `3`        | số nguyên `[3, 60]` |  **BẮT BUỘC**   | Số frame đạt ngưỡng liên tiếp cần thiết để confirm `FIRE_SMOKE_DETECTED`. **Tăng** (`4–5`) → chống nhấp nháy/lóa thoáng qua tốt hơn nhưng trễ cảnh báo thêm ~0.3–0.7s/frame.            |
| `FIRE_CONFIRMATION_WINDOW_SECONDS` | Edge AI, Cloud Orches | `5`        | `> 0` (s)           |  **BẮT BUỘC**   | Cửa sổ thời gian tối đa từ frame hợp lệ đầu tiên đến frame confirm. Phải `>= FIRE_MAX_FRAME_GAP_SECONDS`.                                                                               |
| `FIRE_MAX_FRAME_GAP_SECONDS`       | Edge AI, Cloud Orches | `2`        | `(0, WINDOW]` (s)   |  **BẮT BUỘC**   | Khoảng cách tối đa giữa 2 frame liên tiếp; vượt mức này sẽ reset chuỗi đếm về 0. Đặt `2` để chịu được độ trễ mạng 2 EC2 và cạnh tranh CPU với M1/M2a.                                   |
| `FIRE_CLEAR_SECONDS`               | Edge AI, Cloud Orches | `10`       | `> 0` (s)           |   Nên đồng bộ   | Thời gian không còn phát hiện lửa liên tục để đóng episode đang hoạt động (cho phép tạo episode mới nếu cháy lại).                                                                      |

### Nhóm 3 — Chống báo giả không gian & vật thể tĩnh (`FireTracker` — chỉ Edge AI)

| Biến                              | Nơi áp dụng | Chính thức | Miền hợp lệ      | Đồng bộ Orches? | Ý nghĩa & Hướng dẫn điều chỉnh                                                                                                                                                                                                                                                                          |
| --------------------------------- | ----------- | ---------- | ---------------- | :-------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIRE_PEAK_CONFIDENCE_THRESHOLD`  | Edge AI     | `0.65`     | `[0, 1]`         |      Không      | Điểm **đỉnh** tối thiểu phải đạt ở ít nhất 1 frame trong chuỗi `N` frame confirm (hiệu dụng = `max(FIRE_CONFIDENCE_THRESHOLD, value)`). **Tăng** (`0.70–0.75`) → lọc mạnh các ca lơ lửng `0.50–0.65`. Hạ bằng `FIRE_CONFIDENCE_THRESHOLD` sẽ tắt cơ chế hysteresis.                                     |
| `FIRE_MIN_ASSOCIATION_IOU`        | Edge AI     | `0.10`     | `[0, 1]`         |      Không      | Ngưỡng IoU tối thiểu (sau khi mở rộng padding) giữa bounding box frame trước và frame hiện tại để tính là cùng 1 đám cháy. **Tăng** (`0.20–0.30`) → chống nhảy box giữa các đèn/vật thể khác vị trí; quá cao sẽ làm đứt chuỗi với ngọn lửa nhỏ rung lắc.                                                |
| `FIRE_ASSOCIATION_BOX_PADDING`    | Edge AI     | `0.05`     | `[0, 0.5]`       |      Không      | Tỷ lệ nới rộng biên box chuẩn hóa (5% mỗi phía) khi tính IoU ghép vùng giữa các frame. Hữu ích cho ngọn lửa nhỏ đung đưa.                                                                                                                                                                               |
| `FIRE_STATIC_SUPPRESSION_ENABLED` | Edge AI     | `true`     | `true` / `false` |      Không      | Bật bộ lọc biến thiên độ sáng theo thời gian trong vùng box để chặn ảnh tĩnh, đèn ngủ, bảng hiệu, đèn neon đứng yên. **Không tắt trên Production.**                                                                                                                                                     |
| `FIRE_MIN_TEMPORAL_MOTION`        | Edge AI     | `0.015`    | `[0, 1]`         |      Không      | Mức thay đổi độ sáng trung bình tối thiểu (chuẩn hóa `0–1` trên thumbnail xám `160×120` làm mờ `3×3`). **Tăng** (`0.025–0.035`) → lọc gắt đèn tĩnh/rung camera nhẹ nhưng có thể chặn lửa cháy đều ở xa. Đặt `0` tương đương tắt lọc.                                                                    |
| `FIRE_STATIC_BYPASS_CONFIDENCE`   | Edge AI     | `0.85`     | `[0, 1]`         |      Không      | Nếu đỉnh confidence `>=` mức này thì bỏ qua `static_suppression` để đảm bảo đám cháy lớn/rõ vẫn báo ngay kể cả khi ít dao động hình ảnh. **Cảnh báo:** màn hình hiển thị lửa rất rõ (`>= 0.85`) vẫn có thể đi qua cổng này; cần **Tăng** (`0.92–0.95`) hoặc train lại Verifier nếu gặp báo giả dạng đó. |

### Nhóm 4 — Stage-2 Context Verifier (Lọc đèn/chói/màn hình — chỉ Edge AI)

| Biến                                 | Nơi áp dụng | Chính thức                                      | Miền hợp lệ      | Đồng bộ Orches? | Ý nghĩa & Hướng dẫn điều chỉnh                                                                                                                                                                                                                                     |
| ------------------------------------ | ----------- | ----------------------------------------------- | ---------------- | :-------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FIRE_VERIFIER_ENABLED`              | Edge AI     | `false`                                         | `true` / `false` |      Không      | Tắt mặc định (`OPTIONAL_STAGE2` trong manifest & repo) để ưu tiên recall và tiết kiệm CPU trên Edge 2 vCPU. Đặt `true` để bật model `MobileNetV3` chạy trên crop mở rộng quanh box lửa có `confidence >= FIRE_CONFIDENCE_THRESHOLD` khi cần lọc đèn/chói/màn hình. |
| `FIRE_VERIFIER_MODEL_PATH`           | Edge AI     | `/app/models/fire-verifier-mobilenetv3-v1.onnx` | đường dẫn file   |      Không      | Đường dẫn file ONNX Stage-2 Verifier bên trong container `ai-service`.                                                                                                                                                                                             |
| `FIRE_VERIFIER_MODEL_SHA256`         | Edge AI     | `b9d4c2f5...5202` _(đầy đủ ở mục 1A)_           | 64 hex           |      Không      | Checksum SHA-256 bắt buộc khi `FIRE_VERIFIER_ENABLED=true`.                                                                                                                                                                                                        |
| `FIRE_VERIFIER_CONFIDENCE_THRESHOLD` | Edge AI     | `0.55`                                          | `(0, 1]`         |      Không      | Ngưỡng xác suất `P(real_fire)` tối thiểu để giữ detection Stage-1. **Tăng** (`0.65–0.75`) → lọc gắt hơn đèn/ảnh nghi ngờ. **Giảm** (`0.45`) → ưu tiên recall nhưng dễ lọt báo giả lơ lửng.                                                                         |
| `FIRE_VERIFIER_CONTEXT_SCALE`        | Edge AI     | `2.5`                                           | `[1.0, 6.0]`     |      Không      | Hệ số phóng vùng crop vuông quanh box lửa để nhìn thấy bối cảnh (viền điện thoại, tay cầm, trần nhà, chao đèn). Mặc định train `2.5` — không nên đổi nếu không train lại model.                                                                                    |
| `FIRE_VERIFIER_FAIL_OPEN`            | Edge AI     | `true`                                          | `true` / `false` |      Không      | Khi Verifier lỗi load/inference: `true` giữ detection Stage-1 (ưu tiên an toàn cháy nổ, tránh bỏ sót); `false` reject frame với lỗi (ưu tiên tránh báo giả).                                                                                                       |

### Nhóm 5 — Lấy mẫu khung hình, Độ tươi & Giới hạn tài nguyên

| Biến                                  | Nơi áp dụng                    | Chính thức | Miền hợp lệ           | Đồng bộ Orches? | Ý nghĩa & Hướng dẫn điều chỉnh                                                                                                                                                 |
| ------------------------------------- | ------------------------------ | ---------- | --------------------- | :-------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `FIRE_SAMPLE_FPS`                     | Edge Frigate                   | `3`        | `(0, 5]`              |      Không      | Số frame/giây Frigate lấy mẫu gửi sang MQTT. Hạ xuống `2` nếu EC2 Edge 2 vCPU quá tải khi chạy đồng thời M1 + M2a + M3. (Nhớ đảm bảo `1 / FPS <= FIRE_MAX_FRAME_GAP_SECONDS`.) |
| `FIRE_JPEG_QUALITY`                   | Edge Frigate                   | `85`       | `[1, 100]`            |      Không      | Chất lượng nén JPEG frame gửi MQTT. Giữ `80–85` để cân bằng độ nét lửa nhỏ và băng thông/kích thước.                                                                           |
| `FIRE_FRAME_MAX_AGE_SECONDS`          | Frigate, Edge AI, Cloud Orches | `2`        | `> 0` (s)             |   Nên đồng bộ   | Tuổi tối đa cho phép của frame tính từ thời điểm chụp. Đặt `2` cho kiến trúc tách 2 EC2; không đặt quá lớn kẻo cảnh báo trễ.                                                   |
| `FIRE_FRAME_FUTURE_TOLERANCE_SECONDS` | Frigate, Edge AI, Cloud Orches | `0.5`      | `>= 0` (s)            |   Nên đồng bộ   | Dung sai lệch đồng hồ về tương lai giữa Cloud và Edge.                                                                                                                         |
| `FIRE_REQUEST_TIMEOUT_MS`             | Edge AI, Cloud Orches          | `2000`     | `>= 1` (ms)           |   Nên đồng bộ   | Timeout gọi suy luận `/fire/detect`. Trên Orchestrator, ngân sách hậu-inference = `FIRE_FRAME_MAX_AGE_SECONDS + FIRE_REQUEST_TIMEOUT_MS / 1000`.                               |
| `FIRE_MAX_CONCURRENT_REQUESTS`        | Edge AI, Cloud Orches          | `1`        | số nguyên `[1, 16]`   |   Nên đồng bộ   | Số request lửa chạy song song tối đa trên CPU. Giữ `1` trên Edge 2 vCPU để tránh tranh chấp CPU với Face (M1) và Pose (M2a).                                                   |
| `FIRE_MAX_CAMERAS`                    | Frigate, Edge AI, Cloud Orches | `16`       | số nguyên `[1, 1024]` |   Nên đồng bộ   | Giới hạn số camera M3 theo dõi đồng thời.                                                                                                                                      |
| `FIRE_MAX_IMAGE_BYTES`                | Frigate, Edge AI, Cloud Orches | `1048576`  | `>= 1` (bytes)        |   Nên đồng bộ   | Dung lượng tối đa mỗi frame JPEG (`1 MiB`).                                                                                                                                    |
| `FIRE_MAX_IMAGE_PIXELS`               | Frigate, Edge AI, Cloud Orches | `2073600`  | `>= 1` (px)           |   Nên đồng bộ   | Số pixel tối đa mỗi frame (`1920×1080`).                                                                                                                                       |
| `FIRE_CPU_THREADS`                    | Edge AI                        | `2`        | số nguyên `[1, 64]`   |      Không      | Số luồng `intra_op_num_threads` của ONNX Runtime cho Fire (cả Stage-1 và Stage-2). Hạ xuống `1` nếu muốn giảm nghẽn khi M1+M2a chạy nặng đồng thời.                            |
| `FIRE_STATE_SWEEP_INTERVAL_MS`        | Edge AI                        | `250`      | `>= 1` (ms)           |      Không      | Chu kỳ dọn state hết hạn trong bộ nhớ của `FireTracker`.                                                                                                                       |

### Nhóm 6 — Delivery & Health Check (chỉ EC2 Cloud Orchestrator)

| Biến                          | Nơi áp dụng  | Chính thức | Miền hợp lệ                         | Đồng bộ Orches? | Ý nghĩa & Hướng dẫn điều chỉnh                                                         |
| ----------------------------- | ------------ | ---------- | ----------------------------------- | :-------------: | -------------------------------------------------------------------------------------- |
| `FIRE_DELIVERY_POLL_MS`       | Cloud Orches | `1000`     | `>= 1` (ms)                         |        —        | Chu kỳ quét hàng đợi phát cảnh báo lửa.                                                |
| `FIRE_DELIVERY_LEASE_SECONDS` | Cloud Orches | `30`       | `>= 1` (s)                          |        —        | Thời gian giữ lease khi worker đang xử lý giao phát cảnh báo.                          |
| `FIRE_DELIVERY_RETRY_SECONDS` | Cloud Orches | `5`        | `>= 1` (s)                          |        —        | Khoảng chờ tối thiểu trước khi retry giao phát lỗi.                                    |
| `FIRE_HEALTH_STALE_SECONDS`   | Cloud Orches | `5`        | `>= FIRE_FRAME_MAX_AGE_SECONDS` (s) |        —        | Quá số giây này không có frame tươi thì `/api/v1/internal/fire/health` báo `DEGRADED`. |
| `FIRE_HEALTH_TIMEOUT_MS`      | Cloud Orches | `1000`     | `>= 1` (ms)                         |        —        | Timeout khi Orchestrator gọi `/fire/health` sang Edge AI.                              |

---

## 5. Bảng Preset & Ma trận xử lý nhanh cho Lead

### A. 3 Preset cấu hình theo mục đích

| Thông số                             | Preset A: Chuẩn vận hành _(Khuyến nghị Staging/Prod)_ | Preset B: Chống báo giả nghiêm ngặt _(Nhiều đèn cam/LED/màn hình)_ | Preset C: Ưu tiên bắt nhạy / Test ảnh tĩnh _(Chỉ dùng debug ngắn hạn)_ | Đồng bộ Cloud SSM? |
| ------------------------------------ | :---------------------------------------------------: | :----------------------------------------------------------------: | :--------------------------------------------------------------------: | :----------------: |
| `FIRE_CONFIDENCE_THRESHOLD`          |                        `0.50`                         |                               `0.60`                               |                             `0.45`–`0.50`                              |    **BẮT BUỘC**    |
| `FIRE_MIN_CONSECUTIVE_FRAMES`        |                          `3`                          |                                `4`                                 |                                  `3`                                   |    **BẮT BUỘC**    |
| `FIRE_CONFIRMATION_WINDOW_SECONDS`   |                          `5`                          |                                `6`                                 |                                  `5`                                   |    **BẮT BUỘC**    |
| `FIRE_MAX_FRAME_GAP_SECONDS`         |                          `2`                          |                                `2`                                 |                                  `2`                                   |    **BẮT BUỘC**    |
| `FIRE_PEAK_CONFIDENCE_THRESHOLD`     |                        `0.65`                         |                               `0.72`                               |                                 `0.50`                                 |    Chỉ Edge AI     |
| `FIRE_MIN_ASSOCIATION_IOU`           |                        `0.10`                         |                               `0.15`                               |                                 `0.10`                                 |    Chỉ Edge AI     |
| `FIRE_STATIC_SUPPRESSION_ENABLED`    |                        `true`                         |                               `true`                               |                   `false` _(cảnh báo: lọt ảnh tĩnh)_                   |    Chỉ Edge AI     |
| `FIRE_MIN_TEMPORAL_MOTION`           |                        `0.015`                        |                              `0.025`                               |                                `0.015`                                 |    Chỉ Edge AI     |
| `FIRE_STATIC_BYPASS_CONFIDENCE`      |                        `0.85`                         |                               `0.95`                               |                                 `0.85`                                 |    Chỉ Edge AI     |
| `FIRE_VERIFIER_ENABLED`              |    `false` _(bật `true` nếu cần lọc đèn/màn hình)_    |                               `true`                               |                                `false`                                 |    Chỉ Edge AI     |
| `FIRE_VERIFIER_CONFIDENCE_THRESHOLD` |          `0.55` _(áp dụng khi bật Verifier)_          |                               `0.70`                               |           `0.45` _(chỉ khi bật Verifier; dễ lọt ca lơ lửng)_           |    Chỉ Edge AI     |

### B. Ma trận chẩn đoán theo triệu chứng

| Triệu chứng gặp phải                                                                             | Nguyên nhân thường gặp                                                                               | Thông số cần kiểm tra / điều chỉnh                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bắt **ảnh tĩnh, đèn ngủ, bảng hiệu đứng yên** thành lửa                                          | `FIRE_STATIC_SUPPRESSION_ENABLED=false` hoặc `PEAK` bị hạ thấp / chưa bật Verifier                   | Đặt lại **Preset A** (`STATIC=true`, `PEAK=0.65`). Nếu vẫn còn báo giả do đèn/ánh chói/bảng hiệu, bật `FIRE_VERIFIER_ENABLED=true` (`FIRE_VERIFIER_CONFIDENCE_THRESHOLD=0.55`–`0.70`) hoặc chuyển **Preset B** (`FIRE_MIN_TEMPORAL_MOTION=0.025`, `FIRE_STATIC_BYPASS_CONFIDENCE=0.95`).                       |
| Bắt **màn hình điện thoại hiển thị ảnh/video lửa rõ nét** (`stage1 >= 0.80`, `verifier >= 0.99`) | Giới hạn dữ liệu huấn luyện của `fire-verifier-mobilenetv3-v1` (crop `2.5×` vẫn có kết cấu ngọn lửa) | Tinh chỉnh ngưỡng chỉ giảm được một phần; cách xử lý triệt để là thu thập các snapshot/video báo nhầm thực tế vào `custom-neg` và **train lại Stage-2 Verifier / mine hard negatives** theo [`services/ai-service/training/fire_verifier/README.md`](../services/ai-service/training/fire_verifier/README.md). |
| Bỏ sót lửa nhỏ hoặc lửa ở xa                                                                     | `CONFIDENCE`/`PEAK`/`VERIFIER` quá cao, hoặc lửa tĩnh ít rung bị chặn                                | Kiểm tra log/score thực tế; có thể chỉnh dần `PEAK=0.60`, hạ `FIRE_VERIFIER_CONFIDENCE_THRESHOLD=0.50` hoặc tắt `FIRE_VERIFIER_ENABLED=false` nếu đang bật Verifier (tránh tắt hoàn toàn `STATIC_SUPPRESSION` trên Production).                                                                                |
| Log Orchestrator báo `Fire rule/model snapshot mismatch`                                         | Lệch 1 trong 5 biến bắt buộc giữa Edge AI và Cloud SSM                                               | Đối chiếu lại 5 biến ở mục 2A giữa `edge-runtime.override.yml` và SSM `/camerai/<env>/runtime-env`, sau đó recreate container bị lệch.                                                                                                                                                                         |
| Health báo `DEGRADED`, nhiều `STALE_FRAME`                                                       | Trễ mạng Cloud↔Edge, lệch đồng hồ NTP hoặc Edge 2 vCPU quá tải                                       | Kiểm tra `timedatectl status` (`< 200 ms`), hạ `FIRE_SAMPLE_FPS=2` hoặc `FIRE_CPU_THREADS=1`, đảm bảo `FIRE_FRAME_MAX_AGE_SECONDS=2` và `FIRE_HEALTH_STALE_SECONDS=5`.                                                                                                                                         |
| Verifier đang bật nhưng không lọc được gì                                                        | Sai `FIRE_VERIFIER_MODEL_SHA256` hoặc thiếu file `.onnx` trong khi `FIRE_VERIFIER_FAIL_OPEN=true`    | Kiểm tra log `ai-service` tìm `Fire verifier unavailable` / `fail-open enabled`, đối chiếu `sha256sum /app/models/fire-verifier-mobilenetv3-v1.onnx`.                                                                                                                                                          |

---

## 6. Quy trình áp dụng, Kiểm tra & Rollback

### A. Áp dụng trên EC2 Edge (`/opt/camerai-edge`)

1. Backup file override hiện tại trước khi sửa (không chạy `git reset --hard` hay `git clean`).
2. Cập nhật `/opt/camerai-edge/edge-runtime.override.yml` theo mục 3A–3B.
3. Kiểm tra cấu hình và recreate container:
   ```sh
   cd /opt/camerai-edge
   ./compose.sh config --quiet
   ./compose.sh up -d --no-deps ai-service frigate
   ```
4. Đối chiếu checksum model & trạng thái health tại Edge (dùng **`AI_INTERNAL_TOKEN`** trong `/opt/camerai-edge/.edge.env`):
   ```sh
   docker exec "$(docker ps -q --filter name=ai-service | head -n1)" \
     sha256sum /app/models/fire-smoke-yolo26n-checkpoint-nms-v2.onnx
   # Nếu bật FIRE_VERIFIER_ENABLED=true, đối chiếu thêm file Stage-2 Verifier:
   # docker exec "$(docker ps -q --filter name=ai-service | head -n1)" sha256sum /app/models/fire-verifier-mobilenetv3-v1.onnx
   curl -s -H "X-Internal-Token: <AI_INTERNAL_TOKEN>" http://127.0.0.1:8000/fire/health
   ```
   _(Xác nhận `modelVersion` là `fire-smoke-yolo26n-checkpoint-nms-v2`. Lưu ý: `ai-service` chỉ lazy-load model khi nhận frame đầu tiên, nên ngay sau restart khi chưa có camera stream thì `status` là `STARTING` và `modelLoaded: false` — sẽ chuyển sang `READY` + `modelLoaded: true` sau khi có ít nhất 1 frame đi qua thành công. Nếu bật `FIRE_VERIFIER_ENABLED=true`, kiểm tra không có log `Fire verifier unavailable`.)_

### B. Áp dụng trên EC2 Cloud Orchestrator

_(Chỉ cần thực hiện bước này nếu có sửa **bất kỳ biến nào trong mục 3C**, đặc biệt là 5 biến bắt buộc đồng bộ ở mục 2A. Nếu chỉ chỉnh `STATIC_*`, `PEAK_*`, `VERIFIER_*`, `SAMPLE_FPS`, `CPU_THREADS` trên Edge thì **không** cần đụng Cloud Orchestrator. Lưu ý: GitHub CD không triển khai lên Edge EC2.)_

1. Cập nhật SSM Parameter Store `/camerai/staging/runtime-env` (hoặc `/camerai/production/runtime-env`), kiểu `SecureString`, tier **`Advanced`** (tối đa 8 KB).
2. Chạy lại CD deploy (hoặc kéo SSM mới đè vào `/opt/camerai/current/runtime.env`) rồi mới recreate container `orchestrator` — sửa SSM riêng lẻ sẽ chưa đổi file `runtime.env` đang gắn vào container. _(Đảm bảo trong DB đã bật `household_ai_module_settings.m3_fire_enabled = true` cho household cần theo dõi.)_
3. Kiểm tra trạng thái chéo từ Cloud (dùng **`INTERNAL_SERVICE_TOKEN`** trong Cloud SSM — khác với `AI_INTERNAL_TOKEN` của Edge):
   ```sh
   curl -s -H "X-Internal-Token: <INTERNAL_SERVICE_TOKEN>" https://<APP_DOMAIN>/api/v1/internal/fire/health
   ```
   _(Khi chưa có camera nào phát stream, endpoint sẽ báo `DEGRADED` kèm `NO_FRAMES`; khi có camera đang stream phải đạt **`READY`**, `ai.modelLoaded: true`, `staleFrames: 0`, `processingErrors: 0`.)_

### C. Nghiệm thu nhanh sau khi chỉnh thông số

- Phát **video lửa thật có chuyển động ngọn lửa** (không dùng ảnh tĩnh/video pause vì `FIRE_STATIC_SUPPRESSION_ENABLED=true` sẽ chặn vùng `0.50–0.84`) → phải tạo sự kiện `FIRE_SMOKE_DETECTED` (`P0`) + snapshot S3 + clip + SSE + thông báo.
- Đưa vật thể tĩnh màu cam/đỏ hoặc ảnh đèn tĩnh trước camera → phải **không** tạo cảnh báo cháy.

### D. Rollback khẩn cấp

- **Tắt nhanh M3 (không ảnh hưởng M1/M2a hay DB):** đặt `M3_ENABLED=false` (Edge AI + Cloud SSM) và `FRIGATE_FIRE_FRAMES_ENABLED=false` (Edge Frigate), sau đó recreate `frigate`, `ai-service`, `orchestrator`.
- **Quay về Stage-1 `checkpoint-nms-v1` (theo đúng bảng mục 1B — thiếu `FIRE_MODEL_PATH` hoặc file `.contract.json` sẽ gây lệch checksum / `MODEL_NOT_LOADED` và mất phát hiện lửa):**
  1. **Kiểm tra đủ 2 file model trên EC2 Edge (`/opt/camerai-edge/services/ai-service/models/`):**
     - `fire-smoke-yolo26n-checkpoint-nms.onnx` (`sha256`: `773e23d1896d82787819f665694bfbc33825081f7f7a0f5fa5b1c6a22cb54650`)
     - `fire-smoke-yolo26n-checkpoint-nms.contract.json` (bắt buộc phải nằm cùng thư mục vì `checkpoint-nms-v1` có `end2end=False`, và `model_sha256` bên trong phải khớp mã `sha256` trên; có thể stage/xác thực bằng `prepare_fire_model.py --source <onnx> --artifact-version fire-smoke-yolo26n-checkpoint-nms-v1`).
  2. **Cập nhật EC2 Edge (`edge-runtime.override.yml` → `ai-service`):** đổi đồng thời **cả 3 biến**:
     - `FIRE_MODEL_PATH: /app/models/fire-smoke-yolo26n-checkpoint-nms.onnx`
     - `FIRE_MODEL_VERSION: fire-smoke-yolo26n-checkpoint-nms-v1`
     - `FIRE_MODEL_SHA256: 773e23d1896d82787819f665694bfbc33825081f7f7a0f5fa5b1c6a22cb54650`
  3. **Cập nhật EC2 Cloud Orchestrator (SSM `/camerai/<env>/runtime-env`):** chỉ đổi `FIRE_MODEL_VERSION=fire-smoke-yolo26n-checkpoint-nms-v1` _(không thêm `FIRE_MODEL_PATH` hay `FIRE_MODEL_SHA256` vào Cloud SSM)_.
  4. **Recreate & kiểm tra 2 đầu:** recreate `ai-service` trên Edge và nạp lại `runtime.env` + recreate `orchestrator` trên Cloud. Sau đó đảm bảo có ít nhất 1 frame từ camera chạy qua (vì `ai-service` chỉ lazy-load và kiểm tra checksum/`.contract.json` ở frame đầu tiên; trước đó `/fire/health` chỉ báo `STARTING` với `modelLoaded: false`), rồi gọi `GET /fire/health` (Edge, dùng `AI_INTERNAL_TOKEN`) và `GET /api/v1/internal/fire/health` (Cloud, dùng `INTERNAL_SERVICE_TOKEN`) xác nhận `modelVersion` là `fire-smoke-yolo26n-checkpoint-nms-v1`, `modelLoaded: true`, trạng thái **`READY`**, không có lỗi `MODEL_NOT_LOADED` hay `Fire rule/model snapshot mismatch`.
  - _(Nếu rollback về bản cũ hơn `fire-smoke-yolo26n-v1` ở mục 1B, làm tương tự với `FIRE_MODEL_PATH: /app/models/fire-smoke-yolo26n.onnx`, `FIRE_MODEL_VERSION: fire-smoke-yolo26n-v1`, `FIRE_MODEL_SHA256: 1bd4ef98ef14f714b60474dd0bd87696bd0e4118efe1ae36c1a55c26bc92d6ed`; bản `nms-free-one-to-one` này không bắt buộc `.contract.json`.)_
