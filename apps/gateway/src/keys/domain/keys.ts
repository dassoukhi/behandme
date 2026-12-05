import { InvalidInputError } from "@lib/kernel";

export {
  type FactorVerificationAge,
  recentlyVerified,
  RESET_REVERIFICATION,
  ReverificationRequired,
} from "../../auth/domain/reverification.js";

// Public end-to-end keys (the app's docs/crypto-protocol.md, "Identity keys"). The server stores them and
// checks that the user signed them; it never sees a private key.

export const KEM_PUBLIC_KEY_LENGTH = 1216; // X-Wing
export const SIGNING_PUBLIC_KEY_LENGTH = 32; // Ed25519
export const SIGNATURE_LENGTH = 64;
export const PQ_PUBLIC_KEY_LENGTH = 1952; // ML-DSA-65 (FIPS 204)
export const PQ_SIGNATURE_LENGTH = 3309;
/** Ed25519 ‖ ML-DSA-65 over the same statement: how both keys sign the post-quantum key. */
export const COMPOSITE_SIGNATURE_LENGTH =
  SIGNATURE_LENGTH + PQ_SIGNATURE_LENGTH;

/**
 * The post-quantum signing key of a key version (ML-DSA-65), added once and never changed: signed by the classical
 * keys and by itself (`signature`, composite), with the fingerprint of the three keys.
 */
export interface PqKey {
  signingPublicKey: Uint8Array;
  signature: Uint8Array;
  fingerprint: string;
}

export interface RegisteredKeys {
  userId: string;
  keyVersion: number;
  kemPublicKey: Uint8Array;
  signingPublicKey: Uint8Array;
  /** Of the classical keys (X-Wing, Ed25519): what manifests name. Unchanged when the post-quantum key comes. */
  fingerprint: string;
  signature: Uint8Array;
  /** Null until the phone added it (keys registered by an app from before it). */
  pq: PqKey | null;
  usableFrom: Date;
  createdAt: Date;
}

export interface PqSubmission {
  signingPublicKey: Uint8Array;
  /** Ed25519 ‖ ML-DSA-65 over pqRegistrationStatement(). */
  signature: Uint8Array;
}

export interface KeySubmission {
  keyVersion: number;
  kemPublicKey: Uint8Array;
  signingPublicKey: Uint8Array;
  signature: Uint8Array;
  /** The post-quantum key, registered with the others (an app from before it sends none). */
  pq?: PqSubmission;
}

/** Sizes only; the signature is checked against the statement below. */
export function assertWellFormed(submission: KeySubmission): void {
  if (submission.kemPublicKey.length !== KEM_PUBLIC_KEY_LENGTH) {
    throw new InvalidInputError(
      "kem_public_key must be an X-Wing public key (1216 bytes)",
    );
  }
  if (submission.signingPublicKey.length !== SIGNING_PUBLIC_KEY_LENGTH) {
    throw new InvalidInputError(
      "signing_public_key must be an Ed25519 public key (32 bytes)",
    );
  }
  if (submission.signature.length !== SIGNATURE_LENGTH) {
    throw new InvalidInputError(
      "signature must be an Ed25519 signature (64 bytes)",
    );
  }
  if (submission.pq) assertWellFormedPq(submission.pq);
}

export function assertWellFormedPq(pq: PqSubmission): void {
  if (pq.signingPublicKey.length !== PQ_PUBLIC_KEY_LENGTH) {
    throw new InvalidInputError(
      `pq_signing_public_key must be an ML-DSA-65 public key (${PQ_PUBLIC_KEY_LENGTH} bytes)`,
    );
  }
  if (pq.signature.length !== COMPOSITE_SIGNATURE_LENGTH) {
    throw new InvalidInputError(
      `pq_signature must be an Ed25519 and an ML-DSA-65 signature (${COMPOSITE_SIGNATURE_LENGTH} bytes)`,
    );
  }
}

/** The Ed25519 and ML-DSA-65 halves of a composite signature (sizes checked by assertWellFormedPq). */
export function splitComposite(signature: Uint8Array): {
  ed25519: Uint8Array;
  pq: Uint8Array;
} {
  return {
    ed25519: signature.subarray(0, SIGNATURE_LENGTH),
    pq: signature.subarray(SIGNATURE_LENGTH),
  };
}

/** An ML-DSA-65 signature next to an Ed25519 one (key proof, backup, manifest): its size only. */
export function assertPqSignature(signature: Uint8Array, field: string): void {
  if (signature.length !== PQ_SIGNATURE_LENGTH) {
    throw new InvalidInputError(
      `${field} must be an ML-DSA-65 signature (${PQ_SIGNATURE_LENGTH} bytes)`,
    );
  }
}

/** What the user signs (canonical JSON, RFC 8785): binds the keys to the account and the version. */
export function registrationStatement(
  userId: string,
  keyVersion: number,
  kemPublicKeyBase64: string,
  signingPublicKeyBase64: string,
) {
  return {
    type: "behyndme/v1/key-registration",
    user_id: userId,
    key_version: keyVersion,
    kem_public_key: kemPublicKeyBase64,
    signing_public_key: signingPublicKeyBase64,
  };
}

/**
 * What adds the post-quantum key to a key version: both keys sign it, the classical ones vouching for it. Its own
 * type, so that neither signature serves as a v1 registration.
 */
export function pqRegistrationStatement(
  userId: string,
  keyVersion: number,
  kemPublicKeyBase64: string,
  signingPublicKeyBase64: string,
  pqSigningPublicKeyBase64: string,
) {
  return {
    type: "behyndme/v2/key-registration",
    user_id: userId,
    key_version: keyVersion,
    kem_public_key: kemPublicKeyBase64,
    signing_public_key: signingPublicKeyBase64,
    pq_signing_public_key: pqSigningPublicKeyBase64,
  };
}

/** Each part prefixed by its 4-byte big-endian length; SHA-256 of it is the fingerprint. */
export function fingerprintInput(
  kemPublicKey: Uint8Array,
  signingPublicKey: Uint8Array,
): Uint8Array {
  return lengthPrefixed([
    new TextEncoder().encode("behyndme/v1/fingerprint"),
    kemPublicKey,
    signingPublicKey,
  ]);
}

/** The same with the post-quantum key: SHA-256 of it is the fingerprint of the three keys. */
export function pqFingerprintInput(
  kemPublicKey: Uint8Array,
  signingPublicKey: Uint8Array,
  pqSigningPublicKey: Uint8Array,
): Uint8Array {
  return lengthPrefixed([
    new TextEncoder().encode("behyndme/v2/fingerprint"),
    kemPublicKey,
    signingPublicKey,
    pqSigningPublicKey,
  ]);
}

function lengthPrefixed(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    new DataView(out.buffer).setUint32(offset, part.length);
    out.set(part, offset + 4);
    offset += 4 + part.length;
  }
  return out;
}

// --- Reset ----------------------------------------------------------------------------------------

/**
 * New keys after a reset are usable by others only after this delay: whoever reset them may not be the
 * account's owner (stolen session), who is alerted and has this long to react.
 */
export const KEY_QUARANTINE_MS = 72 * 3_600_000;

/**
 * The quarantine, from KEY_QUARANTINE_SECONDS_OVERRIDE (to test resets without waiting 72 h): refused in
 * production, where the quarantine is what protects an account whose session was stolen.
 */
export function keyQuarantineMs(
  override: string | undefined,
  nodeEnv: string | undefined,
): number {
  if (override === undefined || override === "") return KEY_QUARANTINE_MS;
  if (nodeEnv === "production") {
    throw new Error("KEY_QUARANTINE_SECONDS_OVERRIDE is refused in production");
  }
  const seconds = Number(override);
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw new Error(
      "KEY_QUARANTINE_SECONDS_OVERRIDE must be a whole number of seconds",
    );
  }
  return seconds * 1000;
}
