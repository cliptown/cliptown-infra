import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HttpError,
  chunk,
  concat,
  decodeBase64,
  encodeBase64,
  parseCredentials,
  parseUpload,
  sameHex,
  sha256Hex,
} from '../src/protocol.ts';

const bytes = (n: number) => new Uint8Array(n).map((_, i) => i % 251);

test('base64 round trip', () => {
  const data = bytes(70000);
  assert.deepEqual(decodeBase64(encodeBase64(data)), data);
});

test('chunks of 1 MB reassemble exactly', () => {
  const data = bytes(2_500_000);
  const parts = chunk(data);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= 1024 * 1024));
  assert.deepEqual(concat(parts), data);
  assert.equal(chunk(new Uint8Array(0)).length, 0);
});

test('credentials must be well formed', () => {
  const ok = new Headers({
    'x-cliptown-owner': 'a'.repeat(64),
    authorization: `Bearer ${'A'.repeat(43)}`,
  });
  assert.equal(parseCredentials(ok).ownerId, 'a'.repeat(64));
  for (const headers of [
    new Headers(),
    new Headers({ 'x-cliptown-owner': 'xyz', authorization: `Bearer ${'A'.repeat(43)}` }),
    new Headers({ 'x-cliptown-owner': 'a'.repeat(64), authorization: 'Basic abc' }),
  ]) {
    assert.throws(() => parseCredentials(headers), (e) => e instanceof HttpError && e.status === 401);
  }
});

test('uploads are checked against their digest', async () => {
  const data = bytes(1000);
  const sha256 = await sha256Hex(data);
  const items = await parseUpload({ items: [{ id: 'c1', sha256, data: encodeBase64(data), created_at: 1 }] });
  assert.equal(items.length, 1);
  await assert.rejects(
    parseUpload({ items: [{ id: 'c1', sha256: 'f'.repeat(64), data: encodeBase64(data), created_at: 1 }] }),
    (e) => e instanceof HttpError && e.status === 422,
  );
  await assert.rejects(
    parseUpload({ items: [{ id: '../etc', sha256, data: encodeBase64(data), created_at: 1 }] }),
    (e) => e instanceof HttpError && e.status === 400,
  );
  await assert.rejects(parseUpload({ items: [] }), (e) => e instanceof HttpError);
});

test('constant-time hex comparison', () => {
  assert.ok(sameHex('ab', 'ab'));
  assert.ok(!sameHex('ab', 'ac'));
  assert.ok(!sameHex('ab', 'abc'));
});
