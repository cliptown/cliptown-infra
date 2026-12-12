-- DESIGN ONLY: not deployed. Owner scope must be derived server-side.
CREATE TABLE clip_hot_cache (
  owner_id TEXT NOT NULL,
  clip_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  ciphertext BLOB NOT NULL,
  ciphertext_digest BLOB NOT NULL CHECK (length(ciphertext_digest) = 32),
  logical_bytes INTEGER NOT NULL CHECK (logical_bytes >= length(ciphertext) AND logical_bytes <= 5242880),
  received_seq INTEGER NOT NULL CHECK (received_seq > 0),
  PRIMARY KEY (owner_id, clip_id, revision_id),
  UNIQUE (owner_id, received_seq)
);
CREATE INDEX clip_hot_cache_recency ON clip_hot_cache(owner_id, received_seq DESC);
-- Aggregate per-owner row/byte quotas require serialized transactional writes.
-- Cache eviction is not a sync tombstone. Do not infer backup durability here.
