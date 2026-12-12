# Draft: dual-provider clipboard storage

Tracks #23 and #24, revises the Cloudflare-only storage decision in #22. No production provisioning or migration in this draft.

- Local ordinary SQLite is the device's authoritative searchable copy; all off-device content is encrypted before leaving the device, including peer/BLE traffic.
- D1 is an account-scoped hot cache of small encrypted text envelopes (initial policy: max 2,000 envelopes and 5 MiB logical bytes per account, whichever is reached first). It is not a durable backup.
- Neon Postgres is the proposed durable encrypted archive. Large objects require a separately verified chunk/manifest protocol or approved encrypted object storage; do not assume unlimited D1 row size.
- Preserve Shared Auth and current Supabase authentication fallback; do not expand Supabase clipboard persistence.
- Never store plaintext text, plaintext FTS tokens or embeddings, filesystem paths or keys at either provider. Server-side credentials only; opaque owner scope must be derived from validated identity.
- Each immutable revision carries an opaque ID, version, ciphertext length and ciphertext digest. A local eviction receipt must bind the exact revision and digest and be independently verified against a durable archive. D1 receipt is supplementary when the item is eligible; a D1 cache miss is not a delete.
- Use durable outbox/retry, per-provider receipt status, owner isolation, authenticated device revocation and explicit tombstones distinct from local eviction.
- Initial SQL is an illustrative schema only, not a migration. Production admission requires official provider limits, serialized per-account quota enforcement, atomic insert/prune, idempotent writes, restore and hash verification, fault injection and real canaries. No credentials or project IDs in Git.

## Test plan

D1 quota/replay/eviction, Neon archive restore and chunk limits, provider-independent outages, same ID/different digest rejection, cross-account isolation, no plaintext or keys at rest in remote services, cost/load telemetry, rollback and existing sync v1 compatibility. No automatic local eviction until the durable archive restore test passes.
