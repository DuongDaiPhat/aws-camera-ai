# Kế hoạch triển khai: Kết nối Telegram qua QR Code & Nhóm gia đình (Phương pháp 3)

- **Nhánh triển khai:** `feat/telegram-qr-family-group`
- **Ngày tạo:** 2026-11-30
- **Phạm vi:** `db/migrations`, `api/openapi.yaml`, `packages/contracts`, `apps/orchestrator`, `apps/web`
- **Mục tiêu:** Thay thế luồng liên kết thủ công (`/start <token>` copy/paste) bằng luồng **QR Code qua Bot trung gian → Liên kết định danh 1-1 → Bot tự động cấp link 1 lần vào Group Telegram gia đình**, đảm bảo tiện lợi trên nhiều thiết bị và tách biệt tuyệt đối giữa các hộ gia đình.

---

## 1. Kiến trúc & Luồng hoạt động

### 1.1. Giai đoạn A — Chủ hộ gắn Group Telegram gia đình _(Làm 1 lần duy nhất cho mỗi hộ)_

> **Giới hạn của Telegram Bot API:** Bot không thể tự tạo Group mới. Chủ hộ cần tạo sẵn 1 nhóm Telegram gia đình, sau đó thêm Bot vào nhóm làm Admin (quyền _Invite Users via Link_).

```mermaid
sequenceDiagram
    actor Owner as Chủ hộ (Web)
    participant API as Orchestrator API
    participant TG as Telegram App / Bot API
    participant Worker as TelegramWorkWorker

    Owner->>API: POST /household/telegram/group-link
    API-->>Owner: { deepLink: "https://t.me/<bot>?startgroup=grp_<token>&admin=invite_users", expiresAt }
    Owner->>TG: Bấm nút / quét QR → chọn nhóm gia đình → thêm Bot làm Admin
    TG->>API: POST /webhooks/telegram (/start@<bot> grp_<token> trong group)
    API->>Worker: Lưu inbox & xử lý bất đồng bộ
    Worker->>Worker: Xác thực tokenHash → cập nhật household_settings.telegram_group_chat_id
    Worker->>TG: sendMessage vào Group ("Đã kết nối nhóm Camera Gia Đình thành công")
```

### 1.2. Giai đoạn B — Thành viên quét QR để liên kết & vào Group gia đình

```mermaid
sequenceDiagram
    actor Member as Thành viên (Điện thoại)
    participant Web as Web Dashboard (PC / Mobile)
    participant API as Orchestrator API
    participant TG as Telegram App / Bot API
    participant Worker as TelegramWorkWorker

    Web->>API: POST /auth/telegram/link (hoặc POST /household/members/:id/telegram-link)
    API-->>Web: { deepLink: "https://t.me/<bot>?start=join_<token>", expiresAt }
    Web->>Web: Render QR Code + bắt đầu polling trạng thái (3s/lần)
    Member->>TG: Quét QR Code → mở chat Bot → bấm Start
    TG->>API: POST /webhooks/telegram (/start join_<token>, from.id, chat.id)
    API->>Worker: Lưu inbox & xử lý bất đồng bộ
    Worker->>Worker: Consume tokenHash → lưu users.telegram_user_id & telegram_chat_id
    Worker->>TG: createChatInviteLink(household.telegram_group_chat_id, member_limit=1, expire_date=+10m)
    TG-->>Worker: { invite_link: "https://t.me/+..." }
    Worker->>TG: sendMessage(chat.id) kèm nút URL "Vào nhóm Camera Gia Đình"
    Member->>TG: Bấm nút → Join Group
    Web->>API: Polling thấy telegramLinked = true → tự đóng QR & hiện tích xanh
```

### 1.3. Cơ chế cô lập đa hộ gia đình (Multi-Household Isolation)

Hệ thống chỉ cần **1 con Bot Telegram duy nhất** phục vụ nhiều hộ gia đình mà **không bao giờ trùng nhóm**:

- Mỗi hộ gia đình được xác định bởi `camera_household_root(user_id)` (bảng `household_settings`, khóa chính `owner_user_id`).
- Cột `household_settings.telegram_group_chat_id` có ràng buộc **`UNIQUE`**, đảm bảo 1 Group Telegram không thể gắn cho 2 hộ khác nhau.
- Mỗi mã QR gắn chặt với `user_id` → suy ra đúng hộ gia đình → Bot chỉ gọi `createChatInviteLink` trên đúng `telegram_group_chat_id` của hộ đó.
- Khi có sự cố từ camera thuộc hộ A, cảnh báo chỉ gửi vào `telegram_group_chat_id` của hộ A; chỉ thành viên thuộc hộ A mới có quyền bấm nút xác nhận (ACK).

---

## 2. Cấu hình môi trường

Cập nhật `.env.example` và cấu hình triển khai:

```env
# Username của bot (không kèm ký tự @), dùng để sinh Deep Link & QR Code
TELEGRAM_BOT_USERNAME=CameraAiFamilyBot

# Thời hạn hiệu lực của invite link 1 lần vào Group (giây, mặc định 600 = 10 phút)
TELEGRAM_GROUP_INVITE_TTL_SECONDS=600
```

---

## 3. Thiết kế Database Migration

Tạo migration mới `db/migrations/0028_telegram_family_group.sql`:

```sql
BEGIN;

-- 1. Lưu cấu hình Group Telegram riêng cho từng hộ gia đình
ALTER TABLE household_settings
  ADD COLUMN IF NOT EXISTS telegram_group_chat_id TEXT,
  ADD COLUMN IF NOT EXISTS telegram_group_title TEXT,
  ADD COLUMN IF NOT EXISTS telegram_group_linked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_group_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- Đảm bảo 1 Group Telegram không bị gắn trùng cho 2 hộ gia đình khác nhau
CREATE UNIQUE INDEX IF NOT EXISTS idx_household_settings_telegram_group_chat_id
  ON household_settings (telegram_group_chat_id)
  WHERE telegram_group_chat_id IS NOT NULL;

-- 2. Mở rộng telegram_link_requests để hỗ trợ cả USER_LINK và GROUP_LINK
ALTER TABLE telegram_link_requests
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'USER_LINK'
    CHECK (purpose IN ('USER_LINK', 'GROUP_LINK')),
  ADD COLUMN IF NOT EXISTS household_owner_id UUID REFERENCES users (id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_telegram_link_requests_household_purpose
  ON telegram_link_requests (household_owner_id, purpose, created_at DESC)
  WHERE household_owner_id IS NOT NULL;

COMMIT;
```

> **Lưu ý về trường hợp 1 người theo dõi 2 hộ gia đình khác nhau:** Hiện tại `telegram-link.repository.ts` đang chặn 1 `telegram_user_id` gắn với 2 bản ghi `users` khác nhau. Trong giai đoạn đầu, giữ nguyên ràng buộc này để đảm bảo an toàn định danh 1-1; nếu sau này cần 1 nick Telegram theo dõi nhiều hộ, chỉ cần thu hẹp điều kiện kiểm tra trùng xuống trong cùng `camera_household_root`.

---

## 4. Kế hoạch thay đổi Backend (`apps/orchestrator`)

### 4.1. Telegram Channel Interface & Adapter

- **File:** `apps/orchestrator/src/notifications/notification-channel.interface.ts`
  - Mở rộng `TelegramButtons` để hỗ trợ cả nút callback lẫn nút URL:
    ```ts
    export type TelegramInlineButton =
      { text: string; callback_data: string } | { text: string; url: string };

    export interface TelegramButtons {
      inline_keyboard: TelegramInlineButton[][];
    }
    ```
  - Thêm vào interface `TelegramChannel`:
    ```ts
    createChatInviteLink(
      chatId: string,
      options: { memberLimit?: number; expireDateUnix?: number; name?: string },
    ): Promise<{ inviteLink: string }>;
    ```
    _(Tùy chọn mở rộng)_ `removeChatMember(chatId: string, telegramUserId: string): Promise<void>`.
- **File:** `apps/orchestrator/src/notifications/telegram/telegram.adapter.ts`
  - Triển khai `createChatInviteLink`: gọi `this.call<{ invite_link: string }>('createChatInviteLink', { chat_id: chatId, member_limit: options.memberLimit, expire_date: options.expireDateUnix, name: options.name })`.
  - Xử lý rõ lỗi thiếu quyền Admin (`400`/`403` — `not enough rights to manage chat invite link`) để worker không retry vô hạn mà thông báo lại cho người dùng/chủ hộ.

### 4.2. API tạo mã liên kết & QR Deep Link

- **File:** `apps/orchestrator/src/notifications/telegram/telegram-link.service.ts`
  - Đọc `TELEGRAM_BOT_USERNAME` từ `ConfigService`.
  - Kiểm tra độ dài payload của Deep Link luôn `<= 64` ký tự (`join_` + 43 ký tự `base64url` = 48 ký tự; `grp_` + 43 ký tự = 47 ký tự).
  - Cập nhật `create(userId)` trả về `{ linkToken, deepLink, expiresAt }`, trong đó:
    ```ts
    deepLink = botUsername ? `https://t.me/${botUsername}?start=join_${linkToken}` : null;
    ```
  - Thêm `createForMember(actorUserId, targetMemberId)`: kiểm tra `actorUserId` có vai trò `ADMIN` hoặc `CAREGIVER` (chủ hộ) và `targetMemberId` thuộc cùng `camera_household_root`, sau đó tạo `USER_LINK` cho `targetMemberId`.
  - Thêm `createGroupLink(actorUserId)`: kiểm tra quyền chủ hộ, tạo bản ghi `telegram_link_requests` với `purpose = 'GROUP_LINK'` và `household_owner_id = camera_household_root(actorUserId)`, trả về:
    ```ts
    deepLink = `https://t.me/${botUsername}?startgroup=grp_${linkToken}&admin=invite_users`;
    ```
  - Thêm `unlinkGroup(actorUserId)`: xóa `telegram_group_chat_id` khỏi `household_settings` khi chủ hộ muốn đổi nhóm.
- **File:** `apps/orchestrator/src/notifications/telegram/telegram-link.controller.ts`
  - Giữ nguyên `POST /auth/telegram/link` (mở rộng response thêm `deepLink`).
  - Bổ sung:
    - `POST /household/telegram/group-link` — tạo Deep Link / QR gắn Group gia đình.
    - `DELETE /household/telegram/group-link` — hủy liên kết Group gia đình.
    - `GET /household/telegram/group` — trả trạng thái Group hiện tại (`linked`, `groupTitle`, `linkedAt`, `groupAlertsEnabled`).
    - `POST /household/members/:memberId/telegram-link` — chủ hộ tạo QR cho thành viên cụ thể.
- **File:** `apps/orchestrator/src/notifications/telegram/telegram-link.repository.ts`
  - Cập nhật `consume(tokenHash, telegramUserId, chatId)` trả về object chi tiết thay vì `boolean`:
    ```ts
    { linked: boolean; userId?: string; householdGroupChatId?: string | null; householdGroupTitle?: string | null }
    ```
  - Thêm `consumeGroupLink(tokenHash, groupChatId, groupTitle, actorTelegramUserId)`:
    - Kiểm tra `purpose = 'GROUP_LINK'`, chưa `consumed_at`, còn hạn.
    - Kiểm tra `groupChatId` chưa thuộc hộ gia đình khác (nếu trùng → trả lỗi rõ ràng).
    - Upsert `household_settings` cập nhật `telegram_group_chat_id`, `telegram_group_title`, `telegram_group_linked_at = now()`.

### 4.3. Webhook Parsing & Worker xử lý

- **File:** `apps/orchestrator/src/notifications/telegram/telegram-webhook.service.ts`
  - Mở rộng `TelegramUpdate` union thêm:
    ```ts
    | { kind: 'GROUP_LINK'; updateId: number; token: string; actorId: string; chatId: string; chatTitle: string | null }
    ```
  - Trong `parseMessage`:
    - Nếu `chat.type === 'private'` và `text.startsWith('/start ')`:
      - Hỗ trợ cả `/start join_<token>` (bóc prefix `join_`) và `/start <token>` (tương thích ngược với luồng cũ).
    - Nếu `chat.type === 'group' || chat.type === 'supergroup'` và text khớp `/^\/start(?:@\w+)?\s+grp_([A-Za-z0-9_-]+)$/`:
      - Trả về `{ kind: 'GROUP_LINK', updateId, token, actorId, chatId, chatTitle }`.
- **File:** `apps/orchestrator/src/notifications/telegram/telegram-work-worker.service.ts`
  - Với `update.kind === 'GROUP_LINK'`:
    - Gọi `links.consumeGroupLink(...)`.
    - Gửi tin nhắn xác nhận vào Group (`"Đã kết nối nhóm Telegram với hộ gia đình CameraAI thành công."`).
  - Với `update.kind === 'LINK'`:
    - Gọi `links.consume(...)`.
    - Nếu `linked === true` và có `householdGroupChatId`:
      - Gọi `telegram.createChatInviteLink(householdGroupChatId, { memberLimit: 1, expireDateUnix })`.
      - Gửi tin nhắn riêng cho thành viên kèm nút Inline URL `[ 👉 Vào nhóm <groupTitle> ]`.
      - Nếu `createChatInviteLink` lỗi do bot thiếu quyền Admin: vẫn gửi thông báo liên kết tài khoản cá nhân thành công + nhắc chủ hộ cấp quyền _"Invite Users via Link"_ cho Bot trong nhóm.

### 4.4. Gửi cảnh báo vào Group & Quyền xác nhận (ACK)

- **File:** `apps/orchestrator/src/notifications/notifications.repository.ts` & `notification-retry-worker.service.ts`
  - Khi hộ gia đình có `telegram_group_chat_id` và `telegram_group_alerts_enabled = TRUE`, gửi thông báo cảnh báo kèm ảnh & nút xác nhận vào `telegram_group_chat_id` (song song hoặc thay thế gửi lẻ từng người theo cấu hình của hộ).
- **File:** `apps/orchestrator/src/escalation/escalation.repository.ts` (`authorizeTelegramConfirmation`)
  - Hiện tại điều kiện chỉ khớp chat 1-1: `u.telegram_chat_id = $5 AND n.provider_chat_id = $5`.
  - Mở rộng điều kiện chấp nhận cả 2 trường hợp:
    1. **Chat 1-1 (cũ):** `u.telegram_chat_id = $5 AND n.provider_chat_id = $5`
    2. **Group gia đình (mới):** `n.provider_chat_id = hs.telegram_group_chat_id AND $5 = hs.telegram_group_chat_id` đồng thời `u.telegram_user_id = $4` thuộc đúng hộ gia đình (`shares_camera_household(u.id, d.owner_user_id)`), `u.is_active = TRUE`, `u.role IN ('ADMIN', 'CAREGIVER')`, và `can_access_camera(u.id, c.id)`.
  - Khi xác nhận thành công, cập nhật tin nhắn trong Group hiển thị rõ tên người đã xử lý (ví dụ: _"Đã xác nhận bởi Nguyễn Văn A lúc 09:15"_).

### 4.5. OpenAPI & Contracts

- Cập nhật `api/openapi.yaml` cho các endpoint mới và trường `deepLink` của `POST /auth/telegram/link`.
- Chạy lệnh sinh lại type cho `packages/contracts` để Frontend dùng type chuẩn.

---

## 5. Kế hoạch thay đổi Frontend (`apps/web`)

1. **Cài đặt thư viện QR Code nhẹ:**
   ```bash
   pnpm --filter @cam/web add qrcode.react
   ```
2. **Tạo component `TelegramQrPanel.tsx`** (`apps/web/src/components/household/TelegramQrPanel.tsx`):
   - Nhận `deepLink`, `expiresAt`, `onRefresh`, `statusLabel`.
   - Hiển thị:
     - Mã QR (`<QRCodeSVG value={deepLink} size={200} />`).
     - Nút **"Mở Telegram ngay"** (`<a href={deepLink} target="_blank" rel="noreferrer">`) cho người dùng mở trên điện thoại.
     - Bộ đếm ngược thời gian hiệu lực (10:00 → 00:00) + nút _"Tạo mã mới"_ khi hết hạn.
     - Fallback hiển thị lệnh `/start ...` thu gọn (chỉ dùng nếu thiếu `TELEGRAM_BOT_USERNAME` ở môi trường dev).
3. **Cập nhật `CaregiverSettingsView.tsx`:**
   - Thay khối copy `/start <token>` hiện tại bằng `TelegramQrPanel`.
   - Tự động polling `getAccountSettings()` mỗi 3 giây khi đang mở QR; tự dừng khi `account.telegramLinked === true` hoặc đóng modal/hết hạn.
   - Thêm thẻ **"Nhóm Telegram gia đình"** (dành cho chủ hộ): hiển thị trạng thái nhóm đã gắn, nút **"Gắn nhóm Telegram"** (mở `startgroup` deep link + QR), nút **"Hủy liên kết nhóm"**.
4. **Cập nhật `FamilyView.tsx`:**
   - Trên mỗi thẻ thành viên chưa liên kết Telegram, thêm nút **"Tạo QR mời vào nhóm"** → gọi `POST /household/members/:memberId/telegram-link` và mở popup `TelegramQrPanel` để thành viên đưa điện thoại lên quét ngay tại chỗ.

---

## 6. Bảo mật & Các tình huống biên (Edge Cases)

| Tình huống                                    | Cách xử lý                                                                                                                                                 |
| :-------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Ảnh QR bị chụp lại và gửi cho người ngoài** | Token QR dùng **1 lần**, hết hạn sau 10 phút, lưu dạng hash (`token_hash`). Invite link vào Group có `member_limit = 1` và hết hạn sau 10 phút.            |
| **Hai hộ gia đình khác nhau quét QR**         | Mỗi hộ có `telegram_group_chat_id` riêng (ràng buộc `UNIQUE`). Token gắn với `user_id` của hộ nào thì chỉ cấp link vào Group của hộ đó.                    |
| **Chủ hộ vô tình gắn cùng 1 Group cho 2 hộ**  | DB chặn bằng `UNIQUE INDEX`; Bot trả thông báo nhóm này đã được gắn với một hộ gia đình khác.                                                              |
| **Bot bị gỡ quyền Admin trong Group**         | `createChatInviteLink` lỗi `400/403` (permanent) → không retry vô hạn; vẫn hoàn tất liên kết cá nhân và nhắc chủ hộ cấp lại quyền _Invite Users via Link_. |
| **Thành viên đã ở sẵn trong Group**           | Khi bấm nút URL vào Group, Telegram tự mở thẳng nhóm mà không phát sinh lỗi.                                                                               |
| **Xóa thành viên khỏi hộ gia đình trên web**  | _(Khuyến nghị pha 2)_ Gọi `banChatMember` + `unbanChatMember` để tự động gỡ khỏi Group Telegram gia đình.                                                  |

---

## 7. Kế hoạch kiểm thử

1. **Unit Tests (`apps/orchestrator`):**
   - `telegram-webhook.service.spec.ts`: parse đúng `/start join_<token>`, `/start <token>` (tương thích ngược), `/start@BotName grp_<token>` trong `group`/`supergroup`, bỏ qua tin nhắn thường trong group.
   - `telegram-link.service.spec.ts`: kiểm tra sinh `deepLink` đúng định dạng, payload `<= 64` ký tự, kiểm tra phân quyền chủ hộ khi tạo `group-link` và `member-link`.
   - `telegram-work-worker.spec.ts`: mock `createChatInviteLink` thành công (gửi nút URL) và thất bại `403` (vẫn xác nhận liên kết cá nhân + cảnh báo quyền admin).
   - `escalation.repository.spec.ts`: thành viên cùng hộ bấm ACK trong Group thành công; thành viên hộ khác hoặc `VIEWER` bị từ chối.
2. **Integration Tests (PostgreSQL):**
   - Chạy migration `0028_telegram_family_group.sql`.
   - Kiểm tra 2 hộ gia đình A và B gắn 2 Group khác nhau, xác nhận không thể gắn trùng 1 `telegram_group_chat_id`, và `consume` của thành viên hộ A trả đúng `telegram_group_chat_id` của hộ A.
3. **Frontend Tests (`apps/web`):**
   - `pnpm --filter @cam/web typecheck` và `pnpm --filter @cam/web test`.
   - Kiểm tra render QR Code, nút mở Telegram, và cơ chế tự động dừng polling sau khi liên kết xong.
4. **Kiểm thử thực tế (Manual E2E trên điện thoại):**
   - Chủ hộ tạo Group Telegram → bấm nút gắn Group → Bot phản hồi xác nhận trong Group.
   - Thành viên mở camera điện thoại quét QR trên màn hình PC → bấm Start → nhận nút vào Group → bấm Join → nhận thử 1 cảnh báo và bấm nút ACK trong Group → kiểm tra Dashboard cập nhật đúng tên người xác nhận.

---

## 8. Thứ tự triển khai đề xuất (Checklist)

- [x] **Bước 1:** Tạo migration `db/migrations/0028_telegram_family_group.sql` và chạy kiểm tra migrate.
- [x] **Bước 2:** Mở rộng `TelegramChannel` & `TelegramAdapter` (hỗ trợ URL button và `createChatInviteLink`).
- [x] **Bước 3:** Cập nhật `TelegramLinkRepository`, `TelegramLinkService`, `TelegramLinkController` (user QR, member QR, group link).
- [x] **Bước 4:** Cập nhật `TelegramWebhookService` & `TelegramWorkWorker` xử lý `GROUP_LINK` và tự động gửi nút vào Group sau `USER_LINK`.
- [x] **Bước 5:** Mở rộng gửi thông báo vào Group và quyền ACK trong `escalation.repository.ts`.
- [x] **Bước 6:** Cập nhật `api/openapi.yaml` và tái tạo `packages/contracts`.
- [x] **Bước 7:** Cài `qrcode.react` và cập nhật UI `CaregiverSettingsView.tsx` + `FamilyView.tsx`.
- [x] **Bước 8:** Viết và chạy toàn bộ Unit / Integration / Manual E2E tests.
