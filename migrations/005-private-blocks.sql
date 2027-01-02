CREATE TABLE pulse_blocks (
  blocker text NOT NULL REFERENCES pulse_accounts (name),
  blocked text NOT NULL REFERENCES pulse_accounts (name),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker, blocked),
  CHECK (blocker <> blocked)
);
