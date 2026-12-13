# cliptown-sync (Cloudflare Worker)

End-to-end-encrypted backup and cross-device sync for ClipTown clips.
**Cloudflare D1 is the primary cloud copy; Neon Postgres is the durable
archive.** The server stores ciphertext and its SHA-256 only — never
plaintext, titles, kinds, keys or search tokens.

| | |
|---|---|
| dev | `https://cliptown-sync-dev.alexander-d-mills.workers.dev` → D1 `cliptown-dev`, Neon project `cliptown-clips` |
| prod | not deployed (D1 `cliptown-prod` is provisioned) |

## Protocol

The device holds one random 32-byte **sync key** (shared between a user's
devices). HKDF derives an opaque owner id, a bearer secret and the AES-256-GCM
content key. Requests carry `X-Cliptown-Owner` and `Authorization: Bearer`;
the first request registers the secret's hash, later ones must match.

- `PUT /v1/clips` `{items:[{id, sha256, data(base64 ciphertext), created_at}]}` →
  receipts `{id, sha256, d1, neon, seq}`. A receipt is `true` only after the
  bytes were **read back and re-hashed** from that store. These are point-in-time, revision-bound observations, not deletion
  authority. Local retirement must remain disabled until a separately
  authenticated durable receipt contract and retention policy are qualified.
- `GET /v1/clips?after=SEQ` → changes after a per-owner cursor (pull; includes tombstones).
- `POST /v1/clips/verify` → which `(id, sha256)` D1 and Neon each hold.
- `POST /v1/clips/delete` → tombstones in both stores.

D1 rows are limited to 2 MB, so ciphertext is stored in 1 MB chunks.
Limits: 12 MiB per clip, 24 MiB per request, 2 GB per owner.

## Background convergence

A cron trigger (`*/10` dev, `*/5` prod) walks D1 and re-archives any clip
Neon lacks or holds differently (and publishes revision-fenced tombstones),
so a write that reached D1 but not Neon converges. The app runs its own
background job: SQLite → Worker (push, receipts) and Worker → feed (pull).

## Operations

```sh
npm install && npm test && npm run typecheck
psql "$NEON_URL" -f migrations/neon/0001_init.sql         # Neon schema (once)
npx wrangler d1 migrations apply cliptown-dev --remote --env dev
npx wrangler secret put NEON_DATABASE_URL --env dev       # from the store, never inline
npx wrangler deploy --env dev
```

## Local D1 transaction boundary

Each clip mutation uses one D1 batch for sequence allocation, quota delta,
chunks and metadata. Identical retries preserve their sequence, even at quota.
The batch rolls back on invalid accounting or failed statements. Multi-item
requests are not all-or-nothing. The SQLite reference tests execute the same
SQL, not a live D1 service.

Before any deployment of this change, reconcile existing owner counters and
maximum sequences against stored metadata in a quiescent maintenance window.
Previously missed cursors may need a full resync. Cross-provider revision
fencing and authenticated durable receipts remain separate production gates.

## Neon archive revision fence

Migration `0002_revision_fence.sql` introduces monotonic per-clip source
sequences and persistent tombstones. Stop all old writers before migration;
legacy rows at revision zero cannot satisfy a receipt. Never reset/reuse D1
sequences or physically purge archive tombstones without a certified epoch
and compaction protocol. Same-revision repair is allowed only for matching
live metadata; older writes cannot replace newer rows. The reconciliation
scan wraps and retries, but does not promise bounded convergence or cross-store
atomicity. Verify the existing D1 counters and sequence history first.

No migration or deployment is authorized by this source change. Require a
disposable PostgreSQL test and D1/Neon canary before provider promotion.

## Open review items

- Auth is capability-key (no human identity), outside the Shared Auth path in
  `shared-auth/`; review before prod. No rate limiting yet beyond quotas.
- The dev secret currently uses the Neon project's owner role; replace it with
  a role granted only `clip_archive` before prod.
- D1 databases are capped at 10 GB: D1-as-primary fits a few users' history,
  not many; plan sharding or R2 for blobs before wider use.
