import { type Kysely, sql } from "kysely";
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
import { ClaimsService } from "./application/claims.service.js";
import { HandoverEvents } from "./application/handover-events.js";
import { ContractsService } from "./application/contracts.service.js";
import { SealingService } from "./application/sealing.service.js";
import type { RegisteredKey, SealRequest } from "./domain/sealing.js";
import { KyselyHandoverStores } from "./infrastructure/kysely-handover.stores.js";
import { nodeSealCrypto } from "./infrastructure/node-seal-crypto.js";
import { nodeSha256 } from "./infrastructure/sha256.js";
import release from "./testing/release-v1.json" with { type: "json" };
import fixture from "./testing/seal-v1.json" with { type: "json" };

// Claims and release on the real schema (PGlite), as svc_handover: a contract sealed by the app (seal-v1)
// whose validators v1 and v3 approve with shares the app re-wrapped to the accessor (release-v1).

type Who = "owner" | "accessor" | "v1" | "v2" | "v3";
const P = fixture.participants as Record<
  Who,
  (typeof fixture.participants)["owner"]
>;
const ID = fixture.contract_id;
const OWNER = P.owner.user_id;
const ACCESSOR = P.accessor.user_id;
const [V1, V2, V3] = [P.v1.user_id, P.v2.user_id, P.v3.user_id];
const b = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));
const FILED = new Date("2026-10-16T09:00:00Z");
/** A claim for an incapacity says why. */
const WHY = "Hospitalisée depuis le 3 mars, dans le coma.";
const DAY = 86_400_000;

let t: TestDatabase;
let db: Kysely<any>;
let clock: FakeClock;
let stores: KyselyHandoverStores;
let claims: ClaimsService;
let contracts: ContractsService;

beforeAll(async () => {
  t = await startTestDatabase();
  db = t.db;
}, 60_000);
afterAll(() => t?.close());

const registered = (
  who: Who,
  usableFrom = new Date("2026-10-01T00:00:00Z"),
): RegisteredKey => ({
  keyVersion: P[who].key_version,
  fingerprint: P[who].fingerprint,
  signingPublicKey: b(P[who].signing_public_key),
  pqSigningPublicKey: b(P[who].pq_signing_public_key),
  usableFrom,
});

beforeEach(async () => {
  await sql`reset role`.execute(db);
  await sql`delete from handover.contracts`.execute(db);
  await sql`delete from handover.outbox`.execute(db);
  await sql`insert into handover.contracts (id, owner_id, category, contest_days) values (${ID}::uuid, ${OWNER}, 'networks', 7)`.execute(
    db,
  );
  await sql`insert into handover.participants (contract_id, user_id, role, position) values
    (${ID}::uuid, ${ACCESSOR}, 'accessor', 0),
    (${ID}::uuid, ${V1}, 'validator', 0),
    (${ID}::uuid, ${V2}, 'validator', 1),
    (${ID}::uuid, ${V3}, 'validator', 2)`.execute(db);
  await sql`set role svc_handover`.execute(db);
  clock = new FakeClock(new Date("2026-10-15T12:00:00Z"));
  stores = new KyselyHandoverStores(db);
  claims = new ClaimsService(stores, clock, null);
  contracts = new ContractsService(stores, nodeSha256, clock);
  const s = fixture.sealed;
  const request: SealRequest = {
    expectedVersion: 1,
    accessorId: ACCESSOR,
    validatorIds: [V1, V2, V3],
    envelope: b(s.envelope),
    ownerWrap: b(s.owner_wrap),
    shares: s.shares.map((x) => ({
      userId: x.user_id,
      index: x.index,
      keyVersion: x.key_version,
      wrap: b(x.wrap),
    })),
    manifest: structuredClone(s.manifest),
    manifestSignature: b(s.manifest_signature),
    manifestPqSignature: b(s.manifest_pq_signature),
  };
  const keys = new Map(
    (Object.keys(P) as Who[]).map((who) => [P[who].user_id, registered(who)]),
  );
  await new SealingService(stores, nodeSealCrypto, clock).seal(
    OWNER,
    ID,
    request,
    keys,
  );
  // What the sealing published is the subject of sealing.spec.ts, not of these tests.
  await sql`reset role`.execute(db);
  await sql`delete from handover.outbox`.execute(db);
  await sql`set role svc_handover`.execute(db);
  clock.advance(FILED.getTime() - clock.now().getTime());
});
afterEach(() => sql`reset role`.execute(db));

/** The approval the app made for validator `who` (release-v1.json). */
const approval = (who: "v1" | "v3") => {
  const a = release.approvals.find((x) => x.user_id === P[who].user_id)!;
  return {
    approve: true,
    releaseWrap: b(a.release_wrap),
    accessorKeyVersion: a.accessor_key_version,
  };
};
const approveAs = (who: "v1" | "v3", claimId: string) =>
  claims.decide(
    P[who].user_id,
    ID,
    claimId,
    approval(who),
    registered("accessor"),
  );
const rejectAs = (userId: string, claimId: string) =>
  claims.decide(
    userId,
    ID,
    claimId,
    { approve: false },
    registered("accessor"),
  );
const settle = (claimId: string) =>
  stores.transaction((store) => claims.settle(store, claimId));

/** Events in handover's outbox, oldest first. */
async function outbox() {
  await sql`reset role`.execute(db);
  const { rows } = await sql<{
    type: string;
    envelope: { payload: Record<string, unknown> };
    deliver_at: Date | null;
  }>`select type, envelope, deliver_at from handover.outbox order by id`.execute(
    db,
  );
  await sql`set role svc_handover`.execute(db);
  return rows;
}

async function file(by = ACCESSOR) {
  const record = await claims.file(by, ID, "death");
  return record.open_claim!.id;
}

describe("filing a claim", () => {
  it("claims the contract, alerts through the outbox, and schedules the deadline", async () => {
    const record = await claims.file(ACCESSOR, ID, "death");
    expect(record).toMatchObject({
      status: "claimed",
      allowed_actions: ["withdraw_claim", "leave"],
      open_claim: {
        claimant_id: ACCESSOR,
        status: "open",
        contest_until: "2026-10-23T09:00:00.000Z",
        approvals: 0,
        threshold: 2,
        my_decision: null,
      },
    });
    expect((await contracts.get(OWNER, ID)).allowed_actions).toEqual([
      "revoke",
      "cancel_claim",
    ]);
    expect((await contracts.get(V2, ID)).allowed_actions).toEqual([
      "decide",
      "leave",
    ]);

    const events = await outbox();
    expect(events.map((e) => e.type)).toEqual([
      "claim.filed",
      "claim.reminder_due",
      "claim.deadline_due",
    ]);
    expect(events[1].deliver_at?.toISOString()).toBe(
      "2026-10-22T09:00:00.000Z",
    );
    expect(events[0].envelope.payload).toMatchObject({
      contractId: ID,
      category: "networks",
      ownerId: OWNER,
      claimantId: ACCESSOR,
      validatorIds: [V1, V2, V3],
    });
    expect(events[2].deliver_at?.toISOString()).toBe(
      "2026-10-23T09:00:00.000Z",
    );
    expect((await contracts.events(OWNER, ID)).at(-1)?.type).toBe(
      "claim.filed",
    );
  });

  it("is refused to the owner, on a draft, and while another claim is open", async () => {
    await expect(claims.file(OWNER, ID, "death")).rejects.toThrow(
      NotFoundError,
    );
    await file();
    await expect(claims.file(V1, ID, "death")).rejects.toThrow(ConflictError);
  });
});

describe("the reason of a claim", () => {
  it("is a death, unless the owner consented to a claim for an incapacity", async () => {
    expect((await contracts.get(V1, ID)).claim_reasons).toEqual(["death"]);
    await expect(claims.file(V1, ID, "incapacity", WHY)).rejects.toThrow(
      ConflictError,
    );
    await contracts.update(OWNER, ID, { incapacityAllowed: true });
    const record = await claims.file(V1, ID, "incapacity", WHY);
    expect(record.open_claim).toMatchObject({ reason: "incapacity" });
    expect(
      (await outbox()).find((e) => e.type === "claim.filed")?.envelope.payload,
    ).toMatchObject({ reason: "incapacity", claimantId: V1 });
    expect(
      JSON.parse((await contracts.events(OWNER, ID)).at(-1)!.body),
    ).toMatchObject({ reason: "incapacity" });
  });
});

describe("the owner's consent to a claim for an incapacity", () => {
  const last = async (type: string) =>
    (await outbox()).filter((e) => e.type === type).at(-1)?.envelope.payload;

  it("tells those named when it is given, and lets the owner withdraw it during a claim, which then closes", async () => {
    await contracts.update(OWNER, ID, { incapacityAllowed: true });
    expect(await last("contract.rules_changed")).toEqual({
      contractId: ID,
      category: "networks",
      ownerId: OWNER,
      accessorId: ACCESSOR,
      validatorIds: [V1, V2, V3],
      incapacityAllowed: true,
    });
    await claims.file(V1, ID, "incapacity", WHY);
    const owner = await contracts.get(OWNER, ID);
    expect(owner.status).toBe("claimed");
    expect(owner.allowed_actions).toContain("withdraw_consent");
    expect(owner.allowed_actions).not.toContain("update");

    const after = await contracts.update(OWNER, ID, {
      incapacityAllowed: false,
    });
    expect(after).toMatchObject({
      status: "active",
      incapacity_allowed: false,
      claim_reasons: ["death"],
    });
    expect(await last("claim.closed")).toMatchObject({
      reason: "cancelled",
      closedBy: OWNER,
    });
    expect(await last("contract.rules_changed")).toMatchObject({
      incapacityAllowed: false,
    });
    expect((await contracts.events(OWNER, ID)).at(-1)).toMatchObject({
      type: "consent.incapacity",
      actor_id: OWNER,
    });
  });

  it("keeps a claim for a death when withdrawn, and gives no other edit during a claim", async () => {
    await contracts.update(OWNER, ID, { incapacityAllowed: true });
    await claims.file(V1, ID, "death");
    await expect(
      contracts.update(OWNER, ID, { contestDays: 10 }),
    ).rejects.toThrow(ConflictError);
    await contracts.update(OWNER, ID, { incapacityAllowed: false });
    expect((await contracts.get(OWNER, ID)).status).toBe("claimed");
    // Withdrawing a consent never given changes nothing; nobody else may.
    await contracts.update(OWNER, ID, { incapacityAllowed: false });
    await expect(
      contracts.update(V1, ID, { incapacityAllowed: false }),
    ).rejects.toThrow(NotFoundError);
  });
});

describe("a claim for an incapacity", () => {
  beforeEach(() => contracts.update(OWNER, ID, { incapacityAllowed: true }));

  it("gives the owner twice their delay, at least 30 days, and reminds them halfway, then the day before", async () => {
    const record = await claims.file(V1, ID, "incapacity", WHY);
    // 7 days chosen: twice that is 14, below the 30-day floor.
    expect(record.open_claim?.contest_until).toBe(
      new Date(FILED.getTime() + 30 * DAY).toISOString(),
    );
    const due = (await outbox())
      .filter((e) => e.type === "claim.reminder_due")
      .map((e) => e.deliver_at?.toISOString())
      .sort();
    expect(due).toEqual([
      new Date(FILED.getTime() + 15 * DAY).toISOString(),
      new Date(FILED.getTime() + 29 * DAY).toISOString(),
    ]);
    const claimId = record.open_claim!.id;
    const reminders = async () =>
      (await outbox())
        .filter((e) => e.type === "claim.reminder")
        .map((e) => e.envelope.payload.last);
    clock.advance(15 * DAY);
    await stores.transaction((store) => claims.remind(store, claimId));
    clock.advance(14 * DAY);
    await stores.transaction((store) => claims.remind(store, claimId));
    expect(await reminders()).toEqual([false, true]);
  });

  it("shows the claimant's statement to the participants, and forgets it once the claim ends", async () => {
    const claimId = (await claims.file(V1, ID, "incapacity", WHY)).open_claim!
      .id;
    for (const who of [OWNER, ACCESSOR, V2]) {
      expect((await contracts.get(who, ID)).open_claim?.statement).toBe(WHY);
    }
    // Neither the log nor the events hold it.
    expect(JSON.stringify(await contracts.events(OWNER, ID))).not.toContain(
      "coma",
    );
    expect(JSON.stringify(await outbox())).not.toContain("coma");
    await claims.cancel(OWNER, ID, claimId);
    await sql`reset role`.execute(db);
    const { rows } = await sql<{
      statement: string | null;
    }>`select statement from handover.claims where id = ${claimId}::uuid`.execute(
      db,
    );
    await sql`set role svc_handover`.execute(db);
    expect(rows).toEqual([{ statement: null }]);
  });

  it("is refused without a statement, and a claim for a death takes none", async () => {
    await expect(claims.file(V1, ID, "incapacity")).rejects.toThrow(
      InvalidInputError,
    );
    await expect(claims.file(V1, ID, "death", WHY)).rejects.toThrow(
      InvalidInputError,
    );
    expect((await contracts.get(OWNER, ID)).status).toBe("active");
  });
});

describe("release", () => {
  it("waits for the contest window with two approvals, then gives the accessor the re-wrapped shares", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    const record = await approveAs("v3", claimId);
    expect(record).toMatchObject({
      status: "claimed",
      open_claim: { approvals: 2, my_decision: "approve" },
    });
    expect((await outbox()).map((e) => e.type)).toContain(
      "claim.quorum_reached",
    );
    await expect(claims.releasePackage(ACCESSOR, ID)).rejects.toThrow(
      ConflictError,
    );

    expect(await settle(claimId)).toBe("wait");
    clock.advance(7 * DAY);
    expect(await settle(claimId)).toBe("release");

    expect(await contracts.get(ACCESSOR, ID)).toMatchObject({
      status: "released",
      allowed_actions: ["open"],
      open_claim: null,
    });
    const pack = await claims.releasePackage(ACCESSOR, ID);
    expect(pack).toMatchObject({
      sealed_version: 1,
      claim_id: claimId,
      envelope: fixture.sealed.envelope,
      manifest_signature: fixture.sealed.manifest_signature,
    });
    expect(pack.shares).toEqual(
      release.approvals.map((a) => ({
        index: a.index,
        key_version: 1,
        wrap: a.release_wrap,
      })),
    );
    for (const other of [OWNER, V1]) {
      await expect(claims.releasePackage(other, ID)).rejects.toThrow(
        NotFoundError,
      );
    }
    const types = (await outbox()).map((e) => e.type);
    expect(types.at(-1)).toBe("contract.released");
    expect((await contracts.events(OWNER, ID)).at(-1)?.type).toBe(
      "contract.released",
    );
  });

  it("releases at once when the quorum comes after the contest window", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    clock.advance(8 * DAY);
    expect((await approveAs("v3", claimId)).status).toBe("released");
  });

  it("is caught up by the hourly tick when the deadline message went missing, and expires unanswered claims", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    clock.advance(61 * DAY);
    const result = await stores.transaction((store) => claims.settleDue(store));
    expect(result).toEqual({ released: 0, expired: 1 });
    expect((await contracts.get(OWNER, ID)).status).toBe("active");
    expect(await settle(claimId)).toBe("closed");
  });
});

describe("reminder", () => {
  it("names the validators who have not decided, the claimant aside, and whether the quorum is there", async () => {
    const claimId = await file(V1);
    await approveAs("v3", claimId);
    expect(
      await stores.transaction((store) => claims.remind(store, claimId)),
    ).toBe(true);
    const reminder = (await outbox()).find((e) => e.type === "claim.reminder");
    expect(reminder?.envelope.payload).toMatchObject({
      ownerId: OWNER,
      pendingValidatorIds: [V2],
      quorum: false,
    });
  });

  it("says nothing once the claim is closed", async () => {
    const claimId = await file();
    await claims.withdraw(ACCESSOR, ID, claimId);
    expect(
      await stores.transaction((store) => claims.remind(store, claimId)),
    ).toBe(false);
  });
});

describe("ending a claim without release", () => {
  async function wrapsLeft() {
    await sql`reset role`.execute(db);
    const { rows } =
      await sql`select 1 from handover.decisions where release_wrap is not null`.execute(
        db,
      );
    await sql`set role svc_handover`.execute(db);
    return rows.length;
  }

  it("closes when k approvals are out of reach, and erases the shares already re-wrapped", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    expect(await wrapsLeft()).toBe(1);
    await rejectAs(V2, claimId);
    const record = await rejectAs(V3, claimId);
    expect(record).toMatchObject({ status: "active", open_claim: null });
    expect(await wrapsLeft()).toBe(0);
    const closed = (await outbox()).find((e) => e.type === "claim.closed");
    expect(closed?.envelope.payload).toMatchObject({
      reason: "rejected",
      closedBy: null,
    });
  });

  it('lets the owner cancel ("I\'m here"), then makes the claimant wait 72 hours', async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    expect(await claims.cancel(OWNER, ID, claimId)).toMatchObject({
      status: "active",
    });
    expect(await wrapsLeft()).toBe(0);
    const accessorView = await contracts.get(ACCESSOR, ID);
    expect(accessorView.allowed_actions).toEqual(["leave"]);
    expect(accessorView.claim_cooldown_until).toBe("2026-10-19T09:00:00.000Z");
    await expect(claims.file(ACCESSOR, ID, "death")).rejects.toThrow(
      ConflictError,
    );
    // Another participant may claim at once; the claimant after 72 hours.
    expect((await claims.file(V2, ID, "death")).status).toBe("claimed");
  });

  it("lets only the claimant withdraw", async () => {
    const claimId = await file(V1);
    await expect(claims.withdraw(ACCESSOR, ID, claimId)).rejects.toThrow(
      ConflictError,
    );
    expect((await claims.withdraw(V1, ID, claimId)).status).toBe("active");
    // Withdrawing is not a refusal by the owner: no waiting.
    expect((await claims.file(V1, ID, "death")).status).toBe("claimed");
  });

  it("ends with the contract when the owner revokes it", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    await claimsRevoke();
    expect(await wrapsLeft()).toBe(0);
    const closed = (await outbox()).find((e) => e.type === "claim.closed");
    expect(closed?.envelope.payload).toMatchObject({
      reason: "revoked",
      closedBy: OWNER,
    });
  });
});

async function claimsRevoke() {
  const version = (await contracts.get(OWNER, ID)).version;
  await new SealingService(stores, nodeSealCrypto, clock).revoke(
    OWNER,
    ID,
    version,
  );
}

describe("decisions", () => {
  it("are taken once, by validators only", async () => {
    const claimId = await file();
    await rejectAs(V2, claimId);
    await expect(rejectAs(V2, claimId)).rejects.toThrow(ConflictError);
    for (const other of [OWNER, ACCESSOR]) {
      await expect(rejectAs(other, claimId)).rejects.toThrow(NotFoundError);
    }
    await expect(rejectAs("user_stranger", claimId)).rejects.toThrow(
      NotFoundError,
    );
  });

  it("refuse an approval without its re-wrapped share, or wrapped to the accessor's old keys", async () => {
    const claimId = await file();
    await expect(
      claims.decide(V1, ID, claimId, { approve: true }, registered("accessor")),
    ).rejects.toThrow(InvalidInputError);
    await expect(
      claims.decide(V1, ID, claimId, approval("v1"), {
        ...registered("accessor"),
        keyVersion: 2,
      }),
    ).rejects.toThrow(ConflictError);
    expect((await contracts.get(V1, ID)).allowed_actions).toEqual([
      "decide",
      "leave",
    ]);
  });

  it("are refused on a claim that is no longer open", async () => {
    const claimId = await file();
    await claims.cancel(OWNER, ID, claimId);
    await expect(rejectAs(V2, claimId)).rejects.toThrow(ConflictError);
  });
});

describe("a role refused", () => {
  const leave = (userId: string) => contracts.leave(userId, ID);
  const last = async (type: string) =>
    (await outbox()).filter((e) => e.type === type).at(-1)?.envelope.payload;

  it("takes the contract away from whoever refused, and tells the owner who", async () => {
    const before = (await contracts.get(OWNER, ID)).version;
    await leave(V2);
    await expect(contracts.get(V2, ID)).rejects.toThrow(NotFoundError);
    expect(await contracts.list(V2)).toEqual([]);
    const owner = await contracts.get(OWNER, ID);
    expect(owner.version).toBe(before + 1);
    // 2 of the 3 validators remain: the threshold is still within reach.
    expect(owner.handover_possible).toBe(true);
    expect(owner.departures).toEqual([
      {
        user_id: V2,
        role: "validator",
        reason: "declined",
        left_at: FILED.toISOString(),
      },
    ]);
    expect(owner.sealed_validators.map((v) => [v.user_id, v.left])).toEqual([
      [V1, false],
      [V2, true],
      [V3, false],
    ]);
    // The others need not know who left, nor why.
    expect((await contracts.get(V1, ID)).departures).toEqual([]);
    expect(await last("participant.left")).toEqual({
      contractId: ID,
      category: "networks",
      ownerId: OWNER,
      participantId: V2,
      role: "validator",
      reason: "declined",
    });
    expect((await contracts.events(OWNER, ID)).at(-1)).toMatchObject({
      type: "participant.left",
      actor_id: V2,
      body: JSON.stringify({ reason: "declined", role: "validator" }),
    });
  });

  it("is refused to the owner, to someone who already left, and once released", async () => {
    await expect(leave(OWNER)).rejects.toThrow(NotFoundError);
    await leave(V2);
    await expect(leave(V2)).rejects.toThrow(NotFoundError);
    const claimId = await file();
    await approveAs("v1", claimId);
    await approveAs("v3", claimId);
    clock.advance(7 * DAY);
    await settle(claimId);
    await expect(leave(ACCESSOR)).rejects.toThrow(ConflictError);
  });

  it("keeps a claim the others can still approve, and tells the one who refused nothing more", async () => {
    const claimId = await file();
    await leave(V2);
    expect((await contracts.get(ACCESSOR, ID)).status).toBe("claimed");
    await stores.transaction((store) => claims.remind(store, claimId));
    expect(await last("claim.reminder")).toMatchObject({
      pendingValidatorIds: [V1, V3],
    });
    await approveAs("v1", claimId);
    await approveAs("v3", claimId);
    clock.advance(7 * DAY);
    expect(await settle(claimId)).toBe("release");
    expect(await last("contract.released")).toMatchObject({
      validatorIds: [V1, V3],
    });
  });

  it("closes a claim that can no longer gather its approvals", async () => {
    const claimId = await file();
    await rejectAs(V1, claimId);
    await leave(V2);
    // V3 alone cannot give the 2 approvals of 3.
    expect((await contracts.get(OWNER, ID)).status).toBe("active");
    expect(await last("claim.closed")).toMatchObject({
      claimId,
      reason: "participant_left",
      closedBy: V2,
      validatorIds: [V1, V3],
    });
  });

  it("closes the claim of a recipient who refuses, and allows no other until the owner seals again", async () => {
    await file(V1);
    await leave(ACCESSOR);
    const forV1 = await contracts.get(V1, ID);
    expect(forV1).toMatchObject({
      status: "active",
      allowed_actions: ["leave"],
      handover_possible: false,
      // The claim closed because of a departure, not of the owner: no pause.
      claim_cooldown_until: null,
    });
    await expect(claims.file(V1, ID, "death")).rejects.toThrow(ConflictError);
    await claimsRevoke();
    expect(await last("contract.revoked")).toMatchObject({
      accessorId: null,
      validatorIds: [V1, V2, V3],
    });
  });

  it("is told once: an account deleted later does not leave again", async () => {
    await leave(V2);
    expect(
      await stores.transaction((store) =>
        new HandoverEvents(nodeSha256, clock).userDeleted(store, V2),
      ),
    ).toEqual({ deleted: 0, revoked: 0, left: 0 });
  });
});

describe("an account deleted", () => {
  const deleteAccount = (userId: string) =>
    stores.transaction((store) =>
      new HandoverEvents(nodeSha256, clock).userDeleted(store, userId),
    );
  const contractOf = async () => {
    await sql`reset role`.execute(db);
    const { rows } = await sql<{
      status: string;
      sealed: number;
      description: string | null;
    }>`select status, (select count(*) from handover.envelopes e where e.contract_id = c.id)::int as sealed, description
       from handover.contracts c where id = ${ID}::uuid`.execute(db);
    await sql`set role svc_handover`.execute(db);
    return rows[0];
  };
  const DESCRIPTION = "Mes réseaux";

  // What the owner wrote: it goes with their account, unless the contract was released.
  beforeEach(async () => {
    await sql`reset role`.execute(db);
    await sql`update handover.contracts set description = ${DESCRIPTION} where id = ${ID}::uuid`.execute(
      db,
    );
    await sql`set role svc_handover`.execute(db);
  });

  it("revokes the owner's sealed contracts and forgets their description, closing the claim and telling the participants", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    expect(await deleteAccount(OWNER)).toEqual({
      deleted: 0,
      revoked: 1,
      left: 0,
    });
    expect(await contractOf()).toEqual({
      status: "revoked",
      sealed: 0,
      description: null,
    });
    const events = await outbox();
    expect(
      events.find((e) => e.type === "claim.closed")?.envelope.payload,
    ).toMatchObject({ reason: "revoked", closedBy: null });
    expect(
      events.find((e) => e.type === "contract.revoked")?.envelope.payload,
    ).toMatchObject({
      reason: "account_deleted",
      accessorId: ACCESSOR,
      validatorIds: [V1, V2, V3],
    });
  });

  it("forgets the description of a contract the owner had already revoked", async () => {
    await claimsRevoke();
    expect(await deleteAccount(OWNER)).toMatchObject({ revoked: 0 });
    expect(await contractOf()).toEqual({
      status: "revoked",
      sealed: 0,
      description: null,
    });
  });

  it("closes a claim that would release to a departed accessor, and tells the owner", async () => {
    await file(V1);
    expect(await deleteAccount(ACCESSOR)).toMatchObject({ left: 1 });
    expect(await contractOf()).toEqual({
      status: "active",
      sealed: 1,
      description: DESCRIPTION,
    });
    const events = await outbox();
    expect(
      events.find((e) => e.type === "claim.closed")?.envelope.payload,
    ).toMatchObject({ reason: "participant_left" });
    expect(
      events.find((e) => e.type === "participant.left")?.envelope.payload,
    ).toMatchObject({
      ownerId: OWNER,
      participantId: ACCESSOR,
      role: "accessor",
      reason: "account_deleted",
    });
    expect((await contracts.get(OWNER, ID)).departures).toMatchObject([
      { user_id: ACCESSOR, reason: "account_deleted" },
    ]);
    // Nobody to release to: no claim until the owner seals again.
    expect((await contracts.get(V1, ID)).allowed_actions).toEqual(["leave"]);
    expect((await contracts.events(OWNER, ID)).at(-1)).toMatchObject({
      type: "participant.left",
      actor_id: null,
    });
  });

  it("keeps a claim a departed validator did not file: the others may still approve", async () => {
    await file();
    await deleteAccount(V2);
    expect(await contractOf()).toEqual({
      status: "claimed",
      sealed: 1,
      description: DESCRIPTION,
    });
    expect(
      (await outbox()).find((e) => e.type === "participant.left")?.envelope
        .payload,
    ).toMatchObject({ role: "validator" });
  });

  it("leaves a released contract to its accessor", async () => {
    const claimId = await file();
    await approveAs("v1", claimId);
    await approveAs("v3", claimId);
    clock.advance(7 * DAY);
    await settle(claimId);
    expect(await deleteAccount(OWNER)).toMatchObject({ revoked: 0 });
    expect(await contractOf()).toEqual({
      status: "released",
      sealed: 1,
      description: DESCRIPTION,
    });
    await expect(claims.releasePackage(ACCESSOR, ID)).resolves.toMatchObject({
      claim_id: claimId,
    });
  });
});
