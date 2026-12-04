BEGIN;

DO $$
BEGIN
  -- The original 0028 migration added these columns and this constraint atomically.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'user_email_alert_settings'::regclass
      AND conname = 'user_email_alert_settings_pending_state_chk'
  ) THEN
    ALTER TABLE user_email_alert_settings
      ADD COLUMN pending_email text CHECK (pending_email IS NULL OR length(pending_email) BETWEEN 3 AND 254),
      ADD COLUMN pending_registration_id uuid UNIQUE,
      ADD COLUMN pending_topic_arn text UNIQUE,
      ADD COLUMN pending_requested_at timestamptz,
      ADD COLUMN pending_confirmation_sent boolean NOT NULL DEFAULT false,
      ADD COLUMN pending_checked_at timestamptz,
      ADD CONSTRAINT user_email_alert_settings_pending_state_chk CHECK (
        (
          pending_email IS NULL
          AND pending_registration_id IS NULL
          AND pending_topic_arn IS NULL
          AND pending_requested_at IS NULL
          AND NOT pending_confirmation_sent
          AND pending_checked_at IS NULL
        )
        OR (
          pending_email IS NOT NULL
          AND pending_registration_id IS NOT NULL
          AND pending_topic_arn IS NOT NULL
          AND pending_requested_at IS NOT NULL
          AND enabled
          AND verified_at IS NOT NULL
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS user_email_alert_settings_pending_change_idx
  ON user_email_alert_settings (pending_checked_at, pending_requested_at)
  WHERE enabled AND pending_confirmation_sent AND pending_email IS NOT NULL;

COMMIT;
