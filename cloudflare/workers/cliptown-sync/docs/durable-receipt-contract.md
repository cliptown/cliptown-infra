# Candidate durable archive receipt boundary

Status: reference only; no production issuer or local deletion authority.
The Worker emits storage_observation_v1, retirement_authorized=false. A hash
readback, even from both databases, is not a durable receipt. The archive's
current-row replacement and tombstone design cannot guarantee that an older
revision remains recoverable.

## Proposed signed claim

Use a distinct domain/version, issuer key ID, issuer epoch, owner ID, clip ID,
D1 source sequence, ciphertext SHA-256, exact byte length, archive identity,
and retention-until timestamp. Sign the canonical claim bytes with a
configured asymmetric issuer key; the device verifies with a locally
trusted public key and known epoch, never a key supplied by the receipt.
Bind to the ciphertext, not only the decrypted content digest. Keep device
key recovery and associated authenticated metadata within the backup
contract. The accompanying test is a wire-binding reference using ephemeral
Ed25519 keys only, not an issuer or a deletion API.

## Before any local eviction

The issuer must prove a recoverable immutable revision with a retention
obligation that survives replacement, tombstones, failed writes and worker
restart, or an explicit user-authorized deletion protocol that supersedes it.
Design expiry, revocation, key rotation, account deletion, legal retention,
restore and quota policy before creating those holds. Do not silently retain
deleted clipboard material indefinitely. Provider IDs and epochs must not
be reused after reset. Require a real restore canary using disposable test
data and a separately configured least-privilege issuer.

The consumer must authenticate the receipt, match owner/clip/revision/
ciphertext digest/bytes and issuer epoch, check expiry and recoverability,
then atomically revalidate the local generation, pin and pending-write
state under the actual database write lock. A signed assertion alone cannot
make these conditions true. The current application and CLI must not enable
automatic storage-budget eviction from observation flags.

Do not deploy this reference or create real signing keys as part of this PR.

## Disposable database reference

The temporary-table fixture `test/durable-retention-postgres.sql` separates
immutable ciphertext revisions, current pointers, and exact revision holds.
It exercises matching owner, revision, digest and byte extent, replacement,
tombstoning, hold-protected collection and logical-clock expiry. All tables
and trigger are temporary and rolled back. No retention table is installed
by the actual Worker migration. The test is serialized; concurrent issuance,
collection and account deletion still need a shared transaction protocol,
least-privilege roles, authoritative time, bounded retained bytes, and actual
restore/key recovery. A missing or expired commitment must not authorize
automatic local deletion.
