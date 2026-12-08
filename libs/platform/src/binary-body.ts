import {
  BadRequestException,
  createParamDecorator,
  type ExecutionContext,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import type { Request } from "express";

export const BINARY_TYPE = "application/octet-stream";

/**
 * The request's body as bytes, for a route that takes application/octet-stream: `@BinaryBody(maxBytes)`. Nest's parsers
 * leave that type alone, so nothing is read before the guards let the request through; a longer body is refused, before
 * reading it when it says its length.
 */
export const BinaryBody = createParamDecorator(
  (maxBytes: number, context: ExecutionContext): Promise<Uint8Array> =>
    readBinaryBody(context.switchToHttp().getRequest<Request>(), maxBytes),
);

async function readBinaryBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!request.is(BINARY_TYPE)) {
    throw new UnsupportedMediaTypeException(`Send ${BINARY_TYPE}`);
  }
  const tooLong = () =>
    new PayloadTooLargeException(`At most ${maxBytes} bytes`);
  if (Number(request.headers["content-length"] ?? 0) > maxBytes) {
    throw tooLong();
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const onData = (chunk: Buffer) => {
      length += chunk.length;
      if (length <= maxBytes) {
        chunks.push(chunk);
        return;
      }
      // The rest is dropped once the refusal is sent: destroying the request would cut it off too.
      request.off("data", onData);
      reject(tooLong());
    };
    request.on("data", onData);
    request.once("end", () => resolve(Buffer.concat(chunks)));
    // The sender went away: nobody reads the answer.
    const onCut = () =>
      reject(new BadRequestException("The request was cut off"));
    request.once("close", onCut);
    request.once("error", onCut);
  });
}
