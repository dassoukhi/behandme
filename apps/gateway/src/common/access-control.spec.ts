import { type Kysely, sql } from "kysely";
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
  UnprocessableError,
} from "@lib/kernel";
import { FakeClock, startTestDatabase, type TestDatabase } from "@lib/testing";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { ContractsFacade } from "../contracts/application/contracts.facade.js";
import { KeyBackupService } from "../keys/application/key-backup.service.js";
import { KeyCareService } from "../keys/application/key-care.service.js";
import { KeyTransferService } from "../keys/application/key-transfer.service.js";
import { ScannedContactService } from "../keys/application/scanned-contact.service.js";
import { KeysService } from "../keys/application/keys.service.js";
import { KEY_QUARANTINE_MS } from "../keys/domain/keys.js";
import { KyselyKeyBackupRepository } from "../keys/infrastructure/kysely-key-backup.repository.js";
import { KyselyKeyTransferRepository } from "../keys/infrastructure/kysely-key-transfer.repository.js";
import { KyselyKeyRepository } from "../keys/infrastructure/kysely-key.repository.js";
import { KyselyKeysUnitOfWork } from "../keys/infrastructure/kysely-keys.unit-of-work.js";
import { UsersKeyHolderDirectory } from "../keys/infrastructure/users-key-holder-directory.js";
import { nodeKeyCryptography } from "../keys/infrastructure/node-key-cryptography.js";
import { keyPair } from "../keys/testing/key-pair.js";
import { InMemoryHandover } from "../handover/testing/in-memory-handover.js";
import { ContactCodeService } from "../users/application/contact-code.service.js";
import { InvitationService } from "../users/application/invitation.service.js";
import type { IdentityProfile } from "../users/application/ports.js";
import { ProfileService } from "../users/application/profile.service.js";
import { TrustService } from "../users/application/trust.service.js";
import { KyselyContactCodeRepository } from "../users/infrastructure/kysely-contact-code.repository.js";
import { KyselyInvitationRepository } from "../users/infrastructure/kysely-invitation.repository.js";
import { KyselyProfileRepository } from "../users/infrastructure/kysely-profile.repository.js";
import { KyselyTrustRepository } from "../users/infrastructure/kysely-trust.repository.js";
import { KyselyUsersUnitOfWork } from "../users/infrastructure/kysely-users.unit-of-work.js";

// The real gateway services: profiles and trust links on the real schema (PGlite, as svc_gateway);
// contracts through the handover client, here an in-memory stand-in (handover's own rules are
// tested in apps/handover).

const OWNER = "user_owner";
const ACCESSOR = "user_accessor";
const VALIDATOR = "user_validator";
const STRANGER = "user_stranger";
const PEOPLE = [OWNER, ACCESSOR, VALIDATOR, STRANGER];

const profile = (id: string) => ({
  id,
  email: `${id}@example.com`,
  phone_number: "+33600000000",
  first_name: id,
  last_name: "Test",
});

let t: TestDatabase;
let pg: Kysely<any>;
let handover: InMemoryHandover;
let contracts: ContractsFacade;
let users: ProfileService;
let trust: TrustService;
let contractId: string;
let keys: KeysService;
// What Clerk would return for each user id (the only trusted source of emails).
let identities: Record<string, IdentityProfile>;

/** `owner` trusts each of `ids`. */
const trusts = (owner: string, ...ids: string[]) =>
  Promise.all(ids.map((id) => new KyselyTrustRepository(pg).add(owner, id)));

beforeAll(async () => {
  t = await startTestDatabase();
  pg = t.db;
}, 60_000);
afterAll(() => t?.close());

beforeEach(async () => {
  await sql`
    reset role;
    delete from public.trusted; delete from public.users;
    delete from core.outbox;
  `.execute(pg);
  for (const p of PEOPLE.map(profile)) {
    await sql`insert into public.users (id, email, phone_number, first_name, last_name)
      values (${p.id}, ${p.email}, ${p.phone_number}, ${p.first_name}, ${p.last_name})`.execute(
      pg,
    );
  }
  // The rights the gateway has in production.
  await sql`set role svc_gateway`.execute(pg);
  // The accessor trusts the owner: the owner may see the accessor's contact details.
  await trusts(ACCESSOR, OWNER);
  await trusts(OWNER, ACCESSOR, VALIDATOR);

  identities = {};
  handover = new InMemoryHandover();
  const unitOfWork = new KyselyUsersUnitOfWork(pg);
  trust = new TrustService(new KyselyTrustRepository(pg), unitOfWork);
  users = new ProfileService(
    new KyselyProfileRepository(pg),
    {
      getProfile: async (id: string) => {
        if (!identities[id]) throw new Error(`unknown identity ${id}`);
        return identities[id];
      },
      deleteUser: async () => true,
    },
    trust,
    unitOfWork,
  );
  keys = new KeysService(
    new KyselyKeyRepository(pg),
    nodeKeyCryptography,
    new FakeClock(),
    trust,
    new KyselyKeysUnitOfWork(pg),
    new UsersKeyHolderDirectory(users, trust),
    KEY_QUARANTINE_MS,
  );
  contracts = new ContractsFacade(
    handover,
    users,
    trust,
    keys,
    new KeyCareService(
      new KyselyKeyRepository(pg),
      nodeKeyCryptography,
      new FakeClock(),
    ),
  );
  contractId = (
    await contracts.create(OWNER, {
      category: "networks",
      description: "desc",
      accessor_id: ACCESSOR,
      validator_ids: [VALIDATOR],
    })
  ).id;
});
afterEach(() => sql`reset role`.execute(pg));

const outboxTypes = async () =>
  (
    await sql<{ type: string }>`select type from core.outbox`.execute(pg)
  ).rows.map((r) => r.type);

describe("contracts: role × action", () => {
  const roles = [
    ["owner", OWNER, { read: true, write: true }],
    ["accessor", ACCESSOR, { read: true, write: false }],
    ["validator", VALIDATOR, { read: true, write: false }],
    ["stranger", STRANGER, { read: false, write: false }],
  ] as const;

  describe.each(roles)("%s", (role, me, can) => {
    it(`${can.read ? "sees" : "does not see"} the contract, with their role`, async () => {
      const list = await contracts.list(me);
      expect(list.map((c) => [c.id, c.my_role])).toEqual(
        can.read ? [[contractId, role]] : [],
      );
      const read = contracts.get(me, contractId);
      if (can.read)
        await expect(read).resolves.toMatchObject({ my_role: role });
      else await expect(read).rejects.toThrow(NotFoundError);
    });

    it(`${can.write ? "can" : "cannot"} change or delete it`, async () => {
      const update = contracts.update(me, contractId, { description: "x" });
      if (can.write) {
        await expect(update).resolves.toMatchObject({ description: "x" });
        await contracts.remove(me, contractId);
      } else {
        await expect(update).rejects.toThrow(NotFoundError);
        await expect(contracts.remove(me, contractId)).rejects.toThrow(
          NotFoundError,
        );
      }
    });

    it(`${can.read ? "reads" : "cannot read"} the audit log`, async () => {
      const read = contracts.events(me, contractId);
      if (can.read) await expect(read).resolves.toEqual([]);
      else await expect(read).rejects.toThrow(NotFoundError);
    });
  });

  it("calls handover for the caller only", async () => {
    await contracts.list(VALIDATOR);
    expect(handover.calls.at(-1)).toMatchObject({
      method: "list",
      userId: VALIDATOR,
    });
  });

  it("lists every participant's profile, with the same visibility rule as one contract", async () => {
    const [asOwner] = await contracts.list(OWNER);
    expect(asOwner.validators_list.map((p) => p.id)).toEqual([VALIDATOR]);
    // The validator does not trust the owner: their e-mail stays hidden in the list too.
    expect(asOwner.validators_list[0]).not.toHaveProperty("email");
    const [asValidator] = await contracts.list(VALIDATOR);
    expect(asValidator.validators_list[0].email).toBe(
      `${VALIDATOR}@example.com`,
    );
  });

  it("applies the profile visibility rule to the participants", async () => {
    const asOwner = await contracts.get(OWNER, contractId);
    // The accessor trusts the owner; the validator does not.
    expect(asOwner.accessor?.email).toBe(`${ACCESSOR}@example.com`);
    expect(asOwner.validators_list[0]).not.toHaveProperty("email");

    const asValidator = await contracts.get(VALIDATOR, contractId);
    // The owner trusts every participant, so they all see the owner's details…
    expect(asValidator.owner?.email).toBe(`${OWNER}@example.com`);
    // …but not each other's, unless they trust each other.
    expect(asValidator.accessor).not.toHaveProperty("email");
    expect(asValidator.validators_list[0].email).toBe(
      `${VALIDATOR}@example.com`,
    );
  });

  describe("creation", () => {
    const body = {
      category: "devices" as const,
      accessor_id: OWNER,
      validator_ids: [VALIDATOR],
    };

    it("creates the contract for the caller once its participants are trusted", async () => {
      await trusts(STRANGER, OWNER, VALIDATOR);
      const created = await contracts.create(STRANGER, body);
      expect(created).toMatchObject({ owner_id: STRANGER, my_role: "owner" });
      expect(created.validators_list.map((p) => p.id)).toEqual([VALIDATOR]);
    });

    it("rejects participants the caller does not trust, without calling handover", async () => {
      await trusts(STRANGER, OWNER); // the validator is not trusted
      const before = handover.contracts.length;
      await expect(contracts.create(STRANGER, body)).rejects.toThrow(
        new InvalidInputError(
          "Accessor and validators must be people you trust",
        ),
      );
      expect(handover.contracts).toHaveLength(before);
    });

    it("leaves the caller-as-participant rule to handover", async () => {
      await trusts(STRANGER, OWNER, VALIDATOR);
      await expect(
        contracts.create(STRANGER, { ...body, accessor_id: STRANGER }),
      ).rejects.toThrow(/own contract/);
    });
  });
});

describe("users: profile visibility", () => {
  it("returns contact details to users the profile owner trusts", async () => {
    // ACCESSOR trusts OWNER
    expect((await users.findOne(OWNER, ACCESSOR)).email).toBe(
      `${ACCESSOR}@example.com`,
    );
  });

  it("hides contact details from everyone else", async () => {
    const seen = await users.findOne(STRANGER, ACCESSOR);
    expect(seen).not.toHaveProperty("email");
    expect(seen).not.toHaveProperty("phone_number");
    expect(seen.first_name).toBe(ACCESSOR);
  });

  it("only updates the caller's own profile", async () => {
    await users.updateMe(STRANGER, { phone_number: "+33700000000" });
    expect((await users.findMe(STRANGER)).phone_number).toBe("+33700000000");
    expect((await users.findMe(OWNER)).phone_number).toBe("+33600000000");
  });

  it("only deletes the caller's own profile, and tells the other services", async () => {
    await users.removeMe(STRANGER, [1, -1]);
    await expect(users.findMe(STRANGER)).rejects.toBeInstanceOf(NotFoundError);
    expect((await users.findMe(OWNER)).id).toBe(OWNER);
    expect(await outboxTypes()).toEqual(["user.deleted"]);
  });

  describe("profile provisioning", () => {
    const NEW_USER = "user_newcomer";
    const identity = (
      email: string | null,
      email_verified = true,
    ): IdentityProfile => ({
      email,
      email_verified,
      first_name: "Nina",
      last_name: "Nouvelle",
      avatar_url: "https://img.clerk.com/a.png",
    });
    const profileEvents = async () =>
      (
        await sql<{
          envelope: { payload: unknown };
        }>`select envelope from core.outbox where type = 'user.profile_changed' order by id`.execute(
          pg,
        )
      ).rows.map((r) => r.envelope.payload);

    it("creates the profile with the email verified by Clerk", async () => {
      identities[NEW_USER] = identity("nina@example.com");
      const { profile, created } = await users.ensureMe(NEW_USER);
      expect(created).toBe(true);
      expect(profile).toMatchObject({
        id: NEW_USER,
        email: "nina@example.com",
      });
    });

    it("is idempotent and resyncs the email from Clerk", async () => {
      identities[NEW_USER] = identity("nina@example.com");
      await users.ensureMe(NEW_USER);
      identities[NEW_USER] = identity("nina.new@example.com");
      const { profile, created } = await users.ensureMe(NEW_USER, {
        first_name: "Nina-Rose",
      });
      expect(created).toBe(false);
      expect(profile).toMatchObject({
        email: "nina.new@example.com",
        first_name: "Nina-Rose",
      });
      const { rows } =
        await sql`select 1 from public.users where id = ${NEW_USER}`.execute(
          pg,
        );
      expect(rows).toHaveLength(1);
    });

    it("tells the notifier the address and name at each sync, with the profile write", async () => {
      identities[NEW_USER] = identity("nina@example.com");
      await users.ensureMe(NEW_USER);
      identities[NEW_USER] = identity("nina.new@example.com");
      await users.ensureMe(NEW_USER);
      expect(await profileEvents()).toEqual([
        {
          userId: NEW_USER,
          email: "nina@example.com",
          firstName: "Nina",
          lastName: "Nouvelle",
        },
        {
          userId: NEW_USER,
          email: "nina.new@example.com",
          firstName: "Nina",
          lastName: "Nouvelle",
        },
      ]);
    });

    it("gives the notifier the address once Clerk has verified it", async () => {
      identities[NEW_USER] = identity("nina@example.com", false);
      await users.ensureMe(NEW_USER);
      identities[NEW_USER] = identity("nina@example.com", true);
      await users.ensureMe(NEW_USER);
      expect((await profileEvents()).map((p: any) => p.email)).toEqual([
        null,
        "nina@example.com",
      ]);
    });

    it("gives the notifier no address the provider has not verified", async () => {
      identities[NEW_USER] = identity("nina@example.com", false);
      await users.ensureMe(NEW_USER);
      expect(await profileEvents()).toEqual([
        {
          userId: NEW_USER,
          email: null,
          firstName: "Nina",
          lastName: "Nouvelle",
        },
      ]);
    });

    it("refuses an account without a verified email", async () => {
      identities[NEW_USER] = identity(null);
      await expect(users.ensureMe(NEW_USER)).rejects.toBeInstanceOf(
        UnprocessableError,
      );
      await expect(users.findMe(NEW_USER)).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });
});

describe("trust links: only the caller's own", () => {
  it("only trusts on behalf of the caller, and tells the person added", async () => {
    // The owner trusts the stranger first: the stranger may add them back.
    await trusts(OWNER, STRANGER);
    const link = await trust.add(STRANGER, OWNER);
    expect(link.owner_id).toBe(STRANGER);
    expect(await outboxTypes()).toEqual(["trust.added"]);
  });

  it("adds no one without a proof: they trust the caller, or showed them a valid contact code", async () => {
    // VALIDATOR trusts no one: neither the owner nor a stranger may add them on their id alone.
    await expect(trust.add(STRANGER, VALIDATOR)).rejects.toThrow(NotFoundError);
    const code = await new ContactCodeService(
      new KyselyContactCodeRepository(pg),
      new FakeClock(new Date()),
    ).issue(VALIDATOR);
    await trust.add(STRANGER, VALIDATOR, code.token);
    expect(await trust.trustedIds(STRANGER)).toEqual(new Set([VALIDATOR]));
  });

  it("removes the caller's own link only (404 for someone else's)", async () => {
    // ACCESSOR trusts OWNER; the owner and a stranger cannot remove that link.
    await expect(trust.remove(OWNER, OWNER)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(trust.remove(STRANGER, OWNER)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(await trust.trustedIds(ACCESSOR)).toEqual(new Set([OWNER]));

    await trust.remove(ACCESSOR, OWNER);
    expect(await trust.trustedIds(ACCESSOR)).toEqual(new Set());
  });

  it("lists who trusts the caller, with their contact details", async () => {
    const asOwner = await trust.listTrustedBy(OWNER);
    expect(asOwner.map((p) => p.id)).toEqual([ACCESSOR]);
    expect(asOwner[0].email).toBe(`${ACCESSOR}@example.com`);
    expect(await trust.listTrustedBy(STRANGER)).toEqual([]);
  });

  it("lists who the caller trusts, hiding contact details of those who do not trust back", async () => {
    const listed = await trust.listTrusted(OWNER);
    expect(listed.map((p) => p.id).sort()).toEqual([ACCESSOR, VALIDATOR]);
    expect(listed.find((p) => p.id === ACCESSOR)?.email).toBe(
      `${ACCESSOR}@example.com`,
    );
    expect(listed.find((p) => p.id === VALIDATOR)).not.toHaveProperty("email");
  });
});

describe("public keys: who may read them", () => {
  it("shows a user's keys to them and to people linked by trust, not to strangers", async () => {
    await sql`reset role`.execute(pg);
    await sql`insert into core.user_keys (user_id, key_version, kem_public_key, signing_public_key, fingerprint, signature, usable_from)
      values (${ACCESSOR}, 1, ${new Uint8Array(1216)}, ${new Uint8Array(32)}, ${"0".repeat(64)}, ${new Uint8Array(64)}, now())`.execute(
      pg,
    );
    await sql`set role svc_gateway`.execute(pg);
    // ACCESSOR trusts OWNER, and OWNER trusts ACCESSOR: both ways linked; STRANGER is not.
    for (const [viewer, sees] of [
      [ACCESSOR, true],
      [OWNER, true],
      [STRANGER, false],
    ] as const) {
      const visible = await keys.visible(viewer, [ACCESSOR]);
      expect(visible.map((k) => k.userId)).toEqual(sees ? [ACCESSOR] : []);
    }
  });
});

describe("key transfers: the account's own only", () => {
  it("lets no one else read, fill or take a user's transfer, not even the people linked to them", async () => {
    await withKeys(OWNER);
    const transfers = new KeyTransferService(
      new KyselyKeyTransferRepository(pg),
      new KyselyKeysUnitOfWork(pg),
      new FakeClock(),
    );
    const { id } = await transfers.open(OWNER, new Uint8Array(1216), [1, -1]);
    const wrap = new Uint8Array(1170).fill(1);
    const others = [ACCESSOR, VALIDATOR, STRANGER];
    for (const other of others) {
      await expect(transfers.find(other, id)).rejects.toThrow(NotFoundError);
      await expect(transfers.deposit(other, id, 1, wrap)).rejects.toThrow(
        NotFoundError,
      );
    }
    await transfers.deposit(OWNER, id, 1, wrap);
    for (const other of others) {
      await expect(transfers.take(other, id)).rejects.toThrow(NotFoundError);
    }
    expect(await transfers.take(OWNER, id)).toMatchObject({ key_version: 1 });
  });
});

describe("invitations: the inviter's own, used once by someone else", () => {
  const invitations = () =>
    new InvitationService(
      new KyselyInvitationRepository(pg),
      users,
      new KyselyUsersUnitOfWork(pg),
      new FakeClock(new Date()),
    );

  it("lets only the inviter list or cancel their invitations", async () => {
    const service = invitations();
    const { invitation } = await service.create(OWNER);
    for (const other of [ACCESSOR, VALIDATOR, STRANGER]) {
      expect(await service.pending(other)).toEqual([]);
      await expect(service.cancel(other, invitation.id)).rejects.toThrow(
        NotFoundError,
      );
    }
    expect((await service.pending(OWNER)).map((i) => i.id)).toEqual([
      invitation.id,
    ]);
  });

  it("links the inviter to whoever accepts, and the caller to no one but the inviter", async () => {
    const service = invitations();
    const { token } = await service.create(VALIDATOR);
    await service.accept(STRANGER, token, true);
    expect(await trust.trustedIds(VALIDATOR)).toEqual(new Set([STRANGER]));
    expect(await trust.trustedIds(STRANGER)).toEqual(new Set([VALIDATOR]));
    expect(await outboxTypes()).toEqual(["invitation.accepted"]);
    await expect(service.accept(ACCESSOR, token, true)).rejects.toThrow(
      NotFoundError,
    );
  });

  it("shows the holder of a link the inviter without their contact details", async () => {
    const service = invitations();
    const { token } = await service.create(VALIDATOR);
    const { inviter } = await service.preview(STRANGER, token);
    expect(inviter.id).toBe(VALIDATOR);
    expect(inviter).not.toHaveProperty("email");
    expect(inviter).not.toHaveProperty("phone_number");
  });
});

describe("contact codes: their owner's profile and keys, to whoever holds the code", () => {
  it("resolves only a code the owner made, without their contact details", async () => {
    await withKeys(VALIDATOR);
    const codes = new ScannedContactService(
      new ContactCodeService(
        new KyselyContactCodeRepository(pg),
        new FakeClock(new Date()),
      ),
      new KyselyKeyRepository(pg),
      users,
    );
    await expect(codes.issue(STRANGER)).rejects.toThrow(NotFoundError);
    const { token } = await codes.issue(VALIDATOR);
    const resolved = await codes.resolve(STRANGER, token);
    expect(resolved.user.id).toBe(VALIDATOR);
    expect(resolved.user).not.toHaveProperty("email");
    expect(resolved.keys.userId).toBe(VALIDATOR);
    // Resolving links no one: the scanner adds the owner afterwards, if they choose to.
    expect(await trust.trustedIds(STRANGER)).toEqual(new Set());
  });
});

describe("key backups: the account's own only", () => {
  it("lets no one else take, replace or delete a user's backup, not even the people linked to them", async () => {
    const pair = keyPair();
    await keys.register(OWNER, pair(OWNER, 1));
    await withKeys(ACCESSOR, VALIDATOR, STRANGER);
    const clock = new FakeClock();
    const backups = new KeyBackupService(
      new KyselyKeyBackupRepository(pg),
      nodeKeyCryptography,
      new KyselyKeysUnitOfWork(pg),
      clock,
    );
    const credentialId = "Y3JlZGVudGlhbC1vZi10aGUtcGFzc2tleQ";
    const ownerBackup = () =>
      pair.backUp(OWNER, 1, {
        credentialId,
        box: new Uint8Array(62).fill(1),
        madeAt: clock.now().toISOString(),
      });
    await backups.put(OWNER, ownerBackup());
    for (const other of [ACCESSOR, VALIDATOR, STRANGER]) {
      await expect(backups.open(other, credentialId, [1, -1])).rejects.toThrow(
        NotFoundError,
      );
      await expect(backups.remove(other, [1, -1])).rejects.toThrow(
        NotFoundError,
      );
      // The owner's signed backup, sent as someone else's, is checked against that person's keys.
      await expect(backups.put(other, ownerBackup())).rejects.toThrow(
        InvalidInputError,
      );
    }
    expect(await backups.open(OWNER, credentialId, [1, -1])).toMatchObject({
      key_version: 1,
      credential_id: credentialId,
    });
  });
});

describe("post-quantum keys: added by the account's own keys only", () => {
  it("lets no one else give a user's keys a post-quantum key, not even the people linked to them", async () => {
    const pair = keyPair();
    await keys.register(OWNER, pair(OWNER, 1));
    await withKeys(ACCESSOR, VALIDATOR, STRANGER);
    // The owner's signed key, sent as someone else's, is checked against that person's keys.
    for (const other of [ACCESSOR, VALIDATOR, STRANGER]) {
      await expect(keys.addPq(other, 1, pair.pq(OWNER, 1))).rejects.toThrow(
        InvalidInputError,
      );
      expect((await keys.mine(other)).pq).toBeNull();
    }
    expect((await keys.addPq(OWNER, 1, pair.pq(OWNER, 1))).pq).not.toBeNull();
  });
});

/** Registers placeholder keys for these users, as if they had activated them in the app. */
async function withKeys(...ids: string[]) {
  await sql`reset role`.execute(pg);
  for (const id of ids) {
    await sql`insert into core.user_keys (user_id, key_version, kem_public_key, signing_public_key, fingerprint, signature, usable_from)
      values (${id}, 1, ${new Uint8Array(1216)}, ${new Uint8Array(32).fill(id.length)}, ${"a".repeat(64)}, ${new Uint8Array(64)}, now())`.execute(
      pg,
    );
  }
  await sql`set role svc_gateway`.execute(pg);
}

describe("sealing: who may, with whose keys", () => {
  const sealing = (accessor = ACCESSOR) => ({
    expected_version: 1,
    accessor_id: accessor,
    validator_ids: [VALIDATOR],
    envelope: "AQ==",
    owner_wrap: "AQ==",
    shares: [{ user_id: VALIDATOR, index: 1, key_version: 1, wrap: "AQ==" }],
    manifest: {},
    manifest_signature: "AA==",
  });

  it("passes handover the registered keys of the owner and every participant, from the database", async () => {
    await withKeys(OWNER, ACCESSOR, VALIDATOR);
    await contracts.seal(OWNER, contractId, sealing());
    expect(handover.sealedWith?.keys.map((k) => k.user_id).sort()).toEqual(
      [ACCESSOR, OWNER, VALIDATOR].sort(),
    );
    expect(handover.sealedWith?.keys[0]).toMatchObject({
      key_version: 1,
      fingerprint: "a".repeat(64),
    });
  });

  it("refuses while someone has not activated their keys, naming them", async () => {
    await withKeys(OWNER, ACCESSOR);
    await expect(contracts.seal(OWNER, contractId, sealing())).rejects.toThrow(
      `missing: ${VALIDATOR}`,
    );
    expect(handover.sealedWith).toBeNull();
  });

  it("refuses participants the owner does not trust", async () => {
    await withKeys(OWNER, ACCESSOR, VALIDATOR, STRANGER);
    await expect(
      contracts.seal(OWNER, contractId, sealing(STRANGER)),
    ).rejects.toThrow(InvalidInputError);
  });

  it.each([ACCESSOR, VALIDATOR, STRANGER])(
    "is not possible for %s",
    async (who) => {
      await withKeys(OWNER, ACCESSOR, VALIDATOR);
      await trusts(who, ACCESSOR, VALIDATOR);
      await expect(
        contracts.seal(who, contractId, sealing()),
      ).rejects.toThrow();
      expect(handover.sealedWith).toBeNull();
    },
  );

  describe("the post-quantum key about to be added", () => {
    const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    const body = { sealed_version: 1, pq_signature: "AA==" };
    /** `who` registers keys made here; what they send for the post-quantum key they are about to add. */
    async function aboutToAddPq(who: string) {
      const pair = keyPair();
      await keys.register(who, pair(who, 1));
      const pq = pair.pq(who, 1);
      return {
        pq_signing_public_key: b64(pq.signingPublicKey),
        pq_key_signature: b64(pq.signature),
      };
    }

    it("seals with it: handover checks the manifest's ML-DSA-65 signature with it", async () => {
      const pending = await aboutToAddPq(OWNER);
      await withKeys(ACCESSOR, VALIDATOR);
      await contracts.seal(OWNER, contractId, { ...sealing(), ...pending });
      const owner = handover.sealedWith?.keys.find((k) => k.user_id === OWNER);
      expect(owner?.pq_signing_public_key).toBe(pending.pq_signing_public_key);
      expect(handover.sealedWith?.sealing).not.toHaveProperty(
        "pq_signing_public_key",
      );
    });

    it("refuses one its current keys did not sign, before handover sees anything", async () => {
      const pending = await aboutToAddPq(OWNER);
      await withKeys(ACCESSOR, VALIDATOR);
      const forged = Buffer.from(pending.pq_key_signature, "base64");
      forged[0] ^= 1;
      const changed = {
        ...pending,
        pq_key_signature: forged.toString("base64"),
      };
      await expect(
        contracts.seal(OWNER, contractId, { ...sealing(), ...changed }),
      ).rejects.toThrow(InvalidInputError);
      expect(handover.sealedWith).toBeNull();
    });

    it("is added only once every envelope sealed with these keys is countersigned with it", async () => {
      const pending = await aboutToAddPq(OWNER);
      await withKeys(ACCESSOR, VALIDATOR);
      await contracts.seal(OWNER, contractId, sealing());
      await expect(contracts.addPqKey(OWNER, 1, pending)).rejects.toThrow(
        ConflictError,
      );
      expect((await keys.mine(OWNER)).pq).toBeNull();
      await contracts.countersign(OWNER, contractId, { ...body, ...pending });
      expect(handover.countersignedWith?.ownerKey).toMatchObject({
        user_id: OWNER,
        pq_signing_public_key: pending.pq_signing_public_key,
      });
      expect((await contracts.addPqKey(OWNER, 1, pending)).pq).not.toBeNull();
    });

    it("countersigns only before the key is registered, and only with it", async () => {
      const pending = await aboutToAddPq(OWNER);
      await withKeys(ACCESSOR, VALIDATOR);
      await contracts.seal(OWNER, contractId, sealing());
      await expect(
        contracts.countersign(OWNER, contractId, body),
      ).rejects.toThrow(InvalidInputError);
      await contracts.countersign(OWNER, contractId, { ...body, ...pending });
      await contracts.addPqKey(OWNER, 1, pending);
      handover.countersignedWith = null;
      await expect(
        contracts.countersign(OWNER, contractId, { ...body, ...pending }),
      ).rejects.toThrow(ConflictError);
      expect(handover.countersignedWith).toBeNull();
    });

    it.each([ACCESSOR, VALIDATOR, STRANGER])(
      "lets %s countersign nothing of the owner's",
      async (who) => {
        await withKeys(OWNER);
        const pending = await aboutToAddPq(who);
        await withKeys(...[ACCESSOR, VALIDATOR].filter((id) => id !== who));
        await contracts.seal(OWNER, contractId, sealing());
        await expect(
          contracts.countersign(who, contractId, { ...body, ...pending }),
        ).rejects.toThrow(NotFoundError);
        expect(handover.countersignedWith).toBeNull();
      },
    );
  });
});

describe("files: the owner's, then the accessor's once released", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  let fileId: string;

  beforeEach(async () => {
    [{ id: fileId }] = await contracts.reserveFiles(OWNER, contractId, [3]);
    await contracts.putFilePart(OWNER, contractId, fileId, 1, bytes);
  });

  it.each([ACCESSOR, VALIDATOR, STRANGER])(
    "%s can neither add nor change one",
    async (who) => {
      await expect(
        contracts.reserveFiles(who, contractId, [3]),
      ).rejects.toThrow(NotFoundError);
      await expect(
        contracts.putFilePart(who, contractId, fileId, 1, new Uint8Array(3)),
      ).rejects.toThrow(NotFoundError);
      expect(await contracts.filePart(OWNER, contractId, fileId, 1)).toEqual(
        bytes,
      );
    },
  );

  it.each([
    [OWNER, true, true],
    [ACCESSOR, false, true],
    [VALIDATOR, false, false],
    [STRANGER, false, false],
  ])(
    "%s reads one before the release: %s, after: %s",
    async (who, before, after) => {
      for (const [status, can] of [
        ["active", before],
        ["claimed", before],
        ["released", after],
      ] as const) {
        handover.contracts[0].status = status;
        const read = contracts.filePart(who, contractId, fileId, 1);
        if (can) expect(await read).toEqual(bytes);
        else await expect(read).rejects.toThrow(NotFoundError);
      }
    },
  );

  it("tells only the owner how many there are", async () => {
    expect((await contracts.get(OWNER, contractId)).file_count).toBe(0);
    expect((await contracts.get(VALIDATOR, contractId)).file_count).toBeNull();
  });
});

describe("claims and release: who may, with whose keys", () => {
  const sealing = {
    expected_version: 1,
    accessor_id: ACCESSOR,
    validator_ids: [VALIDATOR],
    envelope: "AQ==",
    owner_wrap: "AQ==",
    shares: [{ user_id: VALIDATOR, index: 1, key_version: 1, wrap: "AQ==" }],
    manifest: {},
    manifest_signature: "AA==",
  };
  const stored = () => handover.contracts.find((c) => c.id === contractId)!;

  beforeEach(async () => {
    await withKeys(OWNER, ACCESSOR, VALIDATOR);
    await contracts.seal(OWNER, contractId, sealing);
  });

  it("lets the accessor or a validator claim, never a stranger", async () => {
    await expect(
      contracts.fileClaim(STRANGER, contractId, "death"),
    ).rejects.toThrow(NotFoundError);
    const claimed = await contracts.fileClaim(ACCESSOR, contractId, "death");
    expect(claimed).toMatchObject({ status: "claimed" });
    await expect(
      contracts.cancelClaim(ACCESSOR, contractId, claimed.open_claim!.id),
    ).rejects.toThrow(NotFoundError);
    expect(
      await contracts.cancelClaim(OWNER, contractId, claimed.open_claim!.id),
    ).toMatchObject({ status: "active" });
  });

  it("passes handover the accessor's current keys with an approval, none with a refusal", async () => {
    const claimId = (await contracts.fileClaim(ACCESSOR, contractId, "death"))
      .open_claim!.id;
    await contracts.decide(VALIDATOR, contractId, claimId, {
      approve: true,
      release_wrap: "AQ==",
      accessor_key_version: 1,
    });
    expect(handover.decidedWith?.accessorKey).toMatchObject({
      user_id: ACCESSOR,
      key_version: 1,
      fingerprint: "a".repeat(64),
    });
    await contracts.decide(VALIDATOR, contractId, claimId, { approve: false });
    expect(handover.decidedWith?.accessorKey).toBeNull();
  });

  it("gives everyone the owner's keys that signed, and a validator the accessor's keys", async () => {
    const forValidator = await contracts.sealed(VALIDATOR, contractId);
    expect(forValidator.owner_keys?.user_id).toBe(OWNER);
    expect(forValidator).toHaveProperty("accessor_keys.user_id", ACCESSOR);
    const forAccessor = await contracts.sealed(ACCESSOR, contractId);
    expect(forAccessor.owner_keys?.user_id).toBe(OWNER);
    expect(forAccessor).not.toHaveProperty("accessor_keys");
    await expect(contracts.sealed(STRANGER, contractId)).rejects.toThrow(
      NotFoundError,
    );
  });

  it("counts the validators whose keys are still those the contract was sealed for", async () => {
    stored().sealed_validators = [
      {
        user_id: VALIDATOR,
        key_version: 1,
        fingerprint: "a".repeat(64),
        left: false,
      },
    ];
    expect((await contracts.get(OWNER, contractId)).health).toEqual({
      usable: 1,
      total: 1,
      threshold: 1,
      validators: [{ user_id: VALIDATOR, state: "not_saved" }],
    });
    await sql`reset role`.execute(pg);
    await sql`update core.user_keys set fingerprint = ${"b".repeat(64)} where user_id = ${VALIDATOR}`.execute(
      pg,
    );
    await sql`set role svc_gateway`.execute(pg);
    const [listed] = await contracts.list(OWNER);
    expect(listed.health).toMatchObject({ usable: 0, total: 1 });
    expect(listed).not.toHaveProperty("sealed_validators");
  });

  it("tells only the owner how far each validator can be counted on, a silent phone included", async () => {
    stored().sealed_validators = [
      {
        user_id: VALIDATOR,
        key_version: 1,
        fingerprint: "a".repeat(64),
        left: false,
      },
    ];
    await sql`reset role`.execute(pg);
    await sql`update core.user_keys
      set phrase_checked_at = created_at, phrase_checks = 1, proven_on = created_at
      where user_id = ${VALIDATOR}`.execute(pg);
    await sql`set role svc_gateway`.execute(pg);
    const stateForOwner = async () =>
      (await contracts.get(OWNER, contractId)).health?.validators;
    expect(await stateForOwner()).toEqual([
      { user_id: VALIDATOR, state: "ok" },
    ]);
    for (const other of [ACCESSOR, VALIDATOR]) {
      const { health } = await contracts.get(other, contractId);
      expect(health).toMatchObject({ usable: 1, total: 1 });
      expect(health).not.toHaveProperty("validators");
    }

    // A phone that has said nothing for over a year: the keys match, yet they may be lost.
    await sql`reset role`.execute(pg);
    await sql`update core.user_keys
      set proven_on = '2024-11-01', created_at = '2024-11-01'
      where user_id = ${VALIDATOR}`.execute(pg);
    await sql`set role svc_gateway`.execute(pg);
    expect(await stateForOwner()).toEqual([
      { user_id: VALIDATOR, state: "silent" },
    ]);
    expect((await contracts.get(OWNER, contractId)).health?.usable).toBe(1);
  });

  it("lets the accessor or a validator refuse their role, never the owner or a stranger; the contract is then none of theirs", async () => {
    for (const who of [OWNER, STRANGER]) {
      await expect(contracts.leave(who, contractId)).rejects.toThrow(
        NotFoundError,
      );
    }
    expect(
      (await contracts.get(VALIDATOR, contractId)).allowed_actions,
    ).toEqual(["claim", "leave"]);
    await contracts.leave(VALIDATOR, contractId);
    expect(handover.calls.at(-1)).toMatchObject({
      method: "leave",
      userId: VALIDATOR,
    });
    await expect(contracts.get(VALIDATOR, contractId)).rejects.toThrow(
      NotFoundError,
    );
    expect(await contracts.list(VALIDATOR)).toEqual([]);
    await expect(contracts.leave(VALIDATOR, contractId)).rejects.toThrow(
      NotFoundError,
    );
    // Only the owner is given who left (the log records it for every participant).
    expect((await contracts.get(OWNER, contractId)).departures).toMatchObject([
      { user_id: VALIDATOR, role: "validator", reason: "declined" },
    ]);
    expect((await contracts.get(ACCESSOR, contractId)).departures).toEqual([]);
    expect(await contracts.get(ACCESSOR, contractId)).toHaveProperty(
      "handover_possible",
      true,
    );
  });

  it("counts a validator who left as one who can no longer approve", async () => {
    stored().sealed_validators = [
      {
        user_id: VALIDATOR,
        key_version: 1,
        fingerprint: "a".repeat(64),
        left: false,
      },
    ];
    await contracts.leave(VALIDATOR, contractId);
    expect((await contracts.get(OWNER, contractId)).health).toEqual({
      usable: 0,
      total: 1,
      threshold: 1,
      validators: [{ user_id: VALIDATOR, state: "left" }],
    });
    expect((await contracts.get(ACCESSOR, contractId)).health).toEqual({
      usable: 0,
      total: 1,
      threshold: 1,
    });
  });

  it("hands the release package to the accessor only, with the owner's keys", async () => {
    stored().status = "released";
    const pack = await contracts.release(ACCESSOR, contractId);
    expect(pack.owner_keys?.user_id).toBe(OWNER);
    for (const other of [OWNER, VALIDATOR, STRANGER]) {
      await expect(contracts.release(other, contractId)).rejects.toThrow(
        NotFoundError,
      );
    }
  });
});
