import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  type KeyBackupSubmission,
  keyBackupStatement,
} from "../domain/backup.js";
import { keyProofStatement } from "../domain/care.js";
import {
  type KeySubmission,
  type PqSubmission,
  pqRegistrationStatement,
  registrationStatement,
} from "../domain/keys.js";
import { nodeKeyCryptography } from "../infrastructure/node-key-cryptography.js";

/**
 * A key pair made here (node:crypto) and its submission, signed for `userId` and `keyVersion`; with `withPq`, its
 * post-quantum key (ML-DSA-65) too, signed by both keys as the app does.
 */
export function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signing = new Uint8Array(
    publicKey.export({ format: "der", type: "spki" }).subarray(-32),
  );
  const kem = new Uint8Array(randomBytes(1216));
  const pqPair = generateKeyPairSync("ml-dsa-65");
  const pqKey = new Uint8Array(
    pqPair.publicKey.export({ format: "raw-public" }),
  );
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
  /** The post-quantum key, signed by these keys and by itself. */
  const pq = (userId: string, keyVersion: number): PqSubmission => {
    const statement = nodeKeyCryptography.canonicalJson(
      pqRegistrationStatement(
        userId,
        keyVersion,
        b64(kem),
        b64(signing),
        b64(pqKey),
      ),
    );
    return {
      signingPublicKey: pqKey,
      signature: new Uint8Array([
        ...sign(null, statement, privateKey),
        ...sign(null, statement, pqPair.privateKey),
      ]),
    };
  };
  /** ML-DSA-65 by the post-quantum key over a statement. */
  const pqSign = (statement: Uint8Array) =>
    new Uint8Array(sign(null, statement, pqPair.privateKey));
  const submit = (
    userId: string,
    keyVersion: number,
    withPq = false,
  ): KeySubmission => {
    const statement = nodeKeyCryptography.canonicalJson(
      registrationStatement(
        userId,
        keyVersion,
        Buffer.from(kem).toString("base64"),
        Buffer.from(signing).toString("base64"),
      ),
    );
    return {
      keyVersion,
      kemPublicKey: kem,
      signingPublicKey: signing,
      signature: new Uint8Array(sign(null, statement, privateKey)),
      ...(withPq ? { pq: pq(userId, keyVersion) } : {}),
    };
  };
  const prove = (userId: string, keyVersion: number, day: string) => {
    const statement = nodeKeyCryptography.canonicalJson(
      keyProofStatement(userId, keyVersion, day),
    );
    return {
      keyVersion,
      day,
      signature: new Uint8Array(sign(null, statement, privateKey)),
      pqSignature: pqSign(statement),
    };
  };
  /** A passkey backup of these keys, as the phone signs it (the box is whatever the test passes). */
  const backUp = (
    userId: string,
    keyVersion: number,
    backup: {
      credentialId: string;
      box: Uint8Array;
      madeAt: string;
      synced?: boolean;
    },
  ): KeyBackupSubmission => {
    const { credentialId, box, madeAt, synced = true } = backup;
    const statement = nodeKeyCryptography.canonicalJson(
      keyBackupStatement(
        userId,
        keyVersion,
        credentialId,
        synced,
        madeAt,
        nodeKeyCryptography.sha256Hex(box),
      ),
    );
    return {
      keyVersion,
      credentialId,
      synced,
      madeAt,
      box,
      signature: new Uint8Array(sign(null, statement, privateKey)),
      pqSignature: pqSign(statement),
    };
  };
  return Object.assign(submit, { prove, backUp, pq });
}
