# BehyndMe backend architecture

BehyndMe lets an **owner** hand a secret (social network, device or cloud access) to an **accessor**. The
secret is released only after a claim, a contest window and a quorum of trusted **validators**. The server
never sees the secret: it is encrypted end to end on the owner's phone.

This document is the target design. The four services exist; end-to-end encryption, claims and release come
with phases 4 and 5 (see "Delivery order"). Running and deploying them: `docs/deploy.md`.

## Services

One NestJS app per service in `apps/`, each deployed separately. The mobile app talks to the gateway only.

| Service    | Responsibility                                                                                                                                       | Owns (Postgres schema)                                                          | Exposes                                                         |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `gateway`  | Clerk authentication, access control, response composition, public OpenAPI (`openapi.json`). Identity domain: profiles, trust links, public E2E keys | `core`: users, trusted, user_keys (+ history), invitations, contact_codes       | Public REST API `/api/v1/*`                                     |
| `handover` | Whole contract life cycle: draft, sealing (encrypted vault), claims, votes, deadlines, release, revocation; hash-chained audit log                   | `handover`: contracts, envelopes, key_wraps, files (their objects in a private bucket), claims, decisions, contract_events | Internal API (commands and queries from the gateway) and events |
| `notifier` | In-app notifications, Expo push and e-mail (Resend), preferences, push tokens, deliveries and their receipts                                         | `notify`: notifications, push_tokens, preferences, deliveries, people, email_deliveries | Internal API (inbox, devices, settings) and event consumers     |
| `worker`   | Schedules recurring jobs (push receipts, claims catch-up, audit-log verification, retention, key care)                                               | `ops`: job_runs                                                                 | Nothing public; driven by pg_cron ticks and its queue           |

A service reads and writes **its own schema only**. Data owned by another service is obtained through that
service's API or kept as a local copy fed by its events.

## Communication

**Synchronous (internal HTTP)** only when the gateway needs an immediate answer for the app (read the inbox,
file a claim and return it, read a contract). Calls go to `/internal/v1/*` on the private network with a
signed internal JWT (`libs/platform`: HS256, shared `INTERNAL_JWT_SECRET`, audience = the called service,
60 s, subject = the user the request is for), which the called service's global guard checks. They have a 5 s
timeout and one retry when the call is idempotent; a command that is not idempotent by nature (deleting a
notification is not retried; claims, phase 5) carries an **idempotency key**. Request and response types are
shared through `libs/contracts` (e.g. `notifier-api.ts`); the gateway keeps its own DTO classes for OpenAPI.

**Asynchronous (events)** for everything else:

- **Transactional outbox.** A service writes its state change and the event into `<schema>.outbox` in the
  same transaction: no lost event, no phantom event.
- **Relay** (`OutboxRelay`). Reads the outbox with `FOR UPDATE SKIP LOCKED`, sends each event to the
  pgmq queue of every subscriber (routing in `messaging.subscriptions`, one queue per consuming service),
  then marks the row as sent, in one transaction: each event is enqueued exactly once.
- **Consumers** (`QueueConsumer`). Read their queue with a visibility timeout and handle each message
  **idempotently**: the handler's writes and a row in the service's `processed_messages` commit together,
  and the message is deleted after commit (a redelivery finds the row and does nothing). A message that is
  malformed, has no handler, or failed N times is archived (dead letter) and logged as an error.
- **Rights.** A service reads only its own queue; it sends to any queue through `messaging.send`
  (`security definer`), so it never needs rights on another service's queue tables.
- **Delayed messages.** An outbox row with `deliver_at` is sent with the matching pgmq delay, for deadlines
  (end of the contest window, reminders).
- **Batch.** Every minute the `pg_cron` job `worker-tick` calls `ops.send_tick()`, which puts a
  `scheduler.tick` event in the worker's queue. On each tick the worker publishes the event of every job whose
  period has no run yet (`ops.job_runs`, one row per job and period), e.g. `maintenance.push_receipts_due`
  every 15 minutes, `maintenance.retention_due` daily; the service that owns the data does the work. Duplicate
  or missed ticks, and several worker instances, still fire each job once per period.
- **Envelope.** `{ id, type, version, occurredAt, correlationId, causationId, payload }`. Event types and their
  payload schemas (zod) are versioned in `libs/contracts` (`events.ts`), checked when publishing
  (`TrustAdded.create`) and when consuming (`on(TrustAdded, handler)`); a payload that does not match is
  dead-lettered at once. Today: `trust.added`, `keys.rotated`, `user.deleted`, `claim.filed`,
  `claim.quorum_reached`, `claim.reminder`, `claim.closed`, `contract.released`, `claim.reminder_due` and
  `claim.deadline_due` (handover to itself, delayed), `files.purge_due` (handover to itself), `contract.revoked`, `participant.left`, `scheduler.tick`, `maintenance.push_receipts_due`, `maintenance.claims_due`,
  `maintenance.retention_due`, `maintenance.key_care_due`, `keys.care_reminder`, `contract.sealed` (to the
  validators a sealing names: someone counts on them, keep your keys; not to the accessor, whose keys can be
  replaced up to the claim, since validators re-wrap their shares to the accessor's current keys),
  `keys.transferred` (to the user: their keys were copied to a new phone), `keys.backup_opened` (to the user:
  a phone took their passkey backup), `invitation.accepted` (to the inviter: who accepted, and whether they trust
  the inviter back).
- **Correlation.** The gateway gives each request a correlation id (`x-correlation-id`, kept from the caller
  when valid); it travels in internal calls and in every event's envelope, consumers run with it, and every
  log line carries it (`ServiceLogger`, JSON in production).
- **`MessageBus` port.** Implemented by `PgmqBus`. A broker such as RabbitMQ or NATS can replace pgmq later
  without touching domain code (consumers already acknowledge after commit, which any transport supports).
  Tests run the real pgmq SQL on PGlite rather than an in-memory imitation.

## Inside a service: clean architecture

```
apps/<service>/src/<module>/
  domain/          entities, value objects, pure rules (state machine, threshold, health). No dependency.
  application/     use cases (commands, queries) and the ports they need (repositories, bus, clock, clients)
  infrastructure/  adapters: Kysely repositories, PgmqBus, Expo push, Resend, Clerk, internal HTTP clients
  interface/       HTTP controllers, message consumers, jobs
  <module>.module.ts   wires the layers (the only file allowed to see all of them)
libs/
  kernel/          Clock, ids, Logger port, business errors, correlation context
  contracts/       versioned event types and payload schemas, internal API types
  messaging/       envelope, MessageBus port + PgmqBus, transactional outbox, relay, idempotent consumer, retention
  persistence/     createDatabase: Kysely over a pg pool (Supabase pooler)
  platform/        Nest building blocks of every service: config, database module, health, internal-token
                   guard, exception filter, logger, correlation middleware, polling loops (MessagingRuntime)
  testing/         FakeClock, startTestDatabase: PGlite + Supabase roles + pgmq 1.4.4 (the hosted version)
                   + a pg_cron stub + the migrations
```

`npm run check:deps` (dependency-cruiser) enforces the direction of dependencies: domain ← application ←
infrastructure / interface, no service importing another, libs never importing apps.

**Data access.** Direct Postgres connection through the Supabase pooler with Kysely (typed queries, real
transactions). One Postgres role per service, limited to its schema. RLS stays enabled everywhere and the
public anon key has no access. One exception until the data moves to `core`: the gateway's users module
writes `public.users` and `public.trusted` as `svc_gateway` (granted by migration 20261014180000). No service
holds the Supabase service-role key.

**Notifications.** A service publishes a business event; the notifier turns it into notifications (French and
English copy in `apps/notifier/.../domain/templates.ts`) in the event's transaction: inbox rows, plus one row per
device in `notify.deliveries` for users who should be pushed (critical ones always are). A loop sends the due
deliveries through Expo after commit, so a rolled-back event never pushes; a failed send is retried with a
growing delay, then marked failed. Receipts are checked 15 minutes later; `DeviceNotRegistered` forgets the
device. Lock-screen text never holds a secret or a contract description.

**E-mail.** The same transaction queues one e-mail per notification in `notify.email_deliveries` for users who
should get it (critical ones always do, the others unless `email_enabled` is off), when Resend is configured
(`RESEND_API_KEY`) and the recipient has a verified address outside reserved domains (`example.com`, `.test`…).
Non-critical e-mails are throttled per person: ten a day at most (`REGULAR_EMAILS_PER_DAY`), and "added you to
their trusted contacts" once a day per person who added you (`ONCE_A_DAY_TYPES`), so that nobody can flood a
mailbox (add someone, remove them, add them again…) or use up the provider's daily quota, which critical alerts
need. The address and names come from `notify.people`, the notifier's copy of the gateway's profiles
(`user.profile_changed`, published by `ensureMe` at each sign-in; the address is null until Clerk verified it).
An older event never overwrites a newer copy (`occurred_at`), and `user.deleted` leaves a row without address or
name, so that a late event cannot bring them back; the retention job deletes it a month later. Names are shown
only when made of letters (`safeName`): anyone chooses theirs, and our domain signs the e-mail. The e-mail says more than the push: who acted and until when the
recipient can react, in their language and time zone (`time_zone`, sent by the app; each date gives its UTC
offset, so that a deadline read abroad is not misread), never more than the app
shows them, never the place where the phrase is kept, and never a link: a real alert asks to open the app. Its
content is written when the event happens (`content`), and rendered when sent (React to static HTML,
`infrastructure/email/BehyndmeEmail.tsx`, the logo inline as `cid:logo`). A loop takes due e-mails for 10
minutes (`claimDue`, `SKIP LOCKED`), sends them outside any transaction with the notification id as Resend's
idempotency key, then records the result: retried with a growing delay (5 tries), postponed without counting a
try on a rate limit (1 s), the day's quota (next midnight UTC) or settings Resend refuses (an hour: key, sender,
domain not verified yet), failed at once when the e-mail itself is refused, and dropped when not sent within 3
days, as its dates may be past. `npm run email:preview` writes every e-mail to
`$TMPDIR/behyndme-emails/`.

## Contract life cycle (handover, pure domain)

Contract: `draft | active | claimed | released | revoked`.
Claim: `open | cancelled | withdrawn | rejected | expired | released`.

| Transition         | Who                                                                    | Condition                                                              |
| ------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| create → draft     | owner                                                                  | participants trusted, distinct, with E2E keys (checked by the gateway) |
| seal / reseal      | owner                                                                  | no open claim; expected version (compare-and-set)                      |
| active → claimed   | accessor or validator                                                  | one open claim at a time; 72 h cooldown; accessor and ≥ k validators still there; a reason the contract allows |
| approve / reject   | validator, once                                                        | approving _is_ re-wrapping their key share for the accessor            |
| claimed → active   | owner ("I'm here"), claimant, rejections > n − k, expiry after 60 days | release ciphertexts deleted                                            |
| claimed → released | system                                                                 | approvals ≥ k **and** contest window elapsed (15 days by default, 3–90) |
| any → revoked      | owner                                                                  | before release; all ciphertexts deleted                                |
| leave              | accessor or validator                                                  | before release; the claim closes if it can no longer succeed           |

k = ⌊n/2⌋ + 1 for n validators. The gateway returns `my_role` and `allowed_actions` (then `open_claim`,
`threshold` and `health`) so the app implements no rule itself. Today: create (draft), update (owner; draft
or active), delete (owner; draft only, its log stays), seal (owner; draft, or active to re-seal), revoke
(owner; active or claimed, which also closes the claim), claim (accessor or validator; active, not within 72 h
of the owner cancelling their last claim), cancel_claim (owner), withdraw_claim (the claimant), decide
(each validator once), open (accessor; released), leave (accessor or validator; draft, active or claimed), in
`apps/handover/src/contracts/domain/lifecycle.ts` and `domain/claims.ts`.

**Transmission rules** (`domain/contract.ts`). A claim gives its reason: `death`, or `incapacity` (the owner can no
longer act) only where the owner gave their explicit consent (`incapacity_allowed`, GDPR article 9: it reveals their
health), at creation or later, and may withdraw it at any time before the end, even during a claim (`withdraw_consent`),
which closes a claim that gave this reason as their own cancellation would; each consent given or withdrawn is a
`consent.incapacity` event in the log, with the version of the wording accepted, those named in a sealed contract are
told of it (`contract.rules_changed`), and the record lists the reasons allowed (`claim_reasons`). A claim for an
incapacity has no doctor nor judge behind it and its owner may be unable to cancel it, so (after a digital-law jurist's
opinion) it needs at least 2 validators still there (`grant_consent` too, once sealed), gives the owner twice their
window and at least 30 days (`claimContestDays`, shown per reason in `claim_contest_days`), carries the claimant's
statement (20 to 1,000 characters, shown in the app to the participants only, never in the log, the events or the
e-mails, erased when the claim ends: `handover.claims.statement`), and is also reminded halfway (`claim.reminder` v2,
`last` false).
`finances` (bank accounts and cryptocurrency) waits at least 15 days, has exactly 3 validators, and allows a death only:
`assertCategoryRules` checks the whole contract at creation, at each change and at sealing (a draft's validators are
provisional: its sealing checks those it names). 15 days by default. `health` (gateway) counts the validators
still there whose current keys are those of the sealing: a share wrapped to reset keys is lost until the owner
re-seals, and so is the share of a validator who left.

**Refusing a role.** The accessor or a validator may leave a contract until it is released (`POST
/contracts/:id/leave`): someone named without being asked can say no (article 21 of the GDPR). They stay named, with
`handover.participants.left_at` and `left_reason` (`declined`, or `account_deleted` for the account deletion below,
which leaves the same way: `endings.ts`, `leaveContract`), but the contract is none of theirs any more: it answers 404,
the list leaves it out, and no event names them. An open claim closes (`participant_left`) when they filed it, when it
would release to them, or when too few validators are left to reach k (a validator who left counts only by the
decision they gave before); no claim can be filed while the accessor is gone or fewer than k validators remain (`handover_possible` says so). Every
change to a claim or to the participants locks the contract's row first, then the claim's (`ContractRepository.lock`): a
decision and a departure run one after the other, each seeing the other's result. The
owner is told who left and why (`departures`, theirs alone; the log, which every participant reads, records the
departure with its actor), and `participant.left` asks them to seal again with someone else;
a new sealing replaces the participants, and whoever is named again after leaving is told as the first time. Sealing stores the
envelope, the owner's wrapped key, one wrapped share per validator and the signed manifest
(`handover.envelopes`, `handover.key_wraps`); handover checks them against the registered keys the gateway
passes along (`domain/sealing.ts`; the envelope must be padded, format 2: 1 KiB, or a power of two up to 32 KiB,
so that its size does not give the secret's length) and keeps only the current sealing. Revocation and cancellation are always decided by
handover, the single authority on the life cycle, which removes "revoke vs release" races.

**Files** (`domain/files.ts`, `application/files.service.ts`). Only a `memories` envelope holds files: 10 at most, 25 MB
each, 100 MB in all. The phone encrypts them part by part under keys that travel inside the sealed envelope (the app's
`docs/crypto-protocol.md`): the server knows how many there are and their padded size, never their name, type or
content. The owner reserves them all at once (`POST /contracts/:id/files`, which gives up those reserved before and
never sealed), sends each part as bytes (`PUT …/files/:fileId/parts/:n`, 4 MiB, the last the rest), then seals with
`file_ids`, the full list of what the envelope now holds: in the sealing's transaction those are attached (and can no
longer change) and the contract's others are marked to erase. Left out, all of them are: an app from before files
cannot read such an envelope, so it can only replace its secret. While files are attached, the category cannot change.
A part is read by the owner, and by the accessor once released; anyone else gets 404. `file_count` is the owner's alone.

The objects are in a private bucket that only handover reaches, through the S3 API (`infrastructure/s3-file-storage.ts`;
Supabase Storage now, OVHcloud before other people's envelopes: other settings, and the objects to copy). An object's
key is the file's id and the part's number: the bucket alone links nothing to anyone. A revocation, a deleted draft, a
deleted account and a replaced file mark the rows in the same transaction and publish `files.purge_due`, which deletes the
objects, then the rows; a row therefore stays until its objects are gone, and the daily retention catches what failed
and the uploads given up for 24 hours. A released envelope keeps its files. `FILES_ACCOUNT_MAX_MB` (200) and
`FILES_TOTAL_MAX_MB` (900) refuse a reservation (422) before the storage is full. **One bucket per database**: services
sharing a database share its queue, so any of them may be the one that erases. Without `FILES_S3_*`, no file can be
added.

**Claims and release** (`apps/handover/src/contracts/application/claims.service.ts`). A claim moves the
contract to `claimed` and publishes `claim.filed` (the owner's alert is critical) and `claim.deadline_due`,
delayed to the end of the contest window (`contest_days`, 7 by default; `CLAIM_CONTEST_SECONDS_OVERRIDE`
shortens it outside production). An approval stores the validator's share re-wrapped to the accessor's current
keys, which must be out of quarantine (the server checks its size and the key version, not its content).
Rejections beyond n − k close the claim; k approvals publish `claim.quorum_reached`, and the release happens
once both quorum and deadline are there (on the delayed message, on the approval that completes the quorum
after the deadline, or at the worker's hourly `maintenance.claims_due`). A day before the end of the window (halfway
through a window under two days), `claim.reminder` gives the owner a critical last reminder and asks the
validators who have not decided again. An open claim without quorum expires
after 60 days. Closing without release erases the re-wrapped shares; after a release only the accessor gets
the package (`GET /contracts/:id/release`: envelope, signed manifest, k re-wrapped shares). Times come from the
service clock.

**Key reset.** A user who lost their recovery phrase (or fears their keys leaked) registers new keys with the
next `key_version` (`POST /users/me/keys/reset`, gateway `keys/`). A stolen session must not be enough: the
request needs a Clerk reverification less than 10 minutes old (the session token's `fva` claim, Clerk's
"strict" level; otherwise 403 with Clerk's `clerk_error` hint, which the app's `useReverification` handles).
The old keys go to `core.user_key_history`; the new ones are usable by others only after a 72-hour quarantine
(`usable_from`; handover refuses a sealing with keys in quarantine, the owner's included), and `keys.rotated`
alerts the user (critical push) and the people who trust them (compare the new security code). Contracts sealed
with the old keys stay as they are: the owner can no longer read them and re-seals them with the secret.

**Key care.** A validator who changes phone without their phrase loses their share, and the server would not
know: their registered keys are unchanged. So the phone signs the day with its registered keys when it opens
the app, once a week at most (`POST /users/me/keys/proof`, `behyndme/v1/key-proof`, one to a day either side of
the server's), and the app reports when the user proved they kept their phrase and where they keep it, as a
category (`PATCH /users/me/keys/care`). A reset clears all of it. For the owner only, `health.validators` gives
each validator's state (`keys/domain/care.ts`): `lost` (not the keys of the sealing), `silent` (no sign from the
phone for 13 months), `not_saved` (neither the phrase proved kept nor a passkey backup that syncs), or `ok`. The
worker's daily `key-care` job makes the gateway remind those who are due (`keys.care_reminder`): the phrase at 7,
30 and 180 days, then in the yearly check-up, in January, twice at most; never the phrase of keys backed up in a
passkey that syncs, for which it is only a fallback (a check made meanwhile still counts in its schedule). A push
and an e-mail.

**Passkey backup.** The phone backs the keys up in a passkey (`PUT /users/me/keys/backup`, gateway `keys/`, table
`core.key_backups`, one per account): the seed in an AES-256-GCM box under a key derived from the passkey's
WebAuthn PRF output, which only the user's devices can get, after Face ID. The keys in the box sign it
(`behyndme/v1/key-backup`: user, key version, credential id, whether the passkey syncs, when it was made, the
box's hash), so the server stores only what the keys' holder made, and knows from the signed WebAuthn backup
state whether losing the phone loses the passkey. The time may be a day behind the server's and 5 minutes ahead,
and a backup never replaces one made later: an old signed backup cannot be sent again, and a phone whose clock
is ahead cannot hold off the next ones for long. A passkey that syncs counts, for the owner's view of a validator
and instead of the phrase's checks, for 13 months after the phone made or confirmed the backup (the passkey may
be deleted, or the keychain turned off, without the server knowing); `GET /users/me/keys` says whether it counts
(`passkey_backup.counts`) and, a year on, asks the app to have it confirmed (`check_due`). A phone without the keys uses the passkey, then takes the box
(`POST /users/me/keys/backup/open`, with that passkey's credential id): a Clerk reverification less than
10 minutes old, and `keys.backup_opened` alerts the user (critical push). Deleting the backup needs the same
reverification; a reset deletes it (putting and taking out lock the keys' row, so neither straddles a reset), and
a backup counts for the key version it was made for only. The server checks sizes, the time and the signature: it
can neither open the box nor make one. Restoring this way is not a phrase check.

**Key transfer.** A user who changes phone and still has the old one moves the keys without the phrase
(`/users/me/key-transfers`, gateway `keys/`, table `core.key_transfers`). The new phone makes a one-time X-Wing
key and opens a transfer to it (a Clerk reverification less than 10 minutes old, as for a reset; opening replaces
the user's other transfers), then shows a QR code: the transfer id, a hash of that key, and a secret the server
never sees. The old phone reads the transfer (same account only), checks the key against the hash and, after
Face ID, deposits the seed wrapped to it (HPKE in PSK mode with the QR secret: the server can neither open the
wrap nor forge one). The new phone takes it once (`POST …/take`): the row is deleted in the transaction that
publishes `keys.transferred`, a critical alert to the user. A transfer lasts 5 minutes and the daily retention
deletes those left behind. The server checks sizes and key versions only. A transfer is not a phrase check.

**Adding a proche.** There is no search of the user base: it let anyone read the directory and could not tell
namesakes apart. Two ways instead, both with a secret token of which the server keeps only the SHA-256:
- an **invitation** (`/users/me/invitations`, `POST /invitations/lookup` and `/invitations/accept`, gateway `users/`,
  table `core.invitations`):
  the inviter's phone shares a link `https://behyndme.com/i#<token>` (the token in the fragment, so that it reaches
  neither the site's logs nor link previews); it works once, for 7 days, for someone other
  than the inviter. Accepting it makes the inviter trust the invitee, and the invitee the inviter if they choose
  (`trust_back`), in the transaction that publishes `invitation.accepted`. A user has at most 20 pending.
- a **contact code** (`PUT /users/me/contact-code`, `POST /contact-codes/lookup`, gateway `keys/` over the codes
  `users/` keeps, table `core.contact_codes`): a QR code shown in person for 10 minutes, one per user. Whoever scans it reads its
  owner's profile and public keys; the scanner's phone compares their fingerprint with the one the code carries
  (the app's docs/crypto-protocol.md, "Contact code") and then adds them with `POST /users/me/trusteds`, the code's
  token as `contact_code`.
`POST /users/me/trusteds` adds only someone who already trusts the caller (adding back) or whose valid contact code
the caller holds: nobody is added on their id alone. Tokens travel in request bodies, never in a URL, since URLs are
logged (the gateway's request log, the exception filter, any proxy).
Each route that looks up a token is rate-limited (30 a minute per route), and the daily retention deletes expired
codes and invitations expired for a month.

**Account deletion.** `DELETE /users/me` needs a recent Clerk reverification, like a key reset. The gateway
deletes the profile (keys and trust links go with it) and publishes `user.deleted` in the same transaction, then
deletes the Clerk account (a retry after a failure at Clerk finishes the job). Handover deletes the user's drafts
and revokes their sealed contracts (`contract.revoked`: the accessor and validators are told); released ones
stay, for their accessor. Every other contract they owned loses its description, whether revoked now or earlier:
participants keep its category and its log, never what the owner wrote. In other people's contracts the user leaves,
as when a role is refused (above): they stay named, but their keys are gone, a claim that can no longer succeed is
closed (`participant_left`), and `participant.left` asks the owner to re-seal with someone else. A departed validator
is not removed: the threshold belongs to the sealing, and the gateway's `health` shows the share as left. The notifier forgets the user's notifications.

**Closing an account on request.** Heirs (article 85 of the loi Informatique et Libertés) and people who lost access to
the app write to support; the help page says what heirs send. Once support has checked the request, it closes the
account the same way, with no session to reverify (`apps/gateway/src/close-account.ts`, `ProfileService.closeAccount`):
`npm run account:close -- <user id or e-mail>` says what closing would do (envelopes revoked, drafts deleted, owners
told), which support tells the heirs first; `--confirm` does it. It needs a build and the gateway's environment; it
writes `user.deleted` to the outbox and leaves the relay to the running gateway.

**Audit log.** `handover.contract_events` is append-only: triggers reject UPDATE, DELETE and TRUNCATE for every
role, and `svc_handover` can only read it and call `handover.append_event`, which numbers the event and computes
its hash in the database, in the transaction of the change it records. Format (v1):
`hash = hex(sha256(prev_hash ⏎ seq ⏎ occurred_at ⏎ contract_id ⏎ type ⏎ actor_id ⏎ body))`, joined by
newlines, `prev_hash` = 64 zeros for the first event, `actor_id` empty for the system, `body` canonical JSON
(RFC 8785) of ids and field names only (the log is kept for ever: no free text, no secret). Three
implementations agree on the shared fixture `apps/handover/src/contracts/testing/chain-v1.json`: the SQL
function, `domain/audit-chain.ts`, and the app's `lib/audit/verifyChain.ts`. The worker has handover check
every chain each night (`maintenance.audit_verify_due`); participants can check theirs
(`GET /contracts/:id/events/verify`) or verify the events themselves.

## Key flows

- **Claim.** App → gateway (`POST /contracts/:id/claims`, role and access checks) → handover command →
  transaction { claim `open`, contract `claimed`, audit event, outbox `claim.filed` } → relay → notifier
  (critical push and e-mail to the owner, push and e-mail to validators). Handover sends itself a delayed message due
  at the end of the contest window.
- **Vote.** The validator re-wraps their share on their phone → gateway → handover records the decision
  (audit, outbox) → on quorum, `claim.quorum_reached` → notifier.
- **Release.** Delayed message (or the worker's catch-up tick) → handover checks quorum and deadline →
  transaction { `released`, audit, outbox `contract.released` } → notifier tells the accessor, who fetches
  the release package through the gateway.

## End-to-end encryption (summary)

Done on the phones (`lib/crypto/` in the app); the backend stores and checks ciphertexts and signatures only.
HPKE (RFC 9180) with the hybrid post-quantum KEM X-Wing (X25519 + ML-KEM-768), Ed25519 signatures, the
contract key split among validators with Shamir secret sharing, user keys derived from a 24-word phrase.
The full protocol goes to `docs/crypto-protocol.md` (phase 4) and is audited externally before launch.

## Delivery order

0A backend foundations (monorepo, libs, schemas, messaging) → 0B app hygiene → 1 app design system →
2 notifier, worker and deployment → 3 handover and audit log → 4 keys and sealing → 5 claims and release →
6 polish and external crypto audit. Done: 0A, 0B, 1, 2 (deployment prepared: `Dockerfile`, `railway/`,
`docs/deploy.md`), 3, 4, 5; e-mail built, on once a Resend key and the verified domain are configured.
