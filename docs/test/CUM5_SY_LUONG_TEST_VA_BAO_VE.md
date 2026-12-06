# Tài liệu Luồng Kiểm thử & Bảo vệ Hội đồng — Cụm 5 (Phạm Công Sỹ)

- **Thành viên phụ trách:** Phạm Công Sỹ (`Sỹ`)
- **Cụm tính năng:** Cụm 5 — Escalation & Rules (`T_low`, `T_wait`, `highWaitSeconds`), Notification Cloud (`SNS_EMAIL`, `SNS_SMS`, `CONNECT_CALL`, `claim/lease/outcome`, giữ `verified email` tới khi confirm), Telegram (`QR deep-link`, `family group`, `group ACK`, `webhook`, `retry/work workers`), M5 Wellness (`schedules`, `checks`, `presence`, `source adapter`, `scheduler`), AWS Lambda `argusai-staging-sender:live`, và Web UI (`AlertDeliverySettings`, `Escalation*`, `TelegramQrPanel`, `FamilyView`, `CaregiverSettingsView`, `EventNotifications`, `WellnessView`).
- **Phạm vi kiểm thử trong đợt này:** Tầng 1 (**Unit Test**, ngưỡng nghiêm ngặt `> 90.00%`) và Tầng 2 (**Integration Test** với PostgreSQL 16 Testcontainers) trên mã nguồn Staging (`origin/main`, commit gốc `0a66479`).
- **Nhánh làm việc:** `test/c5-unit-integration-tests`
- **File Excel đồng bộ báo cáo nhóm:** `docs/test/BAO_CAO_CUM5_SY_UNIT_INTEGRATION.xlsx`

---

## 1. Tổng quan Kết quả Trước & Sau khi Bổ sung

| Thành phần Cụm 5 (`OWNED_SOURCE_FILES`)                          | Baseline Lines         | Final Lines              | Tăng trưởng | Final Branches           | Số lượng test                       | Gate `> 90.00%`                |
| ---------------------------------------------------------------- | ---------------------- | ------------------------ | ----------- | ------------------------ | ----------------------------------- | ------------------------------ |
| Orchestrator (`apps/orchestrator`, 53 file)                      | 60.84% (1409/2316)     | **93.18%** (2158/2316)   | **+32.34%** | 82.32% (1290/1567)       | 33 suites / 358 unit tests PASS     | **ĐẠT**                        |
| Web (`apps/web`, 15 file)                                        | 77.84% (1925/2473)     | **93.85%** (2321/2473)   | **+16.01%** | 88.42% (519/587)         | 14 suites / 88 unit tests PASS      | **ĐẠT**                        |
| Sender Lambda (`services/aws-workers/sender/handler.py`, 1 file) | 98.94% (186/188)       | **100.00%** (188/188)    | **+1.06%**  | **100.00%** (74/74)      | 1 suite / 56 unit tests PASS        | **ĐẠT**                        |
| **Tổng Unit Test Cụm 5 (69 file sở hữu)**                        | **70.73%** (3520/4977) | **93.77%** (4667/4977)   | **+23.04%** | **84.53%** (1883/2228)   | **48 suites / 502 unit tests PASS** | **ĐẠT**                        |
| Integration Test Tầng 2 (PostgreSQL 16 Testcontainers)           | 120 tests (5 suites)   | **121 tests (5 suites)** | **+1 test** | Tách riêng khỏi Unit cov | **5 suites / 121 IT tests PASS**    | **ĐẠT (Docker 29.9.2 + PG16)** |

> **Cam kết ranh giới sở hữu:** Không chỉnh sửa mã nguồn production; không chạm vào bất kỳ file nào trong danh sách `EXPLICIT_EXCLUDES` (bao gồm `fire-image-evidence.ts`, `household-client.ts`, `ai-results`, `cloud-queue`, `services/ai-service`, `infra/frigate`).

---

## 2. Bản đồ Đánh dấu các Phần Test (Đã có sẵn / Đã sửa / Mới bổ sung)

### 2.1. Các file Unit Test MỚI BỔ SUNG (9 file)

| File test mới tạo                                                  | File nguồn được phủ                                                                                                                                              | Lý do bổ sung & Độ phủ đạt được                                                                                                                                                   |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/orchestrator/test/notification-cloud-core.spec.ts`           | `notification-claim.ts`, `notification-delivery.ts`, `notification-cloud.service.ts`                                                                             | Trước đây 3 file lõi cloud chỉ đạt 11%–12% lines. Sau bổ sung: `notification-claim.ts` **100%**, `notification-delivery.ts` **100%**, `notification-cloud.service.ts` **96.88%**. |
| `apps/orchestrator/test/escalation.repository.spec.ts`             | `escalation.repository.ts`                                                                                                                                       | Trước đây đạt 12.24% lines. Sau bổ sung: **100.00%** lines, **98.36%** branches.                                                                                                  |
| `apps/orchestrator/test/telegram-core.spec.ts`                     | `notifications.repository.ts`, `telegram-callback.service.ts`, `telegram-work.repository.ts`, `telegram-webhook.repository.ts`, `telegram-webhook.controller.ts` | Trước đây 5 file đạt 0%–33% lines. Sau bổ sung: cả 5 file đều đạt **100.00%** lines.                                                                                              |
| `apps/orchestrator/test/ffmpeg-alert-image.renderer.spec.ts`       | `ffmpeg-alert-image.renderer.ts`                                                                                                                                 | Trước đây 0%. Sau bổ sung: **100.00%** lines & **100.00%** branches (mock `spawn` + `fire-image-evidence`).                                                                       |
| `apps/orchestrator/test/wellness-source.adapter.spec.ts`           | `wellness-source.adapter.ts`                                                                                                                                     | Trước đây 6.35%. Sau bổ sung: **97.62%** lines & **89.80%** branches.                                                                                                             |
| `apps/orchestrator/test/wellness.repository.spec.ts`               | `wellness.repository.ts`                                                                                                                                         | File lớn nhất Cụm 5 (258 lines), trước đây 1.94%. Sau bổ sung: **99.22%** lines (256/258).                                                                                        |
| `apps/web/src/lib/wellness-client.spec.ts`                         | `apps/web/src/lib/wellness-client.ts`                                                                                                                            | Trước đây 0%. Sau bổ sung: **100.00%** lines & **100.00%** branches.                                                                                                              |
| `apps/web/src/hooks/useEscalationRules.spec.tsx`                   | `apps/web/src/hooks/useEscalationRules.ts`                                                                                                                       | Trước đây 0% (156 lines). Sau bổ sung: **96.79%** lines & **89.09%** branches.                                                                                                    |
| `apps/web/src/components/settings/EscalationRulesSection.spec.tsx` | `EscalationRulesSection.tsx` & `settings/index.ts`                                                                                                               | Trước đây 0% (98 lines). Sau bổ sung: **100.00%** lines cho cả 2 file.                                                                                                            |

### 2.2. Các file Test ĐÃ SỬA / MỞ RỘNG (4 file)

| File test đã mở rộng                                        | Nội dung bổ sung                                                                                                                                                                                                                 | Tác động                                                                                     |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `services/aws-workers/sender/test_handler.py`               | Thêm 2 case: (1) personal email thiếu `destination` (L130) bị chặn `BLOCKED_PROVIDER`; (2) cạn Lambda time budget trước `list_subscriptions_by_topic` (L251) trả `LAMBDA_TIME_BUDGET`.                                           | Đưa `handler.py` từ 98% lên **100.00%** Statements (188/188) & **100.00%** Branches (74/74). |
| `apps/orchestrator/test/wellness-scheduler.service.spec.ts` | Thêm 4 nhóm test: `onModuleInit`/`onModuleDestroy`, `tick()` khi `M5_ENABLED=true` & lỗi DB, các quyết định biên (`SKIPPED_DISABLED`, `SKIPPED_SUPERSEDED`, `MISSED`, active event, `retryRun`), và `computeScheduleOccurrence`. | Đưa `wellness-scheduler.service.ts` từ 55.66% lên **99.06%** lines.                          |
| `apps/web/src/components/household/FamilyView.spec.tsx`     | Thêm test submit form tạo thành viên Viewer, xác nhận xóa thành viên, và thêm/sửa/xóa liên hệ khẩn cấp (`ContactForm`).                                                                                                          | Đưa `FamilyView.tsx` từ 67.55% lên **97.34%** lines.                                         |
| `apps/orchestrator/test/telegram-db.integration.spec.ts`    | Thêm kịch bản tích hợp #16: xác nhận nhóm gia đình (**Group ACK**) với `household_settings.telegram_group_chat_id` & `shares_camera_household`, đồng thời chặn người ngoài hộ.                                                   | Hoàn thiện khoảng trống Integration Test cho tính năng nhóm Telegram gia đình.               |

---

## 3. Luồng Nghiệp vụ & Luồng Kiểm thử Chi tiết theo 5 Phân hệ Cụm 5

### 3.1. Luồng 1: Escalation & Escalation Rules (`T_low`, `T_high`, `T_wait`, `highWaitSeconds`)

```mermaid
flowchart LR
  A["AI Event DETECTED"] --> B{"EscalationPolicy<br/>(T_low / T_high)"}
  B -- "confidence < T_low" --> C["Ghi nhận nội bộ<br/>Không gửi Telegram"]
  B -- "T_low <= conf < T_high" --> D["NOTIFIED<br/>deadline = detected_at + T_wait"]
  B -- "conf >= T_high" --> E["NOTIFIED<br/>deadline = detected_at + highWaitSeconds"]
  D --> F{"Xác nhận trước hạn?<br/>(Web / Telegram)"}
  E --> F
  F -- "IM_OK" --> G["RESOLVED"]
  F -- "NEED_HELP" --> H["ESCALATED ngay"]
  F -- "Quá hạn (Deadline Worker)" --> H
```

- **Unit Test (Mock DB/PoolClient):**
  - `escalation-policy.spec.ts` & `escalation-rule-policy.spec.ts` kiểm tra bảng quyết định (**Decision Table**) và giá trị biên (**BVA**) của `T_low`, `T_high`, `T_wait`, `highWaitSeconds` (cấm `highWaitSeconds >= T_wait`).
  - `escalation-engine.service.spec.ts` & `escalation-deadline-worker.service.spec.ts` kiểm tra máy trạng thái (**State Transition**) `DETECTED → NOTIFIED → RESOLVED/ESCALATED`.
  - `escalation.repository.spec.ts` (**mới**) kiểm tra optimistic locking (`EventVersionConflictError`), truy vấn `FOR UPDATE`, ủy quyền `authorizeTelegramConfirmation`, và định tuyến `createNotificationIntents`.
- **Integration Test (PostgreSQL 16):**
  - `escalation-high-wait-db.integration.spec.ts` (**11/11 PASS**) & `escalation-rules.repository.integration.spec.ts` (**4/4 PASS**) xác minh ràng buộc `CHECK` ngay ở tầng DB (chặn `high_wait >= base_wait` kể cả bỏ qua API), lưu `rule_snapshot` không làm reset event cũ, và ghi audit log `before/after`.
- **Lưu ý Staging về Step Functions:** `DEADLINE_DRIVER=stepfunctions` hiện nằm trên nhánh `feat/us-13-aws-deadline-stepfunctions`, chưa merge vào `origin/main`. Toàn bộ test bám sát cơ chế `EscalationDeadlineWorkerService` đang chạy thực tế trên Staging.

---

### 3.2. Luồng 2: Notification Cloud (`SNS_EMAIL`, `SNS_SMS`, `CONNECT_CALL`) & Sender Lambda

```mermaid
sequenceDiagram
  participant E as EscalationRepository
  participant NC as NotificationCloudService
  participant Q as SQS (Jobs / Results)
  participant L as Sender Lambda (handler.py)
  participant AWS as AWS SNS / Connect

  E->>NC: enqueuePersonalIntents / enqueueIntent
  NC->>Q: cloud_jobs (envelope v1, không PII)
  Q->>L: SQS Batch Trigger
  L->>NC: GET /internal/notifications/:id (context)
  L->>NC: POST /internal/notifications/:id/claim (lease + cap + cooldown)
  alt disposition = CLAIMED (REAL) & còn time budget
    L->>AWS: list_subscriptions_by_topic (email cá nhân) + publish / start_outbound_voice_contact
    L->>NC: PUT /internal/notifications/:id/result (durable cache)
    L->>Q: Send notification.outcome -> Results Queue
    Q->>NC: applyResult (idempotent ACCEPTED / DUPLICATE)
  else NO_OP / DRY_RUN / LEASE_EXPIRED / LAMBDA_TIME_BUDGET
    L->>NC: Lưu outcome không gọi AWS provider
  end
```

- **Unit Test Backend (`notification-cloud-core.spec.ts` mới + 6 spec sẵn có):**
  - Phủ 100% các nhánh rào chắn (**Fencing**) trong `notification-claim.ts`: `ALREADY_SENT`, `CANCELLED`, `UNCERTAIN` (khi `REAL` lease hết hạn), `RESOLVED`, `STALE_VERSION`, `EXPIRED`, `CAP_EXCEEDED`, và `409 BUSY` khi cooldown còn hiệu lực.
  - Phủ 100% `notification-delivery.ts`: kiểm tra `dryRunDelivery()` xóa sạch PII (`destination`, `topicArn`, `instanceId`), và hash `recipientKey` bằng SHA-256.
  - Phủ `NotificationSettingsController` (`settings-api`, `settings-unit`): chứng minh nguyên tắc **giữ nguyên `verified email` cũ cho tới khi email mới được xác nhận** và chống spam xác minh (`alert-verification-limit.ts`).
- **Unit Test Lambda (`services/aws-workers/sender/test_handler.py` — 56/56 PASS, 100% coverage):**
  - Kiểm tra xác thực môi trường (`[ArgusAI][STAGING]` prefix, không bao giờ gửi sang topic `production`), kiểm tra `sole_confirmed_email`, và 2 case mới phủ 100% nhánh thiếu `destination` (L130) & cạn Lambda time budget (L251).
- **Integration Test (`notification-cloud.integration.spec.ts` — 60/60 PASS):**
  - Kiểm thử cạnh tranh thực tế trên PostgreSQL 16 với `pg_advisory_xact_lock` và `FOR UPDATE`: hai worker claim song song không thể vượt cap/cooldown, rollback trọn vẹn khi ghi outcome lỗi, và kiểm tra `PDA-PREF-10/11/12`.

---

### 3.3. Luồng 3: Telegram QR Deep-link, Family Group & Group ACK

```mermaid
flowchart TD
  W["Web CaregiverSettingsView / FamilyView"] -->|"POST link / group-link"| LS["TelegramLinkService<br/>(token dùng 1 lần, hash SHA-256)"]
  LS --> QR["TelegramQrPanel<br/>(deep-link join_ / grp_)"]
  TG["Telegram Bot Webhook"] --> G["TelegramWebhookGuard<br/>(secret header)"]
  G --> WR["TelegramWebhookRepository<br/>(dedup update_id trước ACK)"]
  WR --> WW["TelegramWorkWorkerService"]
  WW -->|"LINK / GROUP_LINK"| LR["TelegramLinkRepository"]
  WW -->|"CALLBACK cf:id:ok|help"| CB["TelegramCallbackService"]
  CB -->|"Event thường"| ENG["EscalationEngineService.confirmInitial"]
  CB -->|"Wellness check"| WS["WellnessService.confirmCheck"]
```

- **Unit Test (`telegram-core.spec.ts` & `ffmpeg-alert-image.renderer.spec.ts` mới + 9 spec sẵn có):**
  - Kiểm tra `parseCallbackData()`, điều hướng callback giữa Escalation và Wellness, xử lý xung đột `ConflictException` / `ForbiddenException`, lease của `NotificationsRepository` & `TelegramWorkRepository`, và dedup `update_id` trong `TelegramWebhookRepository`.
  - Kiểm tra `FfmpegAlertImageRenderer`: vẽ khung cảnh báo bằng `ffmpeg`, cắt tiến trình bằng `SIGKILL` nếu vượt `maxBytes` hoặc `timeoutMs`.
- **Integration Test (`telegram-db.integration.spec.ts` — 20/20 PASS, đã bổ sung case Group ACK):**
  - Kiểm tra cạnh tranh callback vs deadline, 2 actor bấm đồng thời, retry 4 lần theo backoff `2/4/8s`, và **case mới Group ACK**: xác minh thành viên cùng hộ (`shares_camera_household`) bấm `IM_OK` trong nhóm gia đình (`telegram_group_chat_id`) chuyển sự kiện sang `RESOLVED`, còn người ngoài hộ bị từ chối.

---

### 3.4. Luồng 4: M5 Wellness (Giám sát An sinh)

```mermaid
flowchart LR
  M1["M1_FACE Known +<br/>Frigate Metadata"] --> SA["WellnessSourceAdapter<br/>(MOTION / ARRIVAL / DEPARTURE)"]
  SA --> DB["PostgreSQL<br/>(observations & presence)"]
  SCH["WellnessSchedulerService<br/>(tick / materialize / claim)"] --> EVAL{"Đánh giá Run"}
  EVAL -- "Presence = AWAY" --> S1["SKIPPED_AWAY"]
  EVAL -- "Có hoạt động trong lookback" --> S2["SKIPPED_ACTIVITY"]
  EVAL -- "Tắt M5 / đổi version / trễ catch-up" --> S3["SKIPPED_DISABLED /<br/>SUPERSEDED / MISSED"]
  EVAL -- "Không hoạt động" --> AL["Tạo WELLNESS_TIMEOUT (P2)<br/>Gửi Telegram hỏi Resident"]
  AL -- "Quá grace_seconds hoặc<br/>quá delivery_deadline" --> ESC["Escalate tới Caregiver<br/>+ CONNECT_CALL"]
```

- **Unit Test (`wellness.repository.spec.ts` & `wellness-source.adapter.spec.ts` mới, `wellness-scheduler.service.spec.ts` mở rộng + 3 spec sẵn có):**
  - Phủ 99.22% `wellness.repository.ts`, 99.06% `wellness-scheduler.service.ts`, 97.62% `wellness-source.adapter.ts`.
  - Kiểm tra chính xác thuật toán đổi phía qua ranh giới cửa (`directionSamples = 2`), tính giờ địa phương theo múi giờ (`computeScheduleOccurrence`), và rollback transaction khi lỗi DB.
- **Integration Test (`wellness-db.integration.spec.ts` — 26/26 PASS):**
  - Chạy 2 replica scheduler song song đảm bảo chỉ tạo 1 yêu cầu đang mở, kiểm tra ranh giới cửa sổ lookback, và cô lập lịch sử 24h theo đúng hộ gia đình.

---

### 3.5. Luồng 5: Web Frontend (`apps/web`)

- **Unit Test mới (`wellness-client.spec.ts`, `useEscalationRules.spec.tsx`, `EscalationRulesSection.spec.tsx`) + mở rộng (`FamilyView.spec.tsx`) + 10 spec sẵn có:**
  - Tổng **14 suites / 88 tests PASS**, phủ **93.85% Lines** và **88.42% Branches** trên 15 file sở hữu.
  - Mock sạch `@/lib/household-client` (thuộc Cụm 1 của ĐA) theo đúng nguyên tắc cô lập Unit Test.

---

## 4. Kiến thức Kiểm thử Phần mềm Áp dụng (Trọng tâm Trả lời Hội đồng)

1. **Phân biệt rõ Black-box vs White-box đã áp dụng:**
   - _Black-box:_ **Equivalence Partitioning (EP)** cho input email/phone/config; **Boundary Value Analysis (BVA)** cho `T_low`, `T_high`, `highWaitSeconds < T_wait`, `maxBytes`, `timeoutMs`, `catchupSeconds`; **Decision Table** cho `EscalationPolicy`, `readDelivery`, `claimNotification`; **State Transition** cho vòng đời Event (`DETECTED → NOTIFIED → RESOLVED/ESCALATED`) và Notification (`PENDING → SENT/FAILED/SKIPPED`).
   - _White-box:_ Phân tích **CFG / Branch Coverage** cho các nhánh bảo mật và chống lặp (`claimNotification`, `sole_confirmed_email`, `lockOutcomeJob`, `evaluateSingleRun`), trình bày cụ thể trong sheet `05_Hop_trang` của file Excel.
2. **Tại sao tách riêng Unit Test (Mock) và Integration Test (PostgreSQL 16 Testcontainers)?**
   - **Unit Test** cô lập từng hàm/class bằng Test Doubles (`jest.fn`, `vi.mock`, `unittest.mock`), chạy cực nhanh (~1–30s), dễ ép các nhánh lỗi hiếm (`TimeoutError`, `SIGKILL`, `409 Conflict`, `LAMBDA_TIME_BUDGET`) và đo chuẩn chỉ số **Code Coverage `> 90.00%`**.
   - **Integration Test** không tính vào Unit Coverage mà dùng **PostgreSQL 16 thật qua Testcontainers** để kiểm chứng những thứ mock không thể chứng minh: khóa đồng thời `FOR UPDATE SKIP LOCKED`, `pg_advisory_xact_lock`, ràng buộc `CHECK`, hàm SQL `shares_camera_household` / `can_access_camera`, và transaction rollback.
3. **Giải thích trung thực phần chưa phủ (< 100%) và giới hạn môi trường:**
   - **Một số file lẻ dưới 90%** (ví dụ `wellness.service.ts` 67.16%, `escalation-engine.service.ts` 74.24%, `CaregiverSettingsView.tsx` 83.69%): chủ yếu là các nhánh fallback lỗi hiếm, decorator metadata của NestJS DTO, hoặc form phụ (đổi mật khẩu/profile) — trong khi toàn bộ tổng Cụm 5 ở cả 3 tầng đều vượt xa mốc `> 90.00%` (Orchestrator **93.18%**, Web **93.85%**, Lambda **100.00%**).
   - **Integration Test trên PostgreSQL 16 thật (Docker 29.9.2):** Toàn bộ **5/5 suites / 121/121 tests đã chạy PASS 100%** trên PostgreSQL 16 (`notification-cloud` 60/60, `wellness-db` 26/26, `telegram-db` 20/20 gồm case mới Group ACK, `escalation-high-wait-db` 11/11, và `escalation-rules.repository` 4/4 với seed `0001_demo_data.sql`). Toàn bộ **27/27 nhóm test case** trong file Excel đạt **100% PASS (0 Fail, 0 Blocked)**.

---

## 5. Bộ Câu hỏi Dự kiến từ Hội đồng & Gợi ý Trả lời Ngắn

- **Hỏi 1:** _Làm sao đảm bảo hệ thống không gửi trùng email/SMS/cuộc gọi khi SQS gửi lại message (at-least-once) hoặc Lambda bị timeout?_
  - **Đáp:** Dùng cơ chế **Claim + Lease Fencing + Durable Cache** đã test ở cả Unit (`notification-cloud-core.spec.ts`, `test_handler.py`) và Integration (`notification-cloud.integration.spec.ts`). Trước khi gọi SNS/Connect, Lambda phải `POST /claim` lấy `attemptId` và `leaseUntil`. Nếu lần đầu `REAL` bị hết lease mà chưa có kết quả, lần sau backend tự động chuyển sang `NO_OP (UNCERTAIN)` để chặn gọi provider lần 2. Sau khi gọi provider, kết quả được ghi bền vững qua `PUT /result` trước khi đẩy lên SQS Results.
- **Hỏi 2:** _Khi Caregiver đổi địa chỉ email nhận cảnh báo nhưng chưa xác nhận email mới, cảnh báo khẩn cấp sẽ đi đâu?_
  - **Đáp:** `NotificationSettingsController` và `EmailNotificationSettingsService` giữ nguyên địa chỉ `verified email` cũ cho tới khi email mới được xác nhận (`verified_at <= clock_timestamp()`). Nếu link xác nhận email mới hết hạn (`PDA-PREF-10`), hệ thống không promote email mới.
- **Hỏi 3:** _Trong nhóm Telegram gia đình, nếu có người ngoài hộ bấm nút "Tôi ổn" thì sao?_
  - **Đáp:** `EscalationRepository.authorizeTelegramConfirmation` kiểm tra đồng thời `telegram_user_id`, `provider_chat_id = household_settings.telegram_group_chat_id`, quyền `can_access_camera`, và `shares_camera_household(u.id, recipient.id)`. Đã chứng minh bằng cả Unit Test (`escalation.repository.spec.ts`) và Integration Test mới bổ sung (`telegram-db.integration.spec.ts`, case #16).
- **Hỏi 4:** _Chỉ số coverage > 90% của em có bị "làm đẹp" bằng cách xóa file hoặc đụng vào code người khác không?_
  - **Đáp:** Không. Toàn bộ coverage được lọc đúng trên danh sách khóa cứng 69 `OWNED_SOURCE_FILES` từ sheet `Phân công`, loại trừ đầy đủ `EXPLICIT_EXCLUDES`, không sửa bất kỳ dòng mã production nào, và tuân thủ cổng `CI_DIFF_COVERAGE_GATE` (`covered * 100 > total * 90`).
