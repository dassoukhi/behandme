import {
  Controller,
  Get,
  HttpCode,
  type INestApplication,
  Post,
  Put,
  StreamableFile,
  UnauthorizedException,
  UseGuards,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { request as httpRequest } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NotFoundError } from "@lib/kernel";
import {
  BinaryBody,
  GlobalExceptionFilter,
  InternalHttpClient,
} from "./index.js";

// Bytes between services: what a route reads of a request, and what the internal client sends and receives.

let received: Uint8Array | null = null;
let failures = 0;

class Refuse {
  canActivate(): boolean {
    throw new UnauthorizedException();
  }
}

@Controller("internal/v1")
class BytesController {
  @Put("bytes")
  @HttpCode(204)
  put(@BinaryBody(1000) bytes: Uint8Array) {
    received = bytes;
  }

  @Put("guarded")
  @UseGuards(Refuse)
  guarded(@BinaryBody(1000) bytes: Uint8Array) {
    received = bytes;
  }

  @Get("bytes")
  get() {
    if (failures-- > 0) throw new Error("restarting");
    return new StreamableFile(new Uint8Array([0, 255, 13, 10]));
  }

  @Post("missing")
  missing() {
    throw new NotFoundError("No such file");
  }
}

let app: INestApplication;
let base: string;
let client: InternalHttpClient;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    controllers: [BytesController],
  }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.useGlobalFilters(new GlobalExceptionFilter());
  await app.listen(0, "127.0.0.1");
  base = await app.getUrl();
  client = new InternalHttpClient({
    baseUrl: base,
    secret: "a-secret-of-at-least-thirty-two-characters",
    issuer: "gateway",
    audience: "handover",
  });
});
afterAll(() => app?.close());

const put = (
  path: string,
  body: Uint8Array<ArrayBuffer>,
  type = "application/octet-stream",
) =>
  fetch(`${base}/internal/v1/${path}`, {
    method: "PUT",
    body,
    headers: { "content-type": type },
  });

describe("BinaryBody", () => {
  it("gives the exact bytes, up to the limit", async () => {
    for (const length of [0, 1, 1000]) {
      received = null;
      const body = new Uint8Array(length).map((_, i) => i);
      expect((await put("bytes", body)).status).toBe(204);
      expect(new Uint8Array(received!)).toEqual(body);
    }
  });

  it("refuses a longer body, whether it says its length or not", async () => {
    received = null;
    expect((await put("bytes", new Uint8Array(1001))).status).toBe(413);
    // Chunked: no length given.
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `${base}/internal/v1/bytes`,
        {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode!);
        },
      );
      req.on("error", reject);
      for (let i = 0; i < 50; i++) req.write(Buffer.alloc(100));
      req.end();
    });
    expect(status).toBe(413);
    expect(received).toBeNull();
  });

  it("refuses another type, and reads nothing for a request the guard refuses", async () => {
    received = null;
    expect((await put("bytes", new Uint8Array(3), "image/png")).status).toBe(
      415,
    );
    expect((await put("guarded", new Uint8Array(3))).status).toBe(401);
    expect(received).toBeNull();
  });
});

describe("InternalHttpClient.callBinary", () => {
  it("sends and receives bytes unchanged", async () => {
    const body = new Uint8Array(1000).map((_, i) => i);
    await client.callBinary("user", "PUT", "/bytes", {
      body,
      idempotent: true,
    });
    expect(new Uint8Array(received!)).toEqual(body);
    expect(
      await client.callBinary("user", "GET", "/bytes", { idempotent: true }),
    ).toEqual(new Uint8Array([0, 255, 13, 10]));
  });

  it("gives errors back as an ordinary call does", async () => {
    await expect(
      client.callBinary("user", "POST", "/missing", { idempotent: false }),
    ).rejects.toThrow(NotFoundError);
    failures = 1;
    await expect(
      client.callBinary("user", "GET", "/bytes", { idempotent: true }),
    ).rejects.toThrow("The handover service is unavailable");
  });
});
