CREATE INDEX IF NOT EXISTS pulse_private_messages_author_sequence
  ON pulse_messages (room, (body->>'name'), sequence)
  WHERE room LIKE 'dm:%';
