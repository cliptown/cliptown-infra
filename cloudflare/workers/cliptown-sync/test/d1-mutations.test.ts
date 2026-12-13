// SQLite execution of the exact SQL used by the D1 batch. No live provider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  RESERVE_UPLOAD, CHECK_OWNER, DELETE_CHUNKS, INSERT_CHUNK, UPSERT_CLIP,
  READ_SEQ, RESERVE_DELETE, MARK_DELETE,
} from '../src/d1-mutations.ts';

const OWNER = 'a'.repeat(64);
const PEER = 'b'.repeat(64);
const A = 'c'.repeat(64);
const B = 'd'.repeat(64);
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/d1/0001_init.sql', import.meta.url), 'utf8'));
  for (const owner of [OWNER, PEER]) {
    db.prepare('INSERT INTO owners(owner_id,auth_sha256,created_at) VALUES(?,?,0)').run(owner, A);
  }
  return db;
}
function atomic<T>(db: DatabaseSync, f: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = f();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
// Node's SQLite binding treats numbered placeholders as named parameters.
// D1.bind supplies the same 1-based positions directly.
function numbered(...values: (string | number)[]) {
  return Object.fromEntries(values.map((value, i) => [`?${i + 1}`, value]));
}
function put(db: DatabaseSync, owner: string, id: string, digest: string, bytes: number, fail = false) {
  return atomic(db, () => {
    db.prepare(RESERVE_UPLOAD).run(numbered(owner, id, bytes, digest, 1));
    db.prepare(CHECK_OWNER).run(numbered(owner, 10));
    db.prepare(DELETE_CHUNKS).run(owner, id);
    db.prepare(INSERT_CHUNK).run(owner, id, fail ? -1 : 0, new Uint8Array(bytes));
    db.prepare(UPSERT_CLIP).run(numbered(owner, id, digest, bytes, 1, 1));
    return db.prepare(READ_SEQ).get(owner, id)?.seq;
  });
}
function remove(db: DatabaseSync, owner: string, id: string) {
  return atomic(db, () => {
    db.prepare(RESERVE_DELETE).run(numbered(owner, id));
    db.prepare(CHECK_OWNER).run(numbered(owner, 10));
    db.prepare(MARK_DELETE).run(numbered(owner, id));
    db.prepare(DELETE_CHUNKS).run(owner, id);
  });
}
function counts(db: DatabaseSync, owner = OWNER) {
  const row = db.prepare('SELECT seq,bytes,items FROM owners WHERE owner_id=?').get(owner)!;
  const actual = db.prepare('SELECT coalesce(sum(ciphertext_bytes),0) AS bytes,count(*) AS items FROM clips WHERE owner_id=? AND deleted=0').get(owner)!;
  assert.equal(row.bytes, actual.bytes);
  assert.equal(row.items, actual.items);
  return [row.seq, row.bytes, row.items];
}

test('same digest at quota is idempotent; replacement and tombstone refund exactly once', () => {
  const db = fixture();
  try {
    assert.equal(put(db, OWNER, 'one', A, 10), 1);
    assert.equal(put(db, OWNER, 'one', A, 10), 1);
    assert.deepEqual(counts(db), [1, 10, 1]);
    assert.throws(() => put(db, OWNER, 'two', B, 1));
    assert.deepEqual(counts(db), [1, 10, 1]);
    assert.equal(put(db, OWNER, 'one', B, 3), 2);
    assert.equal(put(db, OWNER, 'two', A, 7), 3);
    assert.deepEqual(counts(db), [3, 10, 2]);
    remove(db, OWNER, 'one');
    remove(db, OWNER, 'one');
    assert.deepEqual(counts(db), [4, 7, 1]);
    assert.equal(put(db, OWNER, 'one', B, 3), 5);
    assert.deepEqual(counts(db), [5, 10, 2]);
    assert.equal(put(db, PEER, 'one', A, 10), 1);
    assert.deepEqual(counts(db, PEER), [1, 10, 1]);
    assert.deepEqual(counts(db), [5, 10, 2]);
  } finally { db.close(); }
});

test('failed chunk insertion rolls back sequence, quota, and prior chunk deletion', () => {
  const db = fixture();
  try {
    put(db, OWNER, 'one', A, 4);
    assert.throws(() => put(db, OWNER, 'one', B, 6, true));
    assert.deepEqual(counts(db), [1, 4, 1]);
    const row = db.prepare('SELECT ciphertext_sha256 FROM clips WHERE owner_id=? AND clip_id=?').get(OWNER, 'one');
    assert.equal(row?.ciphertext_sha256, A);
    const chunk = db.prepare('SELECT length(data) AS size FROM chunks WHERE owner_id=? AND clip_id=?').get(OWNER, 'one');
    assert.equal(chunk?.size, 4);
    assert.equal(put(db, OWNER, 'one', B, 6), 2);
    assert.deepEqual(counts(db), [2, 6, 1]);
  } finally { db.close(); }
});

test('sequence exhaustion aborts new revisions without consuming quota', () => {
  const db = fixture();
  try {
    db.prepare('UPDATE owners SET seq=9007199254740991 WHERE owner_id=?').run(OWNER);
    assert.throws(() => put(db, OWNER, 'one', A, 1));
    assert.deepEqual(counts(db), [9007199254740991, 0, 0]);
  } finally { db.close(); }
});
