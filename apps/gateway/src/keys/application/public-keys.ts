import type { RegisteredKeys } from "../domain/keys.js";

/** Public keys as the API returns them (base64), for the app to encrypt to or check signatures. */
export interface PublicKeys {
  user_id: string;
  key_version: number;
  kem_public_key: string;
  signing_public_key: string;
  fingerprint: string;
  signature: string;
  /** The post-quantum signing key, once the user's phone added it. */
  pq: {
    signing_public_key: string;
    signature: string;
    fingerprint: string;
  } | null;
  usable_from: string;
  created_at: string;
}

export function toPublicKeys(keys: RegisteredKeys): PublicKeys {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  return {
    user_id: keys.userId,
    key_version: keys.keyVersion,
    kem_public_key: b64(keys.kemPublicKey),
    signing_public_key: b64(keys.signingPublicKey),
    fingerprint: keys.fingerprint,
    signature: b64(keys.signature),
    pq: keys.pq
      ? {
          signing_public_key: b64(keys.pq.signingPublicKey),
          signature: b64(keys.pq.signature),
          fingerprint: keys.pq.fingerprint,
        }
      : null,
    usable_from: keys.usableFrom.toISOString(),
    created_at: keys.createdAt.toISOString(),
  };
}
