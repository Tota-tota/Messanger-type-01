ALTER TABLE pulse_accounts ADD COLUMN IF NOT EXISTS recovery_hash text;
CREATE INDEX IF NOT EXISTS pulse_sessions_expiry ON pulse_sessions(expires_at);
CREATE INDEX IF NOT EXISTS pulse_sessions_name ON pulse_sessions(name);

CREATE TABLE IF NOT EXISTS pulse_send_requests (
  author text NOT NULL REFERENCES pulse_accounts(name),
  request_id uuid NOT NULL,
  message_id uuid NOT NULL,
  room text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (author, request_id)
);
CREATE INDEX IF NOT EXISTS pulse_send_requests_age ON pulse_send_requests(created_at);

CREATE TABLE IF NOT EXISTS pulse_reaction_votes (
  message_id uuid NOT NULL REFERENCES pulse_messages(id) ON DELETE CASCADE,
  author text NOT NULL REFERENCES pulse_accounts(name),
  emoji text NOT NULL CHECK (emoji IN ('👍', '❤️', '🔥')),
  PRIMARY KEY (message_id, author, emoji)
);
