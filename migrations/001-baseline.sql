CREATE TABLE IF NOT EXISTS pulse_accounts (
  name text PRIMARY KEY,
  password_hash text NOT NULL
);
CREATE TABLE IF NOT EXISTS pulse_sessions (
  token_hash text PRIMARY KEY,
  name text NOT NULL REFERENCES pulse_accounts(name),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days'
);
CREATE TABLE IF NOT EXISTS pulse_messages (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id uuid UNIQUE NOT NULL,
  room text NOT NULL,
  body jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS pulse_messages_room_sequence ON pulse_messages(room, sequence DESC);
CREATE TABLE IF NOT EXISTS pulse_dialogs (
  room text PRIMARY KEY,
  first_name text NOT NULL REFERENCES pulse_accounts(name),
  second_name text NOT NULL REFERENCES pulse_accounts(name),
  CHECK (first_name <> second_name)
);
CREATE INDEX IF NOT EXISTS pulse_dialogs_first ON pulse_dialogs(first_name);
CREATE INDEX IF NOT EXISTS pulse_dialogs_second ON pulse_dialogs(second_name);
ALTER TABLE pulse_dialogs
  ADD COLUMN IF NOT EXISTS first_read bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS second_read bigint NOT NULL DEFAULT 0;
