-- Hybrid signatures (the app's docs/crypto-protocol.md, "Post-quantum signatures"): each user's keys gain an ML-DSA-65
-- signing key (FIPS 204), derived from the same seed, which signs next to Ed25519, so that a quantum computer cannot
-- forge what an owner signed. A key version gains it once, signed by its classical keys (they vouch for it while
-- Ed25519 still holds) and by itself; it never changes after that.
--
-- core.user_keys and core.user_key_history: the post-quantum public key (1,952 bytes), the registration's signatures
-- (Ed25519 ‖ ML-DSA-65 over the v2 statement, 64 + 3,309 bytes) and the fingerprint of the three keys; all three or
-- none. handover.envelopes: the owner's ML-DSA-65 signature of the manifest (3,309 bytes), next to the Ed25519 one.
--
-- Prerequisite: migrations 20261015090000 (user_keys) and 20261015120000 (envelopes). Nullable columns only: no row
-- changes, an API deployed before this one keeps working, and svc_gateway's and svc_handover's rights on the tables
-- cover them. Tested on PGlite with every other migration (npm test). Idempotent.
begin;

alter table core.user_keys
  add column if not exists pq_signing_public_key bytea check (octet_length(pq_signing_public_key) = 1952),
  add column if not exists pq_signature bytea check (octet_length(pq_signature) = 3373),
  add column if not exists pq_fingerprint text check (pq_fingerprint ~ '^[0-9a-f]{64}$');
alter table core.user_keys drop constraint if exists user_keys_pq_complete;
alter table core.user_keys
  add constraint user_keys_pq_complete check (
    (pq_signing_public_key is null and pq_signature is null and pq_fingerprint is null)
    or (pq_signing_public_key is not null and pq_signature is not null and pq_fingerprint is not null)
  );

alter table core.user_key_history
  add column if not exists pq_signing_public_key bytea,
  add column if not exists pq_signature bytea,
  add column if not exists pq_fingerprint text;

alter table handover.envelopes
  add column if not exists manifest_pq_signature bytea check (octet_length(manifest_pq_signature) = 3309);

commit;
