CREATE TABLE pulse_invites (
  id uuid PRIMARY KEY,
  token_hash text UNIQUE NOT NULL,
  issued_by text NOT NULL REFERENCES pulse_accounts (name),
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '3 days',
  used_at timestamptz,
  used_by text REFERENCES pulse_accounts (name),
  revoked_at timestamptz,
  CHECK ((used_at IS NULL) = (used_by IS NULL))
);

CREATE INDEX pulse_invites_issuer_date ON pulse_invites (issued_by, issued_at DESC, id DESC);
