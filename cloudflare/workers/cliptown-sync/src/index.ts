import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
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
}

async function upload(env: Env, sql: Sql | null, owner: string, items: UploadItem[]): Promise<Receipt[]> {
  const usage = await env.DB.prepare('SELECT bytes FROM owners WHERE owner_id = ?')
    .bind(owner)
    .first<{ bytes: number }>();
  const incoming = items.reduce((n, item) => n + item.data.length, 0);
  if ((usage?.bytes ?? 0) + incoming > MAX_OWNER_BYTES) throw new HttpError(507, 'storage quota exceeded');

  const receipts: Receipt[] = [];
  for (const item of items) {
    const seq = await writeD1(env, owner, item);
    const d1 = await readBackD1(env, owner, item.id, item.sha256);
    const archived = sql ? await writeNeon(sql, owner, item) : false;
    receipts.push({ id: item.id, sha256: item.sha256, d1, neon: archived, seq });
  }
  return receipts;
}

async function writeD1(env: Env, owner: string, item: UploadItem): Promise<number> {
  const existing = await env.DB.prepare(
    'SELECT ciphertext_sha256, ciphertext_bytes, deleted, seq FROM clips WHERE owner_id = ? AND clip_id = ?',
  )
    .bind(owner, item.id)
    .first<{ ciphertext_sha256: string; ciphertext_bytes: number; deleted: number; seq: number }>();
  if (existing && existing.deleted === 0 && existing.ciphertext_sha256 === item.sha256) {
    return existing.seq; // idempotent re-upload
  }
  const next = await env.DB.prepare('UPDATE owners SET seq = seq + 1 WHERE owner_id = ? RETURNING seq')
    .bind(owner)
    .first<{ seq: number }>();
  const seq = next!.seq;
  const parts = chunk(item.data);
  const previousBytes = existing && existing.deleted === 0 ? existing.ciphertext_bytes : 0;
  const statements = [
    env.DB.prepare('DELETE FROM chunks WHERE owner_id = ? AND clip_id = ?').bind(owner, item.id),
    ...parts.map((part, idx) =>
      env.DB.prepare('INSERT INTO chunks (owner_id, clip_id, idx, data) VALUES (?, ?, ?, ?)').bind(
        owner,
        item.id,
        idx,
        part,
      ),
    ),
    env.DB.prepare(
      `INSERT INTO clips (owner_id, clip_id, ciphertext_sha256, ciphertext_bytes, chunk_count, seq, created_at, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT (owner_id, clip_id) DO UPDATE SET
         ciphertext_sha256 = excluded.ciphertext_sha256, ciphertext_bytes = excluded.ciphertext_bytes,
         chunk_count = excluded.chunk_count, seq = excluded.seq, created_at = excluded.created_at, deleted = 0`,
    ).bind(owner, item.id, item.sha256, item.data.length, parts.length, seq, item.createdAt),
    env.DB.prepare(
      'UPDATE owners SET bytes = bytes + ?, items = items + ? WHERE owner_id = ?',
    ).bind(item.data.length - previousBytes, existing && existing.deleted === 0 ? 0 : 1, owner),
  ];
  await env.DB.batch(statements); // one transaction
  return seq;
}

/** A receipt only after the stored bytes hash back to the claimed digest. */
async function readBackD1(env: Env, owner: string, id: string, sha256: string): Promise<boolean> {
  const data = await readChunks(env, owner, id);
  return data !== null && sameHex(await sha256Hex(data), sha256);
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

async function writeNeon(sql: Sql, owner: string, item: UploadItem): Promise<boolean> {
  try {
    await sql`
      INSERT INTO clip_archive (owner_id, clip_id, ciphertext_sha256, ciphertext, created_at)
      VALUES (${owner}, ${item.id}, ${item.sha256}, ${item.data}, ${item.createdAt})
      ON CONFLICT (owner_id, clip_id) DO UPDATE SET
        ciphertext_sha256 = EXCLUDED.ciphertext_sha256, ciphertext = EXCLUDED.ciphertext,
        created_at = EXCLUDED.created_at, archived_at = now()`;
    // Read back: the archive must hash to the claimed digest.
    const rows = (await sql`
      SELECT encode(sha256(ciphertext), 'hex') AS digest, ciphertext_sha256
      FROM clip_archive WHERE owner_id = ${owner} AND clip_id = ${item.id}`) as {
      digest: string;
      ciphertext_sha256: string;
    }[];
    return rows.length === 1 && sameHex(rows[0].digest, item.sha256) && rows[0].ciphertext_sha256 === item.sha256;
  } catch (error) {
    console.error('neon write failed', error instanceof Error ? error.message : 'error');
    return false;
  }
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
      'SELECT ciphertext_sha256, deleted FROM clips WHERE owner_id = ? AND clip_id = ?',
    )
      .bind(owner, item.id)
      .first<{ ciphertext_sha256: string; deleted: number }>();
    const d1 = !!row && row.deleted === 0 && row.ciphertext_sha256 === item.sha256 &&
      (await readBackD1(env, owner, item.id, item.sha256));
    let archived = false;
    if (sql) {
      const rows = (await sql`
        SELECT encode(sha256(ciphertext), 'hex') AS digest FROM clip_archive
        WHERE owner_id = ${owner} AND clip_id = ${item.id}`) as { digest: string }[];
      archived = rows.length === 1 && sameHex(rows[0].digest, item.sha256);
    }
    out.push({ id: item.id, sha256: item.sha256, d1, neon: archived });
  }
  return out;
}

async function tombstone(env: Env, sql: Sql | null, owner: string, ids: string[]) {
  for (const id of ids) {
    const existing = await env.DB.prepare(
      'SELECT ciphertext_bytes, deleted FROM clips WHERE owner_id = ? AND clip_id = ?',
    )
      .bind(owner, id)
      .first<{ ciphertext_bytes: number; deleted: number }>();
    if (!existing || existing.deleted === 1) continue;
    const next = await env.DB.prepare('UPDATE owners SET seq = seq + 1 WHERE owner_id = ? RETURNING seq')
      .bind(owner)
      .first<{ seq: number }>();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM chunks WHERE owner_id = ? AND clip_id = ?').bind(owner, id),
      env.DB.prepare(
        'UPDATE clips SET deleted = 1, chunk_count = 0, ciphertext_bytes = 0, seq = ? WHERE owner_id = ? AND clip_id = ?',
      ).bind(next!.seq, owner, id),
      env.DB.prepare('UPDATE owners SET bytes = bytes - ?, items = items - 1 WHERE owner_id = ?').bind(
        existing.ciphertext_bytes,
        owner,
      ),
    ]);
    if (sql) await sql`DELETE FROM clip_archive WHERE owner_id = ${owner} AND clip_id = ${id}`;
  }
}

const RECONCILE_BATCH = 200;

/**
 * D1 -> Neon convergence. Walks D1 by (owner, seq) from a cursor kept in
 * `sync_state`, compares each live clip's digest with the archive and
 * re-archives mismatches; removes archive rows of tombstoned clips. Bounded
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
      const gone = (await sql`DELETE FROM clip_archive WHERE owner_id = ${row.owner_id} AND clip_id = ${row.clip_id}
        RETURNING clip_id`) as unknown[];
      removed += gone.length;
      continue;
    }
    const archived = (await sql`SELECT ciphertext_sha256 FROM clip_archive
      WHERE owner_id = ${row.owner_id} AND clip_id = ${row.clip_id}`) as { ciphertext_sha256: string }[];
    if (archived.length === 1 && archived[0].ciphertext_sha256 === row.ciphertext_sha256) continue;
    const data = await readChunks(env, row.owner_id, row.clip_id);
    if (data === null || !sameHex(await sha256Hex(data), row.ciphertext_sha256)) continue;
    if (await writeNeon(sql, row.owner_id, { id: row.clip_id, sha256: row.ciphertext_sha256, data, createdAt: row.created_at })) {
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
