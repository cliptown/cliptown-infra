import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import {
  RESERVE_UPLOAD, CHECK_OWNER, DELETE_CHUNKS, INSERT_CHUNK, UPSERT_CLIP,
  READ_SEQ, RESERVE_DELETE, MARK_DELETE,
} from './d1-mutations.ts';
import {
  HttpError,
  MAX_OWNER_BYTES,
  MAX_PAGE_BYTES,
  chunk,
  concat,
  encodeBase64,
  parseCredentials,
  parseIds,
  parseUpload,
  parseVerify,
  sameHex,
  sha256Hex,
  verifiedPullData,
  type UploadItem,
} from './protocol.ts';

export interface Env {
  DB: D1Database;
  NEON_DATABASE_URL?: string;
  ENVIRONMENT: string;
}

type Sql = NeonQueryFunction<false, false>;

/**
 * ClipTown sync API (all JSON; ciphertext only):
 *
 *   PUT  /v1/clips          upload encrypted clips; returns verified receipts
 *   GET  /v1/clips?after=N  pull changes after cursor N (other devices)
 *   POST /v1/clips/verify   which (id, sha256) are held by D1 and by Neon
 *   POST /v1/clips/delete   tombstone ids in both stores
 *   GET  /v1/health
 *
 * Credentials are derived on the device from one random sync key: an opaque
 * owner id and a bearer secret. The first request for an owner registers the
 * secret's hash; later requests must present the same secret.
 */
export default {
  /** Background repair (cron): D1 is primary; anything it holds that Neon
   *  lacks or holds differently is re-archived, and archive rows for
   *  tombstoned clips are removed, so the two stores converge even after a
   *  failed or partial upload. */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(reconcile(env));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error('unhandled', error instanceof Error ? error.message : 'error');
      return json({ error: 'internal error' }, 500);
    }
  },
};

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/v1/health' && request.method === 'GET') {
    return json({ ok: true, environment: env.ENVIRONMENT, neon: Boolean(env.NEON_DATABASE_URL) });
  }
  const credentials = parseCredentials(request.headers);
  const owner = await authenticate(env, credentials.ownerId, credentials.secret);
  const sql = env.NEON_DATABASE_URL ? neon(env.NEON_DATABASE_URL) : null;

  if (path === '/v1/clips' && request.method === 'PUT') {
    const items = await parseUpload(await readJson(request));
    return json({ receipts: await upload(env, sql, owner, items) });
  }
  if (path === '/v1/clips' && request.method === 'GET') {
    const after = Number(url.searchParams.get('after') ?? '0');
    const limit = Math.min(Number(url.searchParams.get('limit') ?? '100'), 500);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new HttpError(400, 'bad cursor');
    }
    return json(await pull(env, owner, after, limit));
  }
  if (path === '/v1/clips/verify' && request.method === 'POST') {
    const items = parseVerify(await readJson(request));
    return json({ items: await verify(env, sql, owner, items) });
  }
  if (path === '/v1/clips/delete' && request.method === 'POST') {
    const ids = parseIds(await readJson(request));
    await tombstone(env, sql, owner, ids);
    return json({ deleted: ids.length });
  }
  throw new HttpError(404, 'not found');
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

async function authenticate(env: Env, ownerId: string, secret: string): Promise<string> {
  const hash = await sha256Hex(`cliptown-sync-auth:v1:${secret}`);
  // Register on first use; never overwrite an existing secret hash.
  await env.DB.prepare(
    'INSERT INTO owners (owner_id, auth_sha256, created_at) VALUES (?, ?, ?) ON CONFLICT (owner_id) DO NOTHING',
  )
    .bind(ownerId, hash, Date.now())
    .run();
  const row = await env.DB.prepare('SELECT auth_sha256 FROM owners WHERE owner_id = ?')
    .bind(ownerId)
    .first<{ auth_sha256: string }>();
  if (!row || !sameHex(row.auth_sha256, hash)) throw new HttpError(401, 'invalid credentials');
  return ownerId;
}

interface Receipt {
  id: string;
  sha256: string;
  d1: boolean;
  neon: boolean;
  seq: number;
  receipt_kind: 'storage_observation_v1';
  retirement_authorized: false;
}

async function upload(env: Env, sql: Sql | null, owner: string, items: UploadItem[]): Promise<Receipt[]> {
  // Each clip commits independently; a failed request may have committed an earlier item.
  const receipts: Receipt[] = [];
  for (const item of items) {
    const seq = await writeD1(env, owner, item);
    // Idempotent retries use the stored creation timestamp, not new caller metadata.
    const stored = await env.DB.prepare(
      'SELECT created_at FROM clips WHERE owner_id = ? AND clip_id = ? AND seq = ? AND deleted = 0 AND ciphertext_sha256 = ?',
    ).bind(owner, item.id, seq, item.sha256).first<{ created_at: number }>();
    const archived = sql && stored
      ? await writeNeon(sql, owner, { ...item, createdAt: stored.created_at }, seq)
      : false;
    const d1 = await readBackD1(env, owner, item.id, item.sha256, seq);
    receipts.push({ id: item.id, sha256: item.sha256, d1, neon: archived && d1, seq,
      receipt_kind: 'storage_observation_v1', retirement_authorized: false });
  }
  return receipts;
}

async function writeD1(env: Env, owner: string, item: UploadItem): Promise<number> {
  const parts = chunk(item.data);
  const statements = [
    env.DB.prepare(RESERVE_UPLOAD).bind(owner, item.id, item.data.length, item.sha256, parts.length),
    env.DB.prepare(CHECK_OWNER).bind(owner, MAX_OWNER_BYTES),
    env.DB.prepare(DELETE_CHUNKS).bind(owner, item.id),
    ...parts.map((part, idx) => env.DB.prepare(INSERT_CHUNK).bind(owner, item.id, idx, part)),
    env.DB.prepare(UPSERT_CLIP).bind(owner, item.id, item.sha256, item.data.length, parts.length, item.createdAt),
    env.DB.prepare(READ_SEQ).bind(owner, item.id),
  ];
  // D1 commits sequence, exact replacement delta, chunks and metadata together.
  // Identical re-uploads preserve sequence and counters, including at quota.
  const results = await env.DB.batch<{ seq: number }>(statements);
  const seq = results.at(-1)?.results?.[0]?.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    throw new HttpError(503, 'clip commit unavailable');
  }
  return seq;
}

/** A receipt only after the stored bytes hash back to the claimed digest. */
async function readBackD1(env: Env, owner: string, id: string, sha256: string, seq: number): Promise<boolean> {
  const data = await readChunks(env, owner, id);
  if (data === null || !sameHex(await sha256Hex(data), sha256)) return false;
  const row = await env.DB.prepare(
    'SELECT seq, deleted, ciphertext_sha256 FROM clips WHERE owner_id = ? AND clip_id = ?',
  ).bind(owner, id).first<{ seq: number; deleted: number; ciphertext_sha256: string }>();
  return !!row && row.deleted === 0 && row.seq === seq && row.ciphertext_sha256 === sha256;
}

async function readChunks(env: Env, owner: string, id: string): Promise<Uint8Array | null> {
  const meta = await env.DB.prepare(
    'SELECT chunk_count, deleted FROM clips WHERE owner_id = ? AND clip_id = ?',
  )
    .bind(owner, id)
    .first<{ chunk_count: number; deleted: number }>();
  if (!meta || meta.deleted === 1) return null;
  const rows = await env.DB.prepare(
    'SELECT idx, data FROM chunks WHERE owner_id = ? AND clip_id = ? ORDER BY idx',
  )
    .bind(owner, id)
    .all<{ idx: number; data: ArrayBuffer }>();
  const parts = rows.results ?? [];
  if (parts.length !== meta.chunk_count || parts.some((p, i) => p.idx !== i)) return null;
  return concat(parts.map((p) => new Uint8Array(p.data)));
}

/** Archive writes are monotonic per owner and clip. Tombstones retain their
 * revision fence permanently until an independently certified compaction. */
async function writeNeon(sql: Sql, owner: string, item: UploadItem, seq: number): Promise<boolean> {
  try {
    await sql`
      INSERT INTO clip_archive (owner_id, clip_id, ciphertext_sha256, ciphertext, created_at, source_seq, deleted)
      VALUES (${owner}, ${item.id}, ${item.sha256}, ${item.data}, ${item.createdAt}, ${seq}, false)
      ON CONFLICT (owner_id, clip_id) DO UPDATE SET
        ciphertext_sha256 = EXCLUDED.ciphertext_sha256, ciphertext = EXCLUDED.ciphertext,
        created_at = EXCLUDED.created_at, source_seq = EXCLUDED.source_seq,
        deleted = false, archived_at = now()
      WHERE clip_archive.source_seq < EXCLUDED.source_seq
         OR (clip_archive.source_seq = EXCLUDED.source_seq AND NOT clip_archive.deleted
             AND clip_archive.ciphertext_sha256 = EXCLUDED.ciphertext_sha256
             AND clip_archive.created_at = EXCLUDED.created_at)`;
    return await readBackNeon(sql, owner, item.id, item.sha256, seq);
  } catch {
    console.error('neon write failed');
    return false;
  }
}

async function readBackNeon(sql: Sql, owner: string, id: string, digest: string, seq: number): Promise<boolean> {
  const rows = (await sql`
    SELECT encode(sha256(ciphertext), 'hex') AS digest, ciphertext_sha256
    FROM clip_archive WHERE owner_id = ${owner} AND clip_id = ${id}
      AND source_seq = ${seq} AND NOT deleted`) as { digest: string; ciphertext_sha256: string }[];
  return rows.length === 1 && sameHex(rows[0].digest, digest) && rows[0].ciphertext_sha256 === digest;
}

async function tombstoneNeon(sql: Sql, owner: string, id: string, seq: number): Promise<number> {
  const rows = (await sql`
    INSERT INTO clip_archive (owner_id, clip_id, ciphertext_sha256, ciphertext, created_at, source_seq, deleted)
    VALUES (${owner}, ${id}, repeat('0', 64), decode('', 'hex'), 0, ${seq}, true)
    ON CONFLICT (owner_id, clip_id) DO UPDATE SET
      ciphertext_sha256 = EXCLUDED.ciphertext_sha256, ciphertext = EXCLUDED.ciphertext,
      created_at = 0, source_seq = EXCLUDED.source_seq, deleted = true, archived_at = now()
    WHERE clip_archive.source_seq < EXCLUDED.source_seq
    RETURNING clip_id`) as unknown[];
  return rows.length;
}

async function pull(env: Env, owner: string, after: number, limit: number) {
  const rows = await env.DB.prepare(
    `SELECT clip_id, ciphertext_sha256, ciphertext_bytes, seq, created_at, deleted
     FROM clips WHERE owner_id = ? AND seq > ? ORDER BY seq LIMIT ?`,
  )
    .bind(owner, after, limit)
    .all<{
      clip_id: string;
      ciphertext_sha256: string;
      ciphertext_bytes: number;
      seq: number;
      created_at: number;
      deleted: number;
    }>();
  const items = [];
  let bytes = 0;
  let cursor = after;
  for (const row of rows.results ?? []) {
    if (row.deleted === 1) {
      items.push({ id: row.clip_id, deleted: true, seq: row.seq });
      cursor = row.seq;
      continue;
    }
    if (items.length > 0 && bytes + row.ciphertext_bytes > MAX_PAGE_BYTES) break;
    const data = await verifiedPullData(
      await readChunks(env, owner, row.clip_id), row.ciphertext_bytes, row.ciphertext_sha256,
    );
    bytes += data.length;
    items.push({
      id: row.clip_id,
      sha256: row.ciphertext_sha256,
      data: encodeBase64(data),
      created_at: row.created_at,
      seq: row.seq,
    });
    cursor = row.seq;
  }
  const more = (rows.results?.length ?? 0) === limit || cursor < (rows.results?.at(-1)?.seq ?? cursor);
  return { items, cursor, more };
}

async function verify(env: Env, sql: Sql | null, owner: string, items: { id: string; sha256: string }[]) {
  const out = [];
  for (const item of items) {
    const row = await env.DB.prepare(
      'SELECT ciphertext_sha256, deleted, seq FROM clips WHERE owner_id = ? AND clip_id = ?',
    ).bind(owner, item.id).first<{ ciphertext_sha256: string; deleted: number; seq: number }>();
    const current = !!row && row.deleted === 0 && row.ciphertext_sha256 === item.sha256;
    const archived = current && sql ? await readBackNeon(sql, owner, item.id, item.sha256, row.seq) : false;
    const d1 = current && await readBackD1(env, owner, item.id, item.sha256, row.seq);
    // These are revision-bound observations, not permanent deletion authority.
    out.push({ id: item.id, sha256: item.sha256, d1, neon: archived && d1, seq: current ? row.seq : null,
      receipt_kind: 'storage_observation_v1', retirement_authorized: false });
  }
  return out;
}

async function tombstone(env: Env, sql: Sql | null, owner: string, ids: string[]) {
  for (const id of ids) {
    const results = await env.DB.batch<{ seq: number }>([
      env.DB.prepare(RESERVE_DELETE).bind(owner, id),
      env.DB.prepare(CHECK_OWNER).bind(owner, MAX_OWNER_BYTES),
      env.DB.prepare(MARK_DELETE).bind(owner, id),
      env.DB.prepare(DELETE_CHUNKS).bind(owner, id),
      env.DB.prepare('SELECT seq FROM clips WHERE owner_id = ? AND clip_id = ? AND deleted = 1').bind(owner, id),
    ]);
    const seq = results.at(-1)?.results?.[0]?.seq;
    if (sql && typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
      await tombstoneNeon(sql, owner, id, seq);
    }
  }
}

const RECONCILE_BATCH = 200;

/**
 * D1 -> Neon convergence. Walks D1 by (owner, seq) from a cursor kept in
 * `sync_state`, compares each live clip's digest with the archive and
 * re-archives mismatches; publishes revision-fenced tombstones. Bounded
 * per run so one cron invocation stays within Worker limits.
 */
export async function reconcile(env: Env): Promise<{ checked: number; repaired: number; removed: number }> {
  if (!env.NEON_DATABASE_URL) return { checked: 0, repaired: 0, removed: 0 };
  const sql = neon(env.NEON_DATABASE_URL);
  const state = await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'reconcile_cursor'").first<{
    value: string;
  }>();
  const [cursorOwner, cursorSeq] = state ? (JSON.parse(state.value) as [string, number]) : ['', 0];
  const rows = await env.DB.prepare(
    `SELECT owner_id, clip_id, ciphertext_sha256, seq, created_at, deleted FROM clips
     WHERE (owner_id > ?) OR (owner_id = ? AND seq > ?)
     ORDER BY owner_id, seq LIMIT ?`,
  )
    .bind(cursorOwner, cursorOwner, cursorSeq, RECONCILE_BATCH)
    .all<{ owner_id: string; clip_id: string; ciphertext_sha256: string; seq: number; created_at: number; deleted: number }>();
  const list = rows.results ?? [];
  let repaired = 0;
  let removed = 0;
  for (const row of list) {
    if (row.deleted === 1) {
      removed += await tombstoneNeon(sql, row.owner_id, row.clip_id, row.seq);
      continue;
    }
    if (await readBackNeon(sql, row.owner_id, row.clip_id, row.ciphertext_sha256, row.seq)) continue;
    const data = await readChunks(env, row.owner_id, row.clip_id);
    if (data === null || !sameHex(await sha256Hex(data), row.ciphertext_sha256)) continue;
    if (await writeNeon(sql, row.owner_id, { id: row.clip_id, sha256: row.ciphertext_sha256, data, createdAt: row.created_at }, row.seq)) {
      repaired += 1;
    }
  }
  // Wrap around once the end is reached.
  const last = list.at(-1);
  const next = list.length < RECONCILE_BATCH || !last ? ['', 0] : [last.owner_id, last.seq];
  await env.DB.prepare(
    "INSERT INTO sync_state (key, value) VALUES ('reconcile_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(next))
    .run();
  console.log(JSON.stringify({ reconcile: { checked: list.length, repaired, removed } }));
  return { checked: list.length, repaired, removed };
}
