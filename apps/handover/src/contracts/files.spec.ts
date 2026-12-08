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
import { FILE_PART_BYTES as API_PART_BYTES } from "@lib/contracts";
import {
  ConflictError,
  InvalidInputError,
  NotFoundError,
  UnprocessableError,
} from "@lib/kernel";
import { FakeClock, startTestDatabase, type TestDatabase } from "@lib/testing";
import { ContractsService } from "./application/contracts.service.js";
import { FilesService } from "./application/files.service.js";
import { HandoverEvents } from "./application/handover-events.js";
import { SealingService } from "./application/sealing.service.js";
import {
  FILE_PART_BYTES,
  MAX_FILE_BYTES,
  MIB,
  partBytes,
  partCount,
} from "./domain/files.js";
import type { RegisteredKey, SealRequest } from "./domain/sealing.js";
import { KyselyHandoverStores } from "./infrastructure/kysely-handover.stores.js";
import { nodeSealCrypto } from "./infrastructure/node-seal-crypto.js";
import { nodeSha256 } from "./infrastructure/sha256.js";
import { InMemoryFileStorage } from "./testing/in-memory-file-storage.js";
import fixture from "./testing/seal-v1.json" with { type: "json" };

// The files of a memories envelope, from their reservation to their erasure, on the real schema (PGlite) as svc_handover.

const P = fixture.participants;
const ID = fixture.contract_id;
const OWNER = P.owner.user_id;
const ACCESSOR = P.accessor.user_id;
const VALIDATOR = P.v1.user_id;
const STRANGER = "user_stranger";
const b = (base64: string) => new Uint8Array(Buffer.from(base64, "base64"));

let t: TestDatabase;
let db: Kysely<any>;
let clock: FakeClock;
let storage: InMemoryFileStorage;
let stores: KyselyHandoverStores;
let files: FilesService;
let sealing: SealingService;
let contracts: ContractsService;

beforeAll(async () => {
  t = await startTestDatabase();
  db = t.db;
}, 60_000);
afterAll(() => t?.close());

const asAdmin = async (work: () => Promise<unknown>) => {
  await sql`reset role`.execute(db);
  await work();
  await sql`set role svc_handover`.execute(db);
};

beforeEach(async () => {
  await asAdmin(async () => {
    await sql`delete from handover.files`.execute(db);
    await sql`delete from handover.contracts`.execute(db);
    await sql`delete from handover.outbox`.execute(db);
    await sql`insert into handover.contracts (id, owner_id, category, contest_days) values (${ID}::uuid, ${OWNER}, 'memories', 7)`.execute(
      db,
    );
    await sql`insert into handover.participants (contract_id, user_id, role, position) values
      (${ID}::uuid, ${ACCESSOR}, 'accessor', 0),
      (${ID}::uuid, ${P.v1.user_id}, 'validator', 0),
      (${ID}::uuid, ${P.v2.user_id}, 'validator', 1),
      (${ID}::uuid, ${P.v3.user_id}, 'validator', 2)`.execute(db);
  });
  clock = new FakeClock(new Date("2026-12-08T12:00:00Z"));
  storage = new InMemoryFileStorage();
  stores = new KyselyHandoverStores(db);
  files = service();
  sealing = new SealingService(stores, nodeSealCrypto, clock);
  contracts = new ContractsService(stores, nodeSha256, clock);
});
afterEach(() => sql`reset role`.execute(db));

const service = (quotas = { accountBytes: 200 * MIB, totalBytes: 900 * MIB }) =>
  new FilesService(stores, storage, quotas, clock);

function seal(fileIds?: string[]) {
  const s = fixture.sealed;
  const request: SealRequest = {
    expectedVersion: 1,
    accessorId: ACCESSOR,
    validatorIds: [P.v1.user_id, P.v2.user_id, P.v3.user_id],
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
    manifestPqSignature: null,
  };
  const keys = new Map<string, RegisteredKey>(
    Object.values(P).map((p) => [
      p.user_id,
      {
        keyVersion: p.key_version,
        fingerprint: p.fingerprint,
        signingPublicKey: b(p.signing_public_key),
        pqSigningPublicKey: null,
        usableFrom: new Date("2026-10-01T00:00:00Z"),
      },
    ]),
  );
  return sealing.seal(OWNER, ID, request, keys, fileIds);
}

/** The contract as if never sealed, its files as they are: the fixture holds one sealing, the first. */
const unseal = () =>
  asAdmin(() =>
    sql`update handover.contracts set status = 'draft', version = 1, sealed_version = 0 where id = ${ID}::uuid`.execute(
      db,
    ),
  );
const setStatus = (status: string) =>
  asAdmin(() =>
    sql`update handover.contracts set status = ${status} where id = ${ID}::uuid`.execute(
      db,
    ),
  );

/** Files of 100 bytes, sent in full. */
async function sent(count: number, size = 100): Promise<string[]> {
  const reserved = await files.reserve(
    OWNER,
    ID,
    Array.from({ length: count }, () => size),
  );
  for (const file of reserved) {
    await files.putPart(OWNER, ID, file.id, 1, new Uint8Array(size).fill(7));
  }
  return reserved.map((f) => f.id);
}

const purge = () => files.purge(stores.root, ID);
const rows = async () =>
  (
    await sql<{
      id: string;
      attached: boolean;
      deleted: boolean;
    }>`select id, attached_at is not null as attached, deleted_at is not null as deleted from handover.files order by created_at`.execute(
      db,
    )
  ).rows;
const purgeEvents = async () =>
  (
    await sql`select 1 from handover.outbox where type = 'files.purge_due'`.execute(
      db,
    )
  ).rows.length;

describe("parts", () => {
  it("cuts a file in parts of 4 MiB, as the API says, the last one the rest", () => {
    expect(API_PART_BYTES).toBe(FILE_PART_BYTES);
    expect([1, FILE_PART_BYTES, FILE_PART_BYTES + 1].map(partCount)).toEqual([
      1, 1, 2,
    ]);
    const file = { size: 2 * FILE_PART_BYTES + 5, parts: 3 };
    expect([1, 2, 3].map((n) => partBytes(file, n))).toEqual([
      FILE_PART_BYTES,
      FILE_PART_BYTES,
      5,
    ]);
    const whole = { size: 2 * FILE_PART_BYTES, parts: 2 };
    expect(partBytes(whole, 2)).toBe(FILE_PART_BYTES);
  });

  it("keeps a part only at its exact length, and takes it again", async () => {
    const [file] = await files.reserve(OWNER, ID, [FILE_PART_BYTES + 40]);
    expect(file.parts).toBe(2);
    const put = (n: number, length: number) =>
      files.putPart(OWNER, ID, file.id, n, new Uint8Array(length));
    for (const [n, length] of [
      [1, FILE_PART_BYTES - 1],
      [2, 39],
      [2, 41],
      [2, 0],
    ]) {
      await expect(put(n, length)).rejects.toThrow(InvalidInputError);
    }
    for (const n of [0, 3, -1, 1.5, NaN]) {
      await expect(put(n, 40)).rejects.toThrow(NotFoundError);
    }
    await put(2, 40);
    await put(2, 40);
    // Sent twice is not two parts: the first is still missing.
    await expect(seal([file.id])).rejects.toThrow(ConflictError);
    await put(1, FILE_PART_BYTES);
    await expect(seal([file.id])).resolves.toMatchObject({ file_count: 1 });
  });
});

describe("reserving", () => {
  it("is for the owner of a contract they may seal: not found for the others, a conflict during a claim", async () => {
    for (const other of [ACCESSOR, VALIDATOR, STRANGER]) {
      await expect(files.reserve(other, ID, [100])).rejects.toThrow(
        NotFoundError,
      );
    }
    for (const status of ["claimed", "released", "revoked"]) {
      await setStatus(status);
      await expect(files.reserve(OWNER, ID, [100])).rejects.toThrow(
        ConflictError,
      );
    }
    expect(await rows()).toEqual([]);
  });

  it.each(["letter", "networks", "devices", "storage", "finances"] as const)(
    "refuses files in a contract of category %s",
    async (category) => {
      await asAdmin(() =>
        sql`update handover.contracts set category = ${category}, contest_days = 15 where id = ${ID}::uuid`.execute(
          db,
        ),
      );
      await expect(files.reserve(OWNER, ID, [100])).rejects.toThrow(
        InvalidInputError,
      );
    },
  );

  it.each([
    ["no file", []],
    ["an empty file", [0]],
    ["a size that is not whole", [100.5]],
    ["a file over 25 MB", [MAX_FILE_BYTES + 1]],
    ["11 files", Array(11).fill(100)],
    ["over 100 MB in all", Array(5).fill(21 * MIB)],
  ])("refuses %s", async (_case, sizes) => {
    await expect(files.reserve(OWNER, ID, sizes)).rejects.toThrow(
      InvalidInputError,
    );
  });

  it("takes 10 files, and 4 of 25 MB", async () => {
    expect(await files.reserve(OWNER, ID, Array(10).fill(100))).toHaveLength(
      10,
    );
    expect(
      await files.reserve(OWNER, ID, Array(4).fill(MAX_FILE_BYTES)),
    ).toMatchObject(Array(4).fill({ size: MAX_FILE_BYTES, parts: 7 }));
  });

  it("gives up what was reserved before and never sealed, and keeps what is sealed", async () => {
    const [kept] = await sent(1);
    await seal([kept]);
    const [given] = await sent(1);
    const [last] = await files.reserve(OWNER, ID, [100]);
    expect(await purge()).toBe(1);
    expect((await rows()).map((r) => r.id).sort()).toEqual(
      [kept, last.id].sort(),
    );
    expect([...storage.objects.keys()]).toEqual([`${kept}/1`]);
    await expect(
      files.putPart(OWNER, ID, given, 1, new Uint8Array(100)),
    ).rejects.toThrow(NotFoundError);
  });

  it("stops at what an account may keep, then at what there is room for", async () => {
    files = service({ accountBytes: 250, totalBytes: 900 });
    const [first] = await sent(1);
    await seal([first]);
    // Given up and reserved again: an upload that fails never eats the account's room.
    await files.reserve(OWNER, ID, [150]);
    await files.reserve(OWNER, ID, [150]);
    await expect(files.reserve(OWNER, ID, [151])).rejects.toThrow(
      UnprocessableError,
    );
    files = service({ accountBytes: 900, totalBytes: 450 });
    // 100 sealed, 150 + 150 reserved, the first of which is still to erase.
    await expect(files.reserve(OWNER, ID, [51])).rejects.toThrow(
      UnprocessableError,
    );
    await purge();
    await expect(files.reserve(OWNER, ID, [51])).resolves.toHaveLength(1);
  });

  it("refuses when no storage is configured", async () => {
    files = new FilesService(
      stores,
      null,
      { accountBytes: MIB, totalBytes: MIB },
      clock,
    );
    await expect(files.reserve(OWNER, ID, [100])).rejects.toThrow(
      UnprocessableError,
    );
    // And the daily retention has nothing to complain about.
    const errors: string[] = [];
    await files.retention(stores.root, logger(errors));
    expect(errors).toEqual([]);
  });
});

describe("sealing", () => {
  it("attaches the files it lists and erases the others", async () => {
    const [kept, dropped] = await sent(2);
    const record = await seal([kept]);
    expect(record.file_count).toBe(1);
    expect(await purgeEvents()).toBe(1);
    expect(await purge()).toBe(1);
    expect(await rows()).toEqual([
      { id: kept, attached: true, deleted: false },
    ]);
    expect(storage.objects.has(`${dropped}/1`)).toBe(false);
    expect(storage.objects.has(`${kept}/1`)).toBe(true);
  });

  it("keeps the files already sealed when it lists them again, and erases them all when it lists none", async () => {
    const [first] = await sent(1);
    await seal([first]);
    await unseal();
    const [second] = await sent(1);
    expect((await seal([first, second])).file_count).toBe(2);
    await unseal();
    expect((await seal()).file_count).toBe(0);
    expect(await purge()).toBe(2);
    expect(storage.objects.size).toBe(0);
  });

  it("refuses a file that is missing, not sent, erased or of another contract, and changes nothing", async () => {
    const [ok] = await sent(1);
    const other = (
      await contracts.create(OWNER, {
        category: "memories",
        description: null,
        accessorId: ACCESSOR,
        validatorIds: [VALIDATOR],
      })
    ).id;
    const [elsewhere] = await files.reserve(OWNER, other, [100]);
    await files.putPart(OWNER, other, elsewhere.id, 1, new Uint8Array(100));
    for (const id of [elsewhere.id, "00000000-0000-4000-8000-000000000000"]) {
      await expect(seal([ok, id])).rejects.toThrow(ConflictError);
    }
    const [unsent] = await files.reserve(OWNER, ID, [100]);
    for (const id of [unsent.id, ok]) {
      await expect(seal([id])).rejects.toThrow(ConflictError);
    }
    expect(await contracts.get(OWNER, ID)).toMatchObject({
      status: "draft",
      version: 1,
      file_count: 0,
    });
  });

  it("refuses more than 100 MB or 10 files, those already sealed included", async () => {
    const first = await sent(6);
    await seal(first);
    await unseal();
    const more = await sent(5);
    await expect(seal([...first, ...more])).rejects.toThrow(InvalidInputError);
    await asAdmin(() =>
      sql`update handover.files set size = ${21 * MIB}`.execute(db),
    );
    await expect(seal([...first.slice(0, 1), ...more])).rejects.toThrow(
      InvalidInputError,
    );
    await expect(seal(more.slice(0, 4))).resolves.toBeDefined();
  });

  it("refuses files in another category", async () => {
    const ids = await sent(1);
    await asAdmin(() =>
      sql`update handover.contracts set category = 'letter' where id = ${ID}::uuid`.execute(
        db,
      ),
    );
    await expect(seal(ids)).rejects.toThrow(InvalidInputError);
  });

  it("fixes the category while there are files, and only then", async () => {
    await contracts.update(OWNER, ID, { category: "letter" });
    await contracts.update(OWNER, ID, { category: "memories" });
    await unseal();
    await seal(await sent(1));
    await expect(
      contracts.update(OWNER, ID, { category: "letter" }),
    ).rejects.toThrow(ConflictError);
    await expect(
      contracts.update(OWNER, ID, { description: "Nos photos" }),
    ).resolves.toMatchObject({ category: "memories", file_count: 1 });
    await unseal();
    await seal([]);
    await expect(
      contracts.update(OWNER, ID, { category: "letter" }),
    ).resolves.toMatchObject({ category: "letter" });
  });

  it("freezes a sealed file", async () => {
    const [id] = await sent(1);
    await seal([id]);
    await expect(
      files.putPart(OWNER, ID, id, 1, new Uint8Array(100)),
    ).rejects.toThrow(ConflictError);
  });

  it("tells only the owner how many files there are", async () => {
    await seal(await sent(2));
    expect((await contracts.get(OWNER, ID)).file_count).toBe(2);
    expect((await contracts.list(OWNER))[0].file_count).toBe(2);
    for (const other of [ACCESSOR, VALIDATOR]) {
      expect((await contracts.get(other, ID)).file_count).toBeNull();
    }
  });
});

describe("a part being written while the file changes", () => {
  it("is erased again when the file was given up and purged meanwhile", async () => {
    const [file] = await files.reserve(OWNER, ID, [100]);
    storage.onPut = async () => {
      storage.onPut = null;
      await files.reserve(OWNER, ID, [100]);
      await purge();
    };
    await expect(
      files.putPart(OWNER, ID, file.id, 1, new Uint8Array(100)),
    ).rejects.toThrow(ConflictError);
    expect(storage.objects.size).toBe(0);
  });

  it("stays when the file was sealed meanwhile (a part sent twice)", async () => {
    const [id] = await sent(1);
    storage.onPut = async () => {
      storage.onPut = null;
      await seal([id]);
    };
    await files.putPart(OWNER, ID, id, 1, new Uint8Array(100).fill(8));
    expect(await files.part(OWNER, ID, id, 1)).toEqual(
      new Uint8Array(100).fill(8),
    );
  });
});

describe("reading", () => {
  const read = (who: string, id: string) => files.part(who, ID, id, 1);

  it.each(["active", "claimed", "released"])(
    "on an %s contract: the owner, and the accessor only once released",
    async (status) => {
      const [id] = await sent(1);
      await seal([id]);
      await setStatus(status);
      expect(await read(OWNER, id)).toEqual(new Uint8Array(100).fill(7));
      for (const other of [VALIDATOR, STRANGER]) {
        await expect(read(other, id)).rejects.toThrow(NotFoundError);
      }
      if (status === "released") {
        expect(await read(ACCESSOR, id)).toHaveLength(100);
      } else {
        await expect(read(ACCESSOR, id)).rejects.toThrow(NotFoundError);
      }
    },
  );

  it("answers not found for a file that is not sealed, gone, or asked through another contract", async () => {
    const [id] = await sent(1);
    await expect(read(OWNER, id)).rejects.toThrow(NotFoundError);
    await seal([id]);
    const other = (
      await contracts.create(OWNER, {
        category: "memories",
        description: null,
        accessorId: ACCESSOR,
        validatorIds: [VALIDATOR],
      })
    ).id;
    await expect(files.part(OWNER, other, id, 1)).rejects.toThrow(
      NotFoundError,
    );
    await expect(files.part(OWNER, ID, id, 2)).rejects.toThrow(NotFoundError);
    await unseal();
    await seal([]);
    await expect(read(OWNER, id)).rejects.toThrow(NotFoundError);
  });

  it("writes only for the owner", async () => {
    const [file] = await files.reserve(OWNER, ID, [100]);
    for (const other of [ACCESSOR, VALIDATOR, STRANGER]) {
      await expect(
        files.putPart(other, ID, file.id, 1, new Uint8Array(100)),
      ).rejects.toThrow(NotFoundError);
    }
    expect(storage.objects.size).toBe(0);
  });
});

const logger = (errors: string[]) => ({
  log: () => {},
  warn: () => {},
  debug: () => {},
  error: (message: string) => void errors.push(message),
});

describe("erasing", () => {
  it.each([
    [
      "the owner revokes",
      async () => {
        const { version } = await seal(await sent(2));
        await sealing.revoke(OWNER, ID, version);
      },
    ],
    [
      "the draft is deleted",
      async () => {
        await sent(2);
        await contracts.remove(OWNER, ID);
      },
    ],
    [
      "the owner's account is deleted, with a draft",
      async () => {
        await sent(2);
        await new HandoverEvents(nodeSha256, clock).userDeleted(
          stores.root,
          OWNER,
        );
      },
    ],
    [
      "the owner's account is deleted, with a sealed contract",
      async () => {
        await seal(await sent(2));
        await new HandoverEvents(nodeSha256, clock).userDeleted(
          stores.root,
          OWNER,
        );
      },
    ],
  ])("leaves nothing once %s", async (_case, end) => {
    await end();
    expect(storage.objects.size).toBe(2);
    expect(await purgeEvents()).toBe(1);
    expect(await purge()).toBe(2);
    expect(storage.objects.size).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it("keeps the files of a released contract when its owner's account goes", async () => {
    const [id] = await sent(1);
    await seal([id]);
    await setStatus("released");
    await new HandoverEvents(nodeSha256, clock).userDeleted(stores.root, OWNER);
    clock.advance(30 * 24 * 3600_000);
    await files.retention(stores.root, logger([]));
    expect(await files.part(ACCESSOR, ID, id, 1)).toHaveLength(100);
  });

  it("forgets no file while the storage does not answer, then erases it the next day", async () => {
    const { version } = await seal(await sent(1));
    await sealing.revoke(OWNER, ID, version);
    storage.down = true;
    await expect(purge()).rejects.toThrow("does not answer");
    const errors: string[] = [];
    expect(await files.retention(stores.root, logger(errors))).toBe(0);
    expect(errors).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
    storage.down = false;
    expect(await files.retention(stores.root, logger(errors))).toBe(1);
    expect(storage.objects.size).toBe(0);
  });

  it("gives up an upload after a day, never a sealed file", async () => {
    const [sealed] = await sent(1);
    await seal([sealed]);
    await sent(1);
    clock.advance(23 * 3600_000);
    expect(await files.retention(stores.root, logger([]))).toBe(0);
    clock.advance(2 * 3600_000);
    expect(await files.retention(stores.root, logger([]))).toBe(1);
    expect([...storage.objects.keys()]).toEqual([`${sealed}/1`]);
  });
});
