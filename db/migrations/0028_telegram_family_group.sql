BEGIN;

-- 1. Luu cau hinh Group Telegram rieng cho tung ho gia dinh
ALTER TABLE household_settings
  ADD COLUMN IF NOT EXISTS telegram_group_chat_id TEXT,
  ADD COLUMN IF NOT EXISTS telegram_group_title TEXT,
  ADD COLUMN IF NOT EXISTS telegram_group_linked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS telegram_group_alerts_enabled BOOLEAN NOT NULL DEFAULT TRUE;

-- Dam bao 1 Group Telegram khong bi gan trung cho 2 ho gia dinh khac nhau
CREATE UNIQUE INDEX IF NOT EXISTS idx_household_settings_telegram_group_chat_id
  ON household_settings (telegram_group_chat_id)
  WHERE telegram_group_chat_id IS NOT NULL;

-- 2. Mo rong telegram_link_requests de ho tro ca USER_LINK va GROUP_LINK
ALTER TABLE telegram_link_requests
  ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'USER_LINK'
    CHECK (purpose IN ('USER_LINK', 'GROUP_LINK')),
  ADD COLUMN IF NOT EXISTS household_owner_id UUID REFERENCES users (id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_telegram_link_requests_household_purpose
  ON telegram_link_requests (household_owner_id, purpose, created_at DESC)
  WHERE household_owner_id IS NOT NULL;

COMMIT;
