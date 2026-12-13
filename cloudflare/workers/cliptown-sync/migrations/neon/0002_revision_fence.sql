-- Apply only with all old Worker writers stopped. Existing rows are unqualified
-- revision zero; preserve their ciphertext until a verified D1 snapshot replaces them.
BEGIN;
ALTER TABLE clip_archive ADD COLUMN IF NOT EXISTS source_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE clip_archive ADD COLUMN IF NOT EXISTS deleted boolean NOT NULL DEFAULT false;
ALTER TABLE clip_archive ADD CONSTRAINT clip_archive_source_seq_safe
  CHECK (source_seq BETWEEN 0 AND 9007199254740991);
ALTER TABLE clip_archive ADD CONSTRAINT clip_archive_tombstone_empty
  CHECK (NOT deleted OR (octet_length(ciphertext) = 0 AND source_seq > 0));
COMMIT;
