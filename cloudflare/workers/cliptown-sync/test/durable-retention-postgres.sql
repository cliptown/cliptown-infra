-- REFERENCE ONLY. Run in a disposable database; no production migration,
-- signing authority, real user data, or automatic retention policy.
BEGIN;
CREATE TEMP TABLE revision_reference (
  owner_id text NOT NULL,
  clip_id text NOT NULL,
  seq bigint NOT NULL CHECK(seq BETWEEN 1 AND 9007199254740991),
  digest text NOT NULL,
  bytes integer NOT NULL CHECK(bytes > 0),
  ciphertext bytea NOT NULL,
  PRIMARY KEY(owner_id,clip_id,seq),
  UNIQUE(owner_id,clip_id,seq,digest,bytes),
  CHECK(octet_length(ciphertext)=bytes),
  CHECK(encode(sha256(ciphertext),'hex')=digest)
);
CREATE TEMP TABLE head_reference (
  owner_id text NOT NULL,
  clip_id text NOT NULL,
  seq bigint NOT NULL CHECK(seq>0),
  deleted boolean NOT NULL,
  PRIMARY KEY(owner_id,clip_id)
);
CREATE TEMP TABLE hold_reference (
  owner_id text NOT NULL,
  clip_id text NOT NULL,
  seq bigint NOT NULL,
  digest text NOT NULL,
  bytes integer NOT NULL,
  receipt_id text NOT NULL,
  until_tick bigint NOT NULL CHECK(until_tick>0),
  PRIMARY KEY(owner_id,receipt_id),
  FOREIGN KEY(owner_id,clip_id,seq,digest,bytes)
    REFERENCES revision_reference(owner_id,clip_id,seq,digest,bytes)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE FUNCTION pg_temp.reject_revision_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable reference revision' USING ERRCODE='check_violation'; END $$;
CREATE TRIGGER immutable_revision BEFORE UPDATE ON revision_reference
  FOR EACH ROW EXECUTE FUNCTION pg_temp.reject_revision_update();

INSERT INTO revision_reference VALUES
  ('alice','synthetic',1,encode(sha256(decode('aa','hex')),'hex'),1,decode('aa','hex'));
INSERT INTO head_reference VALUES ('alice','synthetic',1,false);
INSERT INTO hold_reference SELECT owner_id,clip_id,seq,digest,bytes,'receipt-a',100
  FROM revision_reference WHERE owner_id='alice' AND clip_id='synthetic' AND seq=1;
-- A retry with the same identity cannot overwrite the immutable revision.
INSERT INTO revision_reference VALUES
  ('alice','synthetic',1,encode(sha256(decode('bb','hex')),'hex'),1,decode('bb','hex'))
  ON CONFLICT(owner_id,clip_id,seq) DO NOTHING;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM revision_reference WHERE owner_id='alice' AND clip_id='synthetic' AND seq=1 AND ciphertext=decode('aa','hex')) THEN
   RAISE EXCEPTION 'revision changed on retry';
 END IF;
 BEGIN
   UPDATE revision_reference SET ciphertext=decode('bb','hex'), digest=encode(sha256(decode('bb','hex')),'hex') WHERE owner_id='alice' AND seq=1;
   RAISE EXCEPTION 'revision mutable';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
   INSERT INTO hold_reference VALUES ('bob','synthetic',1,encode(sha256(decode('aa','hex')),'hex'),1,'wrong-owner',100);
   RAISE EXCEPTION 'foreign owner admitted';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
   INSERT INTO hold_reference VALUES ('alice','synthetic',1,encode(sha256(decode('bb','hex')),'hex'),1,'wrong-digest',100);
   RAISE EXCEPTION 'wrong digest admitted';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 BEGIN
   INSERT INTO hold_reference VALUES ('alice','synthetic',1,encode(sha256(decode('aa','hex')),'hex'),2,'wrong-length',100);
   RAISE EXCEPTION 'wrong length admitted';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
END $$;

-- Replacing or tombstoning the current pointer does not erase a held revision.
INSERT INTO revision_reference VALUES
  ('alice','synthetic',2,encode(sha256(decode('bb','hex')),'hex'),1,decode('bb','hex'));
UPDATE head_reference SET seq=2 WHERE owner_id='alice' AND clip_id='synthetic';
UPDATE head_reference SET seq=3,deleted=true WHERE owner_id='alice' AND clip_id='synthetic';
DO $$ BEGIN
 BEGIN
   DELETE FROM revision_reference WHERE owner_id='alice' AND clip_id='synthetic' AND seq=1;
   RAISE EXCEPTION 'held revision was collectable';
 EXCEPTION WHEN foreign_key_violation THEN NULL; END;
 IF NOT EXISTS(SELECT 1 FROM revision_reference r JOIN hold_reference h USING(owner_id,clip_id,seq,digest,bytes)
  WHERE h.receipt_id='receipt-a' AND h.until_tick>99 AND r.ciphertext=decode('aa','hex')) THEN
   RAISE EXCEPTION 'held exact revision not restorable';
 END IF;
END $$;

-- Logical test clock only. Expiry cleanup is explicitly ordered before
-- collection; no live expiry, account deletion, or GC authorization implied.
DELETE FROM hold_reference WHERE until_tick<=99;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM hold_reference WHERE receipt_id='receipt-a') THEN
   RAISE EXCEPTION 'hold expired prematurely';
 END IF;
END $$;
DELETE FROM hold_reference WHERE until_tick<=100;
DELETE FROM revision_reference WHERE owner_id='alice' AND clip_id='synthetic' AND seq=1;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM revision_reference WHERE owner_id='alice' AND clip_id='synthetic' AND seq=1)
   OR NOT EXISTS(SELECT 1 FROM revision_reference WHERE owner_id='alice' AND clip_id='synthetic' AND seq=2) THEN
   RAISE EXCEPTION 'explicit collection not scoped to expired revision';
 END IF;
END $$;
SELECT 'DURABLE_HOLD_SQL_PASS disposable_reference_only';
ROLLBACK;
