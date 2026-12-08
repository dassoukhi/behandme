import { ServiceUnavailableException } from "@nestjs/common";
import {
  ConflictError,
  currentCorrelationId,
  InvalidInputError,
  NotFoundError,
  UnprocessableError,
} from "@lib/kernel";
import { BINARY_TYPE } from "./binary-body.js";
import { CORRELATION_HEADER } from "./correlation.middleware.js";
import { signInternalToken } from "./internal-token.js";

export interface InternalHttpOptions {
  /** e.g. http://notifier.railway.internal:3001 */
  baseUrl: string;
  /** INTERNAL_JWT_SECRET, shared by the services. */
  secret: string;
  /** This service's name (token issuer). */
  issuer: string;
  /** The called service's name (token audience). */
  audience: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const RETRYABLE = new Set([502, 503, 504]);
/** A part of a file is 4 MiB, which the called service passes on to the storage before it answers. */
const BINARY_TIMEOUT_MS = 30_000;

/**
 * Calls another service's internal API (`/internal/v1/*`) for a user, with a short-lived internal
 * token that names them and the request's correlation id. Errors come back as the kernel errors
 * (400, 404, 409, 422) or as 503 when the service is unreachable. Calls marked idempotent are
 * retried once when the service is unreachable or restarting.
 */
export class InternalHttpClient {
  constructor(private readonly options: InternalHttpOptions) {}

  async call<T>(
    userId: string | null,
    method: string,
    path: string,
    { body, idempotent }: { body?: unknown; idempotent: boolean },
  ): Promise<T> {
    const response = await this.request(userId, method, path, {
      idempotent,
      ...(body !== undefined && {
        body: JSON.stringify(body),
        contentType: "application/json",
      }),
    });
    return (response.status === 204 ? undefined : await response.json()) as T;
  }

  /** Sends or receives bytes (a part of a file), with more time than an ordinary call. */
  async callBinary(
    userId: string,
    method: string,
    path: string,
    { body, idempotent }: { body?: Uint8Array; idempotent: boolean },
  ): Promise<Uint8Array> {
    const response = await this.request(userId, method, path, {
      idempotent,
      timeoutMs: BINARY_TIMEOUT_MS,
      ...(body && { body, contentType: BINARY_TYPE }),
    });
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      // Cut off while the bytes were coming.
      throw this.unavailable(error);
    }
  }

  /** The answer, when it is a success; every other one is thrown. */
  private async request(
    userId: string | null,
    method: string,
    path: string,
    call: {
      body?: string | Uint8Array;
      contentType?: string;
      idempotent: boolean;
      timeoutMs?: number;
    },
  ): Promise<Response> {
    const { baseUrl, secret, issuer, audience } = this.options;
    const { body, contentType, idempotent } = call;
    const timeoutMs = call.timeoutMs ?? this.options.timeoutMs ?? 5000;
    const fetchFn = this.options.fetch ?? fetch;
    const attempt = async () =>
      fetchFn(`${baseUrl.replace(/\/$/, "")}/internal/v1${path}`, {
        method,
        headers: {
          authorization: `Bearer ${await signInternalToken(secret, {
            issuer,
            audience,
            userId,
          })}`,
          ...(contentType && { "content-type": contentType }),
          ...(currentCorrelationId() && {
            [CORRELATION_HEADER]: currentCorrelationId(),
          }),
        },
        body: body as BodyInit | undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });

    let response: Response;
    try {
      response = await attempt();
      if (idempotent && RETRYABLE.has(response.status)) {
        response = await attempt();
      }
    } catch (error) {
      if (!idempotent) throw this.unavailable(error);
      try {
        response = await attempt();
      } catch (again) {
        throw this.unavailable(again);
      }
    }

    if (response.ok) return response;
    const message = await errorMessage(response);
    switch (response.status) {
      case 400:
        throw new InvalidInputError(message);
      case 404:
        throw new NotFoundError(message);
      case 409:
        throw new ConflictError(message);
      case 422:
        throw new UnprocessableError(message);
      default:
        if (response.status >= 500) throw this.unavailable(message);
        throw new Error(
          `${this.options.audience} answered ${response.status}: ${message}`,
        );
    }
  }

  private unavailable(cause: unknown): ServiceUnavailableException {
    return new ServiceUnavailableException(
      `The ${this.options.audience} service is unavailable`,
      { cause },
    );
  }
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    return Array.isArray(body.message)
      ? body.message.join(", ")
      : String(body.message ?? response.statusText);
  } catch {
    return response.statusText;
  }
}
