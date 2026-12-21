BEGIN;

-- Personal voice notifications are bound to an opt-in registration. Legacy
-- emergency-contact notifications keep their existing uniqueness constraint.
CREATE UNIQUE INDEX evoice_event_user_once_idx
  ON notifications (event_id, recipient_user_id)
  WHERE channel = 'CONNECT_CALL' AND emergency_contact_id IS NULL
    AND payload->>'voiceProvider' = 'evoice'
    AND payload->>'recipientRegistrationId' IS NOT NULL;

COMMIT;
