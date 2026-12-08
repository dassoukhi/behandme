import { readFileSync } from "node:fs";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestDatabase,
  trackedMigrations,
  type TestDatabase,
} from "@lib/testing";

// supabase/migrations/20261208180000_envelope_files.sql. PGlite has no storage schema: a small one stands in for it.
const MIGRATION = trackedMigrations().find((file) =>
  file.endsWith("_envelope_files.sql"),
)!;
const migration = readFileSync(
  new URL(`../../../supabase/migrations/${MIGRATION}`, import.meta.url),
  "utf8",
);

let t: TestDatabase;
let db: Kysely<any>;

beforeAll(async () => {
  t = await startTestDatabase();
  db = t.db;
}, 60_000);
afterAll(() => t?.close());

const insert = (d: Kysely<any>) =>
  sql`insert into handover.files (contract_id, owner_id, size, parts) values (gen_random_uuid(), 'user_o', 100, 1)`.execute(
    d,
  );

describe("handover.files", () => {
  it("is handover's alone", async () => {
    await t.asRole("svc_handover", insert);
    for (const role of [
      "svc_gateway",
      "svc_notifier",
      "svc_worker",
      "anon",
      "authenticated",
    ]) {
      await expect(t.asRole(role as "svc_gateway", insert)).rejects.toThrow(
        /permission denied/,
      );
    }
  });

  it("routes the erasure to handover", async () => {
    const { rows } =
      await sql`select queue from messaging.subscriptions where event_type = 'files.purge_due'`.execute(
        db,
      );
    expect(rows).toEqual([{ queue: "handover" }]);
  });

  it("creates the bucket, private, where there is a storage, and can be applied twice", async () => {
    await sql
      .raw(
        `create schema storage;
         create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint);`,
      )
      .execute(db);
    for (let i = 0; i < 2; i++) await sql.raw(migration).execute(db);
    const { rows } = await sql`select * from storage.buckets`.execute(db);
    expect(rows).toMatchObject([
      {
        id: "envelope-files",
        public: false,
        file_size_limit: expect.anything(),
      },
    ]);
  });

  it("applies nothing when the bucket is public", async () => {
    await sql`update storage.buckets set public = true`.execute(db);
    await expect(sql.raw(migration).execute(db)).rejects.toThrow(/public/);
    await sql`rollback`.execute(db);
  });
});
