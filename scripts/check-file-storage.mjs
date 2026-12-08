// Checks that the storage of the envelopes' files does what handover needs, with the same client and settings
// (apps/handover/src/contracts/infrastructure/s3-file-storage.ts, built): write a 4 MiB part, read it back, overwrite
// it, get nothing for a missing one, delete. It touches only objects of its own (check-…), and prints no key.
// Usage, after npm run build: node --env-file=.env.handover scripts/check-file-storage.mjs
import { randomBytes, randomUUID } from "node:crypto";
import { S3FileStorage } from "../dist/apps/handover/apps/handover/src/contracts/infrastructure/s3-file-storage.js";

const env = (name) => {
  const value = process.env[`FILES_S3_${name}`];
  if (!value) {
    console.error(`FILES_S3_${name} is not set`);
    process.exit(1);
  }
  return value;
};
const storage = new S3FileStorage({
  endpoint: env("ENDPOINT"),
  region: env("REGION"),
  bucket: env("BUCKET"),
  accessKeyId: env("ACCESS_KEY_ID"),
  secretAccessKey: env("SECRET_ACCESS_KEY"),
});

const folder = `check-${randomUUID()}`;
const keys = [`${folder}/1`, `${folder}/2`];
let failed = 0;
async function step(name, work) {
  const start = Date.now();
  try {
    if ((await work()) === false) throw new Error("not what was expected");
    console.log(`✓ ${name} (${Date.now() - start} ms)`);
  } catch (error) {
    failed++;
    console.log(`✗ ${name}: ${error.name} ${error.message}`);
  }
}
const same = async (key, bytes) => {
  const read = await storage.get(key);
  return read !== null && Buffer.from(read).equals(bytes);
};

const [first, second] = [randomBytes(4 * 1024 * 1024), randomBytes(4 * 1024 * 1024)];
await step("write a 4 MiB part", () => storage.put(keys[0], first));
await step("read it back, unchanged", () => same(keys[0], first));
await step("write it again", () => storage.put(keys[0], second));
await step("read the new one", () => same(keys[0], second));
await step("write a small part", () => storage.put(keys[1], first.subarray(0, 30)));
await step("a missing part is null", async () => (await storage.get(`${folder}/3`)) === null);
await step("delete, a missing one included", () => storage.delete([...keys, `${folder}/3`]));
await step("nothing is left", async () => {
  const left = await Promise.all(keys.map((key) => storage.get(key)));
  return left.every((bytes) => bytes === null);
});
console.log(failed ? "\nFILE STORAGE CHECK FAILED" : "\nFILE STORAGE CHECK PASSED");
process.exit(failed ? 1 : 0);
