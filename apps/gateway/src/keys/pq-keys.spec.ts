import { type Kysely, sql } from "kysely";
import { createPrivateKey, hkdfSync, sign } from "node:crypto";
import { generateKeyPairSync } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { ConflictError, InvalidInputError, NotFoundError } from "@lib/kernel";
import { FakeClock, startTestDatabase, type TestDatabase } from "@lib/testing";
import { TrustService } from "../users/application/trust.service.js";
import { KyselyTrustRepository } from "../users/infrastructure/kysely-trust.repository.js";
import { KyselyUsersUnitOfWork } from "../users/infrastructure/kysely-users.unit-of-work.js";
import { KeyBackupService } from "./application/key-backup.service.js";
import { KeyCareService } from "./application/key-care.service.js";
import { KeysService } from "./application/keys.service.js";
import { toPublicKeys } from "./application/public-keys.js";
import type { KeyBackupSubmission } from "./domain/backup.js";
import {
  type FactorVerificationAge,
  KEY_QUARANTINE_MS,
  type KeySubmission,
  type PqSubmission,
  pqRegistrationStatement,
} from "./domain/keys.js";
import { KyselyKeyBackupRepository } from "./infrastructure/kysely-key-backup.repository.js";
import { KyselyKeyRepository } from "./infrastructure/kysely-key.repository.js";
import { KyselyKeysUnitOfWork } from "./infrastructure/kysely-keys.unit-of-work.js";
import { nodeKeyCryptography } from "./infrastructure/node-key-cryptography.js";
import { keyPair } from "./testing/key-pair.js";
import fixture from "./testing/key-registration-v1.json" with { type: "json" };

// The post-quantum signing key (ML-DSA-65) the app derives from the seed: registered with the other keys, or added
// to keys registered before it, signed by both keys; then required next to Ed25519 for what those keys sign. The
// app's keys and signatures come from the shared fixture (lib/crypto in the app); checked with node:crypto, on the
// real schema as svc_gateway.
const ME = fixture.user_id;
const OTHER = "user_other";
const FRESH: FactorVerificationAge = [2, -1];
const b64 = (text: string) => new Uint8Array(Buffer.from(text, "base64"));

/** The app's registration, without its post-quantum key (an app from before it) or with it. */
const classical = (): KeySubmission => ({
  keyVersion: fixture.registration.key_version,
  kemPublicKey: b64(fixture.registration.kem_public_key),
  signingPublicKey: b64(fixture.registration.signing_public_key),
  signature: b64(fixture.registration.signature),
});
const appPq = (): PqSubmission => ({
  signingPublicKey: b64(fixture.registration.pq_signing_public_key),
  signature: b64(fixture.registration.pq_signature),
});
const withPq = (): KeySubmission => ({ ...classical(), pq: appPq() });

/**
 * Another ML-DSA-65 key, signed by the fixture's Ed25519 key (derived from its seed as the app does) and by itself:
 * a valid signature of a key that is not the one the app derives.
 */
function anotherPq(keyVersion = 1): PqSubmission {
  const ed25519 = createPrivateKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      d: Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.from(fixture.seed_hex, "hex"),
          "behyndme/v1/identity",
          "signing/ed25519",
          32,
        ),
      ).toString("base64url"),
      x: Buffer.from(
        fixture.registration.signing_public_key,
        "base64",
      ).toString("base64url"),
    },
    format: "jwk",
  });
  const mlDsa = generateKeyPairSync("ml-dsa-65");
  const pq = new Uint8Array(mlDsa.publicKey.export({ format: "raw-public" }));
  const statement = nodeKeyCryptography.canonicalJson(
    pqRegistrationStatement(
      ME,
      keyVersion,
      fixture.registration.kem_public_key,
      fixture.registration.signing_public_key,
      Buffer.from(pq).toString("base64"),
    ),
  );
  return {
    signingPublicKey: pq,
    signature: new Uint8Array([
      ...sign(null, statement, ed25519),
      ...sign(null, statement, mlDsa.privateKey),
    ]),
  };
}

let t: TestDatabase;
let db: Kysely<any>;
let clock: FakeClock;
let keys: KeysService;
let care: KeyCareService;
let backups: KeyBackupService;

beforeAll(async () => {
  t = await startTestDatabase();
  db = t.db;
}, 60_000);
afterAll(() => t?.close());

/** The services, at `now`: the proof's day for proofs, the backup's time for backups. */
function start(now: string) {
  clock = new FakeClock(new Date(now));
  keys = new KeysService(
    new KyselyKeyRepository(db),
    nodeKeyCryptography,
    clock,
    new TrustService(
      new KyselyTrustRepository(db),
      new KyselyUsersUnitOfWork(db),
    ),
    new KyselyKeysUnitOfWork(db),
    { describe: async () => ({ name: null, trusterIds: [] }) },
    KEY_QUARANTINE_MS,
  );
  care = new KeyCareService(
    new KyselyKeyRepository(db),
    nodeKeyCryptography,
    clock,
  );
  backups = new KeyBackupService(
    new KyselyKeyBackupRepository(db),
    nodeKeyCryptography,
    new KyselyKeysUnitOfWork(db),
    clock,
  );
}

beforeEach(async () => {
  await sql`reset role`.execute(db);
  await sql`delete from public.users`.execute(db);
  await sql`delete from core.outbox`.execute(db);
  for (const id of [ME, OTHER]) {
    await sql`insert into public.users (id, email) values (${id}, ${id + "@x.fr"})`.execute(
      db,
    );
  }
  await sql`set role svc_gateway`.execute(db);
  start(`${fixture.proof.day}T09:00:00.000Z`);
});
afterEach(() => sql`reset role`.execute(db));

describe("registering the post-quantum key with the others", () => {
  it("accepts the app's keys, with the fingerprint of the three keys, and keeps the classical one", async () => {
    const registered = await keys.register(ME, withPq());
    expect(registered.fingerprint).toBe(fixture.fingerprint);
    expect(registered.pq?.fingerprint).toBe(fixture.pq_fingerprint);
    const [mine] = await keys.visible(ME, [ME]);
    expect(toPublicKeys(mine)).toMatchObject({
      fingerprint: fixture.fingerprint,
      pq: {
        signing_public_key: fixture.registration.pq_signing_public_key,
        signature: fixture.registration.pq_signature,
        fingerprint: fixture.pq_fingerprint,
      },
    });
  });

  it("still registers keys without it, from an app made before it", async () => {
    expect((await keys.register(ME, classical())).pq).toBeNull();
    expect(toPublicKeys(await keys.mine(ME)).pq).toBeNull();
  });

  it.each<[string, (s: KeySubmission) => void]>([
    ["a changed Ed25519 half", (s) => (s.pq!.signature[0] ^= 1)],
    ["a changed ML-DSA-65 half", (s) => (s.pq!.signature[100] ^= 1)],
    ["another post-quantum key", (s) => (s.pq!.signingPublicKey[5] ^= 1)],
  ])("refuses %s", async (_case, tamper) => {
    const s = withPq();
    tamper(s);
    await expect(keys.register(ME, s)).rejects.toThrow(
      new InvalidInputError("The post-quantum key's signature does not verify"),
    );
    await expect(keys.mine(ME)).rejects.toThrow(NotFoundError);
  });

  it("refuses a post-quantum key signed for other keys", async () => {
    const pair = keyPair();
    await expect(
      keys.register(OTHER, { ...pair(OTHER, 1), pq: appPq() }),
    ).rejects.toThrow(
      new InvalidInputError("The post-quantum key's signature does not verify"),
    );
  });

  it.each<[string, Partial<PqSubmission>, RegExp]>([
    ["a short key", { signingPublicKey: new Uint8Array(1951) }, /1952 bytes/],
    [
      "an ML-DSA-65 signature alone",
      { signature: new Uint8Array(3309) },
      /3373 bytes/,
    ],
  ])("refuses %s", async (_case, change, message) => {
    await expect(
      keys.register(ME, { ...classical(), pq: { ...appPq(), ...change } }),
    ).rejects.toThrow(message);
  });

  it("comes with new keys after a reset, the old ones keeping theirs in the history", async () => {
    await keys.register(ME, withPq());
    const pair = keyPair();
    const next = await keys.reset(ME, pair(ME, 2, true), FRESH);
    expect(next.pq?.signingPublicKey).toEqual(pair.pq(ME, 2).signingPublicKey);
    expect((await keys.atVersion(ME, 1))?.pq?.fingerprint).toBe(
      fixture.pq_fingerprint,
    );
  });
});

describe("adding the post-quantum key to keys registered before it", () => {
  beforeEach(() => keys.register(ME, classical()));

  it("adds the app's key to the same version: the classical keys and their fingerprint stay", async () => {
    const before = await keys.mine(ME);
    const after = await keys.addPq(ME, 1, appPq());
    expect(after.pq?.fingerprint).toBe(fixture.pq_fingerprint);
    const mine = await keys.mine(ME);
    expect(mine).toMatchObject({
      keyVersion: 1,
      fingerprint: before.fingerprint,
      usableFrom: before.usableFrom,
      kemPublicKey: before.kemPublicKey,
    });
    expect(mine.pq?.fingerprint).toBe(fixture.pq_fingerprint);
  });

  it("accepts the same key sent again, never another one after it", async () => {
    await keys.addPq(ME, 1, appPq());
    await expect(keys.addPq(ME, 1, appPq())).resolves.toMatchObject({
      pq: { fingerprint: fixture.pq_fingerprint },
    });
    await expect(keys.addPq(ME, 1, anotherPq())).rejects.toThrow(
      new ConflictError("These keys already have their post-quantum key"),
    );
    expect((await keys.mine(ME)).pq?.fingerprint).toBe(fixture.pq_fingerprint);
  });

  it("refuses a key the classical keys did not sign, or did not sign for this version", async () => {
    const changed = appPq();
    changed.signature[3] ^= 1;
    await expect(keys.addPq(ME, 1, changed)).rejects.toThrow(InvalidInputError);
    await expect(keys.addPq(ME, 2, anotherPq(2))).rejects.toThrow(
      new ConflictError("The keys changed meanwhile"),
    );
    expect((await keys.mine(ME)).pq).toBeNull();
  });

  it("refuses an account without keys", async () => {
    await expect(keys.addPq(OTHER, 1, appPq())).rejects.toThrow(NotFoundError);
  });
});

describe("what the keys sign once they have their post-quantum key", () => {
  const appProof = () => ({
    keyVersion: fixture.proof.key_version,
    day: fixture.proof.day,
    signature: b64(fixture.proof.signature),
    pqSignature: b64(fixture.proof.pq_signature),
  });

  it("needs both signatures of a key proof", async () => {
    await keys.register(ME, withPq());
    await expect(
      care.prove(ME, { ...appProof(), pqSignature: undefined }),
    ).rejects.toThrow(
      new InvalidInputError(
        "pq_signature is required: the keys have their post-quantum key",
      ),
    );
    const changed = appProof();
    changed.pqSignature[9] ^= 1;
    await expect(care.prove(ME, changed)).rejects.toThrow(
      new InvalidInputError(
        "The proof's post-quantum signature does not verify",
      ),
    );
    expect((await care.mine(ME)).proven_on).toBeNull();
    await care.prove(ME, appProof());
    expect((await care.mine(ME)).proven_on).toBe(fixture.proof.day);
  });

  it("ignores the ML-DSA-65 signature of keys without a post-quantum key", async () => {
    await keys.register(ME, classical());
    const proof = appProof();
    proof.pqSignature[9] ^= 1;
    await care.prove(ME, proof);
    expect((await care.mine(ME)).proven_on).toBe(fixture.proof.day);
  });

  it("needs both signatures of a passkey backup", async () => {
    start(fixture.backup.made_at);
    await keys.register(ME, withPq());
    const appBackup = (): KeyBackupSubmission => ({
      keyVersion: fixture.backup.key_version,
      credentialId: fixture.backup.credential_id,
      synced: fixture.backup.synced,
      madeAt: fixture.backup.made_at,
      box: b64(fixture.backup.box),
      signature: b64(fixture.backup.signature),
      pqSignature: b64(fixture.backup.pq_signature),
    });
    await expect(
      backups.put(ME, { ...appBackup(), pqSignature: undefined }),
    ).rejects.toThrow(/pq_signature is required/);
    const changed = appBackup();
    changed.pqSignature![0] ^= 1;
    await expect(backups.put(ME, changed)).rejects.toThrow(
      new InvalidInputError(
        "The backup's post-quantum signature does not verify",
      ),
    );
    await backups.put(ME, appBackup());
    expect((await care.mine(ME)).passkey_backup?.credential_id).toBe(
      fixture.backup.credential_id,
    );
  });
});
