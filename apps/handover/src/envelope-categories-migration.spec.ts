import { readFileSync } from "node:fs";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestDatabase,
  trackedMigrations,
  type TestDatabase,
} from "@lib/testing";
import { CONTRACT_CATEGORIES } from "@lib/contracts";
import { CATEGORIES } from "./contracts/domain/contract.js";

// supabase/migrations/20261208120000_envelope_categories.sql, applied after envelopes exist, as on the hosted database.
const MIGRATION = trackedMigrations().find((file) =>
  file.endsWith("_envelope_categories.sql"),
)!;
const read = (file: string) =>
  readFileSync(
    new URL(`../../../supabase/migrations/${file}`, import.meta.url),
    "utf8",
  );

let t: TestDatabase;
let db: Kysely<any>;

beforeAll(async () => {
  t = await startTestDatabase({ migrations: false });
  db = t.db;
  for (const file of trackedMigrations().filter((f) => f < MIGRATION)) {
    await sql.raw(read(file)).execute(db);
  }
  await sql
    .raw(
      `insert into handover.contracts (owner_id, category) values ('user_old', 'storage');`,
    )
    .execute(db);
  await sql.raw(read(MIGRATION)).execute(db);
}, 60_000);
afterAll(() => t?.close());

const insert = (category: string, days = 15) =>
  t.asRole("svc_handover", (d) =>
    sql`insert into handover.contracts (owner_id, category, contest_days) values ('user_o', ${category}, ${days})`.execute(
      d,
    ),
  );

describe("handover.contracts.category", () => {
  it("keeps the online storage envelopes as they were", async () => {
    const { rows } =
      await sql`select category from handover.contracts where owner_id = 'user_old'`.execute(
        db,
      );
    expect(rows).toEqual([{ category: "storage" }]);
  });

  it("accepts every category the code knows, and no other", async () => {
    expect(CATEGORIES).toEqual(CONTRACT_CATEGORIES);
    for (const category of CATEGORIES) await insert(category);
    await expect(insert("letters")).rejects.toThrow(/check constraint/);
  });

  it("gives letters and memories the ordinary delays, and finances still its own", async () => {
    await insert("letter", 3);
    await insert("memories", 3);
    await expect(insert("finances", 3)).rejects.toThrow(/check constraint/);
  });

  it("can be applied twice", async () => {
    await expect(sql.raw(read(MIGRATION)).execute(db)).resolves.toBeDefined();
  });
});
