-- DESIGN ONLY: not deployed. Receipt issuance requires verified archive readback.
CREATE TABLE clip_archive_manifest (
  owner_id text NOT NULL,
  clip_id text NOT NULL,
  revision_id text NOT NULL,
  ciphertext_digest bytea NOT NULL CHECK (octet_length(ciphertext_digest) = 32),
  ciphertext_bytes bigint NOT NULL CHECK (ciphertext_bytes > 0),
  chunk_count integer NOT NULL CHECK (chunk_count > 0),
  PRIMARY KEY (owner_id, clip_id, revision_id)
);
CREATE TABLE clip_archive_chunk (
  owner_id text NOT NULL,
  clip_id text NOT NULL,
  revision_id text NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 1 AND 1048576),
  PRIMARY KEY (owner_id, clip_id, revision_id, chunk_index),
  FOREIGN KEY (owner_id, clip_id, revision_id)
    REFERENCES clip_archive_manifest(owner_id, clip_id, revision_id)
);
-- Finalization must verify contiguous indices, byte count, digest, immutability,
-- authorization and committed readback; a manifest row alone is not a receipt.
