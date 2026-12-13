-- Cursor for the scheduled D1 -> Neon reconciliation.
CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
