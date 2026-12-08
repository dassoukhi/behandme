import { describe, expect, it } from "vitest";
import { handoverEnv } from "./config.js";

const base = {
  DATABASE_URL: "postgresql://unused@localhost/unused",
  INTERNAL_JWT_SECRET: "a-secret-of-at-least-thirty-two-characters",
};
const s3 = {
  FILES_S3_ENDPOINT: "https://ref.storage.supabase.co/storage/v1/s3",
  FILES_S3_REGION: "eu-west-3",
  FILES_S3_BUCKET: "envelope-files",
  FILES_S3_ACCESS_KEY_ID: "id",
  FILES_S3_SECRET_ACCESS_KEY: "secret",
};

describe("handover's environment", () => {
  it("runs without a file storage, left out or left empty", () => {
    const empty = Object.fromEntries(Object.keys(s3).map((k) => [k, ""]));
    for (const env of [base, { ...base, ...empty }]) {
      expect(handoverEnv.parse(env)).toMatchObject({
        FILES_ACCOUNT_MAX_MB: 200,
        FILES_TOTAL_MAX_MB: 900,
      });
      expect(handoverEnv.parse(env).FILES_S3_ENDPOINT).toBeUndefined();
    }
  });

  it("refuses half a storage configuration, naming what it needs", () => {
    expect(handoverEnv.parse({ ...base, ...s3 })).toMatchObject(s3);
    for (const name of Object.keys(s3)) {
      const result = handoverEnv.safeParse({ ...base, ...s3, [name]: "" });
      expect(result.error?.message).toContain(name);
    }
  });
});
