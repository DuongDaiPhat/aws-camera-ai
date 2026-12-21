BEGIN;

-- Legacy verified_at values were assigned on save, without an OTP challenge.
-- Require a fresh proof for every existing personal phone registration.
ALTER TABLE user_phone_alert_settings
  ADD COLUMN otp_sent_at timestamptz,
  ADD COLUMN otp_verified_at timestamptz;

UPDATE user_phone_alert_settings SET verified_at=NULL,code_hash=NULL,code_attempts=0,
  registration_id=gen_random_uuid();

-- Record reservations even if a provider call fails or the settings are removed.
-- This bounds SMS spending and attempted verification across resends and accounts.
CREATE TABLE phone_alert_otp_requests (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  phone_hash text NOT NULL CHECK (phone_hash ~ '^[0-9a-f]{64}$'),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5)
);
CREATE INDEX phone_alert_otp_requests_user_idx ON phone_alert_otp_requests(user_id,requested_at);
CREATE INDEX phone_alert_otp_requests_phone_idx ON phone_alert_otp_requests(phone_hash,requested_at);
CREATE INDEX phone_alert_otp_requests_time_idx ON phone_alert_otp_requests(requested_at);

COMMIT;
