// Pure request validation and helpers (no Cloudflare or Neon APIs), so they
// can be unit-tested with `node --test`.

export const MAX_ITEM_BYTES = 12 * 1024 * 1024; // ciphertext per clip
export const MAX_BATCH_BYTES = 24 * 1024 * 1024; // decoded ciphertext per request
export const MAX_BATCH_ITEMS = 200;
export const CHUNK_BYTES = 1024 * 1024; // D1 rows are limited to 2 MB
export const MAX_PAGE_BYTES = 16 * 1024 * 1024;
export const MAX_OWNER_BYTES = 2_000_000_000; // per-owner quota (matches the app's ~2 GB)

const HEX64 = /^[0-9a-f]{64}$/;
const CLIP_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface UploadItem {
  id: string;
  sha256: string;
  data: Uint8Array;
  createdAt: number;
}

export interface Credentials {
  ownerId: string;
  secret: string;
}

/** `X-Cliptown-Owner: <64 hex>` and `Authorization: Bearer <base64url 32 bytes>`. */
export function parseCredentials(headers: Headers): Credentials {
  const ownerId = headers.get('x-cliptown-owner') ?? '';
  const auth = headers.get('authorization') ?? '';
  const secret = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!HEX64.test(ownerId) || !BASE64URL_32.test(secret)) {
    throw new HttpError(401, 'missing or malformed credentials');
  }
  return { ownerId, secret };
}

export function decodeBase64(value: string): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new HttpError(400, 'data must be base64');
  }
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const input = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
  const digest = await crypto.subtle.digest('SHA-256', input);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two equal-length hex strings. */
export function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function parseUpload(body: unknown): Promise<UploadItem[]> {
  const items = (body as { items?: unknown })?.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_ITEMS) {
    throw new HttpError(400, `items must be an array of 1..${MAX_BATCH_ITEMS}`);
  }
  let total = 0;
  const seen = new Set<string>();
  const out: UploadItem[] = [];
  for (const raw of items) {
    const { id, sha256, data, created_at: createdAt } = (raw ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !CLIP_ID.test(id)) throw new HttpError(400, 'bad clip id');
    if (seen.has(id)) throw new HttpError(400, 'duplicate clip id');
    seen.add(id);
    if (typeof sha256 !== 'string' || !HEX64.test(sha256)) throw new HttpError(400, 'bad sha256');
    if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
      throw new HttpError(400, 'bad created_at');
    }
    const bytes = decodeBase64(data as string);
    if (bytes.length > MAX_ITEM_BYTES) throw new HttpError(413, 'clip too large');
    total += bytes.length;
    if (total > MAX_BATCH_BYTES) throw new HttpError(413, 'batch too large');
    if (!sameHex(await sha256Hex(bytes), sha256)) {
      throw new HttpError(422, `digest mismatch for ${id}`);
    }
    out.push({ id, sha256, data: bytes, createdAt });
  }
  return out;
}

export function parseVerify(body: unknown): { id: string; sha256: string }[] {
  const items = (body as { items?: unknown })?.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > 1000) {
    throw new HttpError(400, 'items must be an array of 1..1000');
  }
  return items.map((raw) => {
    const { id, sha256 } = (raw ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !CLIP_ID.test(id)) throw new HttpError(400, 'bad clip id');
    if (typeof sha256 !== 'string' || !HEX64.test(sha256)) throw new HttpError(400, 'bad sha256');
    return { id, sha256 };
  });
}

export function parseIds(body: unknown): string[] {
  const ids = (body as { ids?: unknown })?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000) {
    throw new HttpError(400, 'ids must be an array of 1..1000');
  }
  for (const id of ids) {
    if (typeof id !== 'string' || !CLIP_ID.test(id)) throw new HttpError(400, 'bad clip id');
  }
  return ids as string[];
}

export function chunk(bytes: Uint8Array, size = CHUNK_BYTES): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, i + size));
  return out;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Never publish a cursor past missing, inconsistent or concurrently replaced ciphertext. */
export async function verifiedPullData(
  data: Uint8Array | null, expectedBytes: number, expectedDigest: string,
): Promise<Uint8Array> {
  if (data === null || !Number.isSafeInteger(expectedBytes) || expectedBytes < 0 ||
      expectedBytes > MAX_ITEM_BYTES || data.length !== expectedBytes ||
      !sameHex(await sha256Hex(data), expectedDigest)) {
    throw new HttpError(503, 'clip snapshot unavailable; retry from the same cursor');
  }
  return data;
}
