import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { S3FileStorage } from "./s3-file-storage.js";

// The S3 adapter against a small server that speaks just enough of the protocol: what is really sent, headers included,
// since Supabase refuses some of them.

interface Call {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}
let server: Server;
let storage: S3FileStorage;
let calls: Call[];
let answer: (call: Call) => { status?: number; body?: string | Buffer };

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>${body}`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const call = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      calls.push(call);
      const { status = 200, body = "" } = answer(call);
      res.writeHead(status, { "content-length": Buffer.byteLength(body) });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  storage = new S3FileStorage({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/storage/v1/s3`,
    region: "eu-west-3",
    bucket: "envelope-files",
    accessKeyId: "key-id",
    secretAccessKey: "the-secret",
  });
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  calls = [];
  answer = () => ({});
});

describe("S3FileStorage", () => {
  it("writes the exact bytes, signed, without the headers Supabase refuses", async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
    await storage.put("file/1", bytes);
    const [call] = calls;
    expect(`${call.method} ${call.url.split("?")[0]}`).toBe(
      "PUT /storage/v1/s3/envelope-files/file/1",
    );
    expect(call.body.equals(Buffer.from(bytes))).toBe(true);
    expect(call.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=key-id\/\d{8}\/eu-west-3\/s3\//,
    );
    expect(JSON.stringify(call.headers)).not.toContain("the-secret");
    expect(
      Object.keys(call.headers).filter((h) =>
        /content-md5|checksum|acl|tagging|server-side|content-encoding/.test(h),
      ),
    ).toEqual([]);
  });

  it("reads the bytes back, and null for an object that is not there", async () => {
    const bytes = Buffer.from([0, 255, 10, 13, 128]);
    answer = () => ({ body: bytes });
    expect(await storage.get("file/1")).toEqual(new Uint8Array(bytes));
    answer = () => ({
      status: 404,
      body: xml("<Error><Code>NoSuchKey</Code></Error>"),
    });
    expect(await storage.get("file/2")).toBeNull();
  });

  it("does not take a refusal for a missing object", async () => {
    answer = () => ({
      status: 403,
      body: xml("<Error><Code>AccessDenied</Code></Error>"),
    });
    await expect(storage.get("file/1")).rejects.toThrow();
    await expect(storage.put("file/1", new Uint8Array(1))).rejects.toThrow();
    await expect(storage.delete(["file/1"])).rejects.toThrow();
  });

  it("deletes by 1,000 keys", async () => {
    answer = () => ({ body: xml("<DeleteResult></DeleteResult>") });
    await storage.delete([]);
    expect(calls).toHaveLength(0);
    await storage.delete(Array.from({ length: 1001 }, (_, i) => `file/${i}`));
    expect(calls.map((c) => c.body.toString().match(/<Key>/g)?.length)).toEqual(
      [1000, 1],
    );
  });

  it("fails when the answer says an object stayed, not when it was already gone", async () => {
    const result = (code: string) => ({
      body: xml(
        `<DeleteResult><Error><Key>file/1</Key><Code>${code}</Code></Error></DeleteResult>`,
      ),
    });
    answer = () => result("InternalError");
    await expect(storage.delete(["file/1"])).rejects.toThrow(
      "1 objects were not deleted (InternalError)",
    );
    answer = () => result("NoSuchKey");
    await expect(storage.delete(["file/1"])).resolves.toBeUndefined();
  });
});
