BEGIN;

-- One authorized attempt and one provider identity per notification.
CREATE TABLE evoice_call_results (
  notification_id uuid PRIMARY KEY REFERENCES notifications(id) ON DELETE CASCADE,
  provider_id text UNIQUE CHECK (provider_id IS NULL OR provider_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  outcome text NOT NULL DEFAULT 'PENDING' CHECK (outcome IN (
    'PENDING', 'ANSWERED_CONFIRMED', 'ANSWERED_NO_INPUT', 'NO_ANSWER_OR_FAILED', 'UNKNOWN'
  )),
  duration_seconds integer CHECK (duration_seconds >= 0),
  checked_at timestamptz,
  accepted_at timestamptz,
  finished_at timestamptz
);

CREATE INDEX evoice_call_results_due_idx
  ON evoice_call_results (checked_at, accepted_at)
  WHERE provider_id IS NOT NULL AND finished_at IS NULL;

-- A retry of an escalation cannot create another call to the same contact.
CREATE UNIQUE INDEX evoice_event_contact_once_idx
  ON notifications (event_id, emergency_contact_id)
  WHERE channel = 'CONNECT_CALL' AND payload->>'voiceProvider' = 'evoice';

COMMIT;
