// Generate a disposable PostgreSQL fixture using the exact Worker SQL templates.
// No connection string, external provider, secrets or real clipboard contents.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const source = read('../src/index.ts');
function extract(name, expressions) {
  const start = source.indexOf('async function ' + name + '(');
  assert.ok(start >= 0, name);
  const tail = source.slice(start);
  const match = tail.match(/sql`([^\x60]+)`/);
  assert.ok(match, name);
  let n = 0;
  const sql = match[1].replace(/\$\{([^}]+)\}/g, (_, expr) => {
    assert.equal(expr, expressions[n], name + ' parameter ' + n);
    return '$' + (++n);
  });
  assert.equal(n, expressions.length, name);
  return sql;
}
const put = extract('writeNeon', ['owner','item.id','item.sha256','item.data','item.createdAt','seq']);
const del = extract('tombstoneNeon', ['owner','id','seq']);
const get = extract('readBackNeon', ['owner','id','seq']);
console.log(read('../migrations/neon/0001_init.sql'));
console.log("INSERT INTO clip_archive(owner_id,clip_id,ciphertext_sha256,ciphertext,created_at) VALUES(repeat('a',64),'legacy',encode(sha256(decode('aa','hex')),'hex'),decode('aa','hex'),1);");
console.log(read('../migrations/neon/0002_revision_fence.sql'));
console.log('PREPARE put(text,text,text,bytea,bigint,bigint) AS ' + put + ';');
console.log('PREPARE tomb(text,text,bigint) AS ' + del + ';');
console.log('PREPARE observe(text,text,bigint) AS ' + get + ';');
console.log(`
-- Observe legacy revision zero only via maintenance; normal positive receipts fail.
EXECUTE observe(repeat('a',64),'legacy',1);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM clip_archive WHERE clip_id='legacy' AND source_seq=0 AND NOT deleted AND ciphertext=decode('aa','hex')) THEN RAISE EXCEPTION 'legacy data lost'; END IF;
END $$;
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('aa','hex')),'hex'),decode('aa','hex'),10,1);
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('bb','hex')),'hex'),decode('bb','hex'),20,3);
-- Late write, late tombstone, and same-revision conflict must not alter revision 3.
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('aa','hex')),'hex'),decode('aa','hex'),10,1);
EXECUTE tomb(repeat('a',64),'clip',2);
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('cc','hex')),'hex'),decode('cc','hex'),20,3);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM clip_archive WHERE clip_id='clip' AND source_seq=3 AND NOT deleted AND ciphertext=decode('bb','hex') AND created_at=20) THEN RAISE EXCEPTION 'stale mutation accepted'; END IF;
END $$;
-- A tombstone persists even after delayed upload or repeated delete.
EXECUTE tomb(repeat('a',64),'clip',4);
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('bb','hex')),'hex'),decode('bb','hex'),20,3);
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('bb','hex')),'hex'),decode('bb','hex'),20,4);
EXECUTE tomb(repeat('a',64),'clip',4);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM clip_archive WHERE clip_id='clip' AND source_seq=4 AND deleted AND octet_length(ciphertext)=0) THEN RAISE EXCEPTION 'tombstone resurrected'; END IF;
END $$;
-- A genuinely newer revision can restore content; older deletion cannot erase it.
EXECUTE put(repeat('a',64),'clip',encode(sha256(decode('cc','hex')),'hex'),decode('cc','hex'),30,5);
EXECUTE tomb(repeat('a',64),'clip',4);
EXECUTE put(repeat('b',64),'clip',encode(sha256(decode('aa','hex')),'hex'),decode('aa','hex'),1,1);
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM clip_archive WHERE owner_id=repeat('a',64) AND clip_id='clip' AND source_seq=5 AND NOT deleted AND ciphertext=decode('cc','hex')) THEN RAISE EXCEPTION 'newer restore lost'; END IF;
 IF NOT EXISTS(SELECT 1 FROM clip_archive WHERE owner_id=repeat('b',64) AND clip_id='clip' AND source_seq=1 AND NOT deleted AND ciphertext=decode('aa','hex')) THEN RAISE EXCEPTION 'owner isolation lost'; END IF;
END $$;
EXECUTE observe(repeat('a',64),'clip',5);
SELECT 'NEON_REVISION_SQL_PASS disposable_postgres_only';
`);
