// Static, parameterized D1 mutation statements. Execute in one ordered batch.
// Owner counters must be reconciled against existing clip metadata before rollout.
// No cross-provider transaction or archive revision fence is implied here.
export const RESERVE_UPLOAD = `
  UPDATE owners SET
    seq = seq + 1,
    bytes = bytes + ?3 - coalesce((
      SELECT ciphertext_bytes FROM clips
      WHERE owner_id = ?1 AND clip_id = ?2 AND deleted = 0
    ), 0),
    items = items + CASE WHEN EXISTS (
      SELECT 1 FROM clips WHERE owner_id = ?1 AND clip_id = ?2 AND deleted = 0
    ) THEN 0 ELSE 1 END
  WHERE owner_id = ?1 AND NOT EXISTS (
    SELECT 1 FROM clips WHERE owner_id = ?1 AND clip_id = ?2 AND deleted = 0
      AND ciphertext_bytes = ?3 AND ciphertext_sha256 = ?4 AND chunk_count = ?5
  )
`;

// Existing STRICT, NOT NULL owner columns force rollback on an invalid value.
// The guard is in the same transaction as reservation and metadata publication.
export const CHECK_OWNER = `
  UPDATE owners SET
    bytes = CASE WHEN bytes BETWEEN 0 AND ?2 THEN bytes ELSE NULL END,
    seq = CASE WHEN seq BETWEEN 0 AND 9007199254740991 THEN seq ELSE NULL END,
    items = CASE WHEN items BETWEEN 0 AND 9007199254740991 THEN items ELSE NULL END
  WHERE owner_id = ?1
`;

export const DELETE_CHUNKS = 'DELETE FROM chunks WHERE owner_id = ? AND clip_id = ?';
export const INSERT_CHUNK = 'INSERT INTO chunks (owner_id, clip_id, idx, data) VALUES (?, ?, ?, ?)';
export const UPSERT_CLIP = `
  INSERT INTO clips (owner_id, clip_id, ciphertext_sha256, ciphertext_bytes, chunk_count, seq, created_at, deleted)
  VALUES (?1, ?2, ?3, ?4, ?5, (SELECT seq FROM owners WHERE owner_id = ?1), ?6, 0)
  ON CONFLICT (owner_id, clip_id) DO UPDATE SET
    ciphertext_sha256 = excluded.ciphertext_sha256, ciphertext_bytes = excluded.ciphertext_bytes,
    chunk_count = excluded.chunk_count, seq = excluded.seq, created_at = excluded.created_at, deleted = 0
  WHERE clips.deleted = 1 OR clips.ciphertext_sha256 <> excluded.ciphertext_sha256
    OR clips.ciphertext_bytes <> excluded.ciphertext_bytes OR clips.chunk_count <> excluded.chunk_count
`;
export const READ_SEQ = 'SELECT seq FROM clips WHERE owner_id = ? AND clip_id = ? AND deleted = 0';

export const RESERVE_DELETE = `
  UPDATE owners SET seq = seq + 1, items = items - 1,
    bytes = bytes - (SELECT ciphertext_bytes FROM clips
      WHERE owner_id = ?1 AND clip_id = ?2 AND deleted = 0)
  WHERE owner_id = ?1 AND EXISTS (
    SELECT 1 FROM clips WHERE owner_id = ?1 AND clip_id = ?2 AND deleted = 0
  )
`;
export const MARK_DELETE = `
  UPDATE clips SET deleted = 1, chunk_count = 0, ciphertext_bytes = 0,
    seq = (SELECT seq FROM owners WHERE owner_id = ?1)
  WHERE owner_id = ?1 AND clip_id = ?2 AND deleted = 0
`;
