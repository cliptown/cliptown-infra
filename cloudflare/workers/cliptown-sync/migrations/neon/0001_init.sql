-- ClipTown sync, Neon (archive). Ciphertext only. Apply with psql against
-- the cliptown-clips project (see README); application code never runs DDL.
CREATE TABLE IF NOT EXISTS clip_archive (
  owner_id text NOT NULL CHECK (length(owner_id) = 64),
  clip_id text NOT NULL CHECK (length(clip_id) BETWEEN 1 AND 128),
  ciphertext_sha256 text NOT NULL CHECK (length(ciphertext_sha256) = 64),
  ciphertext bytea NOT NULL,
  created_at bigint NOT NULL,
  archived_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, clip_id)
);
CREATE INDEX IF NOT EXISTS clip_archive_by_owner ON clip_archive (owner_id, created_at DESC);
