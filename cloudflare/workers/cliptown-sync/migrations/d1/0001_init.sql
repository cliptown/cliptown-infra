-- ClipTown sync, D1 (primary). Ciphertext only: the server never sees
-- plaintext, keys, titles, kinds or search tokens.
CREATE TABLE owners (
  owner_id TEXT PRIMARY KEY CHECK (length(owner_id) = 64),
  auth_sha256 TEXT NOT NULL CHECK (length(auth_sha256) = 64),
  created_at INTEGER NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE clips (
  owner_id TEXT NOT NULL REFERENCES owners (owner_id),
  clip_id TEXT NOT NULL CHECK (length(clip_id) BETWEEN 1 AND 128),
  ciphertext_sha256 TEXT NOT NULL CHECK (length(ciphertext_sha256) = 64),
  ciphertext_bytes INTEGER NOT NULL CHECK (ciphertext_bytes >= 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count >= 0),
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  PRIMARY KEY (owner_id, clip_id)
) STRICT;
CREATE INDEX clips_by_seq ON clips (owner_id, seq);

-- D1 rows are limited to 2 MB: ciphertext is stored in 1 MB chunks.
CREATE TABLE chunks (
  owner_id TEXT NOT NULL,
  clip_id TEXT NOT NULL,
  idx INTEGER NOT NULL CHECK (idx >= 0),
  data BLOB NOT NULL,
  PRIMARY KEY (owner_id, clip_id, idx)
) STRICT;
