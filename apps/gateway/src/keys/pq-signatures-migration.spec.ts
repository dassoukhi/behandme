import { readFileSync } from "node:fs";
import { type Kysely, sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  startTestDatabase,
  trackedMigrations,
  type TestDatabase,
} from "@lib/testing";

// supabase/migrations/20261205120000_pq_signatures.sql, applied over keys and a sealing that exist, as on the hosted
// database.
const MIGRATION = trackedMigrations().find((file) =>
  file.endsWith("_pq_signatures.sql"),
)!;
const read = (file: string) =>
  readFileSync(
    new URL(`../../../../supabase/migrations/${file}`, import.meta.url),
    "utf8",
  );
const CONTRACT = "6f1c2b8e-4a7d-4e2b-9f3a-1d2c3b4a5e6f";
const bytes = (length: number) => `'\\x${"ab".repeat(length)}'::bytea`;
const FINGERPRINT = "f".repeat(64);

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
      `insert into public.users (id, email) values ('user_k', 'k@x.fr');
      insert into core.user_keys (user_id, key_version, kem_public_key, signing_public_key, fingerprint, signature, usable_from)
        values ('user_k', 1, ${bytes(1216)}, ${bytes(32)}, '${FINGERPRINT}', ${bytes(64)}, now());
      insert into handover.contracts (id, owner_id, category, status, sealed_version)
        values ('${CONTRACT}', 'user_k', 'networks', 'active', 1);
      insert into handover.envelopes (contract_id, sealed_version, envelope, envelope_hash, manifest, manifest_signature, owner_wrap, owner_key_version)
        values ('${CONTRACT}', 1, ${bytes(1053)}, '${FINGERPRINT}', '{}', ${bytes(64)}, ${bytes(1169)}, 1);`,
    )
    .execute(db);
  await sql.raw(read(MIGRATION)).execute(db);
}, 60_000);
afterAll(() => t?.close());

const setPq = (key: string, signature: string, fingerprint: string | null) =>
  t.asRole("svc_gateway", (d) =>
    sql
      .raw(
        `update core.user_keys set pq_signing_public_key = ${key}, pq_signature = ${signature},
          pq_fingerprint = ${fingerprint === null ? "null" : `'${fingerprint}'`}`,
      )
      .execute(d),
  );

describe("the post-quantum key of core.user_keys", () => {
  it("leaves the keys registered before it without one", async () => {
    const { rows } =
      await sql`select pq_signing_public_key, pq_signature, pq_fingerprint from core.user_keys`.execute(
        db,
      );
    expect(rows).toEqual([
      {
        pq_signing_public_key: null,
        pq_signature: null,
        pq_fingerprint: null,
      },
    ]);
  });

  it("holds an ML-DSA-65 key, both signatures and the fingerprint of the three keys, all together", async () => {
    await expect(setPq(bytes(1951), bytes(3373), FINGERPRINT)).rejects.toThrow(
      /check constraint/,
    );
    await expect(setPq(bytes(1952), bytes(3309), FINGERPRINT)).rejects.toThrow(
      /check constraint/,
    );
    await expect(setPq(bytes(1952), bytes(3373), null)).rejects.toThrow(
      /check constraint/,
    );
    await expect(
      setPq(bytes(1952), bytes(3373), FINGERPRINT),
    ).resolves.toBeDefined();
  });

  it("goes to the history with the keys it belongs to", async () => {
    await expect(
      t.asRole("svc_gateway", (d) =>
        sql
          .raw(
            `insert into core.user_key_history (user_id, key_version, kem_public_key, signing_public_key, fingerprint,
              signature, pq_signing_public_key, pq_signature, pq_fingerprint, created_at, reason)
            values ('user_k', 0, ${bytes(1216)}, ${bytes(32)}, '${FINGERPRINT}', ${bytes(64)}, ${bytes(1952)},
              ${bytes(3373)}, '${FINGERPRINT}', now(), 'reset')`,
          )
          .execute(d),
      ),
    ).resolves.toBeDefined();
  });
});

describe("the manifest's ML-DSA-65 signature in handover.envelopes", () => {
  const countersign = (signature: string) =>
    t.asRole("svc_handover", (d) =>
      sql
        .raw(
          `update handover.envelopes set manifest_pq_signature = ${signature}`,
        )
        .execute(d),
    );

  it("is 3,309 bytes, and handover's alone", async () => {
    await expect(countersign(bytes(3308))).rejects.toThrow(/check constraint/);
    await expect(countersign(bytes(3309))).resolves.toBeDefined();
    await expect(
      t.asRole("svc_gateway", (d) =>
        sql`select manifest_pq_signature from handover.envelopes`.execute(d),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe("the migration", () => {
  it("can be applied twice", async () => {
    await expect(sql.raw(read(MIGRATION)).execute(db)).resolves.toBeDefined();
  });
});
