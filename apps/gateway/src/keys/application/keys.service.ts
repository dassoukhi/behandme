import { Inject, Injectable } from "@nestjs/common";
import { KeysRotated } from "@lib/contracts";
import {
  type Clock,
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from "@lib/kernel";
import { TrustService } from "../../users/application/trust.service.js";
import {
  assertWellFormed,
  assertWellFormedPq,
  type FactorVerificationAge,
  fingerprintInput,
  type KeySubmission,
  type PqKey,
  type PqSubmission,
  pqFingerprintInput,
  pqRegistrationStatement,
  type RegisteredKeys,
  recentlyVerified,
  registrationStatement,
  ReverificationRequired,
  splitComposite,
} from "../domain/keys.js";
import {
  KEY_CRYPTOGRAPHY,
  KEY_HOLDER_DIRECTORY,
  KEY_QUARANTINE,
  KEY_REPOSITORY,
  KEYS_UNIT_OF_WORK,
  type KeyCryptography,
  type KeyHolderDirectory,
  type KeyRepository,
  type KeysUnitOfWork,
} from "./ports.js";

export const KEYS_CLOCK = Symbol("KeysClock");

@Injectable()
export class KeysService {
  constructor(
    @Inject(KEY_REPOSITORY) private readonly keys: KeyRepository,
    @Inject(KEY_CRYPTOGRAPHY) private readonly crypto: KeyCryptography,
    @Inject(KEYS_CLOCK) private readonly clock: Clock,
    private readonly trust: TrustService,
    @Inject(KEYS_UNIT_OF_WORK) private readonly unitOfWork: KeysUnitOfWork,
    @Inject(KEY_HOLDER_DIRECTORY) private readonly holders: KeyHolderDirectory,
    @Inject(KEY_QUARANTINE) private readonly quarantineMs: number,
  ) {}

  async mine(me: string): Promise<RegisteredKeys> {
    const keys = await this.keys.find(me);
    if (!keys) throw new NotFoundError("No keys registered yet");
    return keys;
  }

  /**
   * First registration (version 1): usable at once. The signature proves the holder of the private
   * signing key chose these keys for this account; a reset of lost keys is a separate, guarded action.
   */
  async register(
    me: string,
    submission: KeySubmission,
  ): Promise<RegisteredKeys> {
    if (submission.keyVersion !== 1) {
      throw new InvalidInputError("A first registration has key_version 1");
    }
    const now = this.clock.now();
    const keys = { ...this.signedKeys(me, submission), usableFrom: now };
    if (!(await this.keys.insert(keys))) {
      throw new ConflictError("Keys are already registered for this account");
    }
    return { ...keys, createdAt: now };
  }

  /**
   * Replaces lost or compromised keys by new ones, signed by them, with the next key version. Needs a
   * session verified again a moment ago (`fva`): a stolen session alone cannot do it. Others may use
   * the new keys only after the quarantine; the user and the people who trust them are told at once.
   */
  async reset(
    me: string,
    submission: KeySubmission,
    fva: FactorVerificationAge | null,
  ): Promise<RegisteredKeys> {
    if (!recentlyVerified(fva)) throw new ReverificationRequired();
    const signed = this.signedKeys(me, submission);
    const holder = await this.holders.describe(me);
    return this.unitOfWork.run(async ({ keys, transfers, backups, events }) => {
      const current = await keys.find(me);
      if (!current) {
        throw new NotFoundError("No keys to reset: register them instead");
      }
      if (submission.keyVersion !== current.keyVersion + 1) {
        throw new ConflictError(
          `New keys must have key_version ${current.keyVersion + 1}`,
        );
      }
      if (signed.fingerprint === current.fingerprint) {
        throw new InvalidInputError("These are already the account's keys");
      }
      const now = this.clock.now();
      const next = {
        ...signed,
        usableFrom: new Date(now.getTime() + this.quarantineMs),
        createdAt: now,
      };
      if (!(await keys.replace(current.keyVersion, next, "reset"))) {
        throw new ConflictError("The keys changed meanwhile: try again");
      }
      // A transfer under way, or the passkey backup, would hand a new phone the keys just replaced.
      await transfers.deleteForUser(me);
      await backups.deleteForUser(me);
      await events.publish(
        KeysRotated.create({
          userId: me,
          keyVersion: next.keyVersion,
          usableFrom: next.usableFrom.toISOString(),
          userName: holder.name,
          trusterIds: holder.trusterIds,
        }),
      );
      return next;
    });
  }

  /**
   * Gives the current keys their post-quantum signing key (ML-DSA-65), signed by them and by itself. No
   * reverification and no quarantine: only the holder of the registered keys can sign it, and the keys others
   * encrypt to do not change. Sent again, the same key is accepted as it is; a version never takes another one.
   */
  async addPq(
    me: string,
    keyVersion: number,
    submission: PqSubmission,
  ): Promise<RegisteredKeys> {
    assertWellFormedPq(submission);
    const current = await this.keys.find(me);
    if (!current) throw new NotFoundError("No keys registered yet");
    if (current.keyVersion !== keyVersion) {
      throw new ConflictError("The keys changed meanwhile");
    }
    const pq = this.signedPq(me, current, submission);
    if (current.pq) {
      if (current.pq.fingerprint === pq.fingerprint) return current;
      throw new ConflictError("These keys already have their post-quantum key");
    }
    if (!(await this.keys.addPq(me, keyVersion, pq))) {
      // Another request added it, or a reset replaced the keys, meanwhile: say which.
      return this.addPq(me, keyVersion, submission);
    }
    return { ...current, pq };
  }

  /**
   * The post-quantum key `me` is about to add to their current keys, checked as `addPq` checks it but not stored:
   * the countersignatures of their envelopes are checked with it first (contracts facade).
   */
  async pendingPq(
    me: string,
    keyVersion: number,
    submission: PqSubmission,
  ): Promise<PqKey> {
    assertWellFormedPq(submission);
    const current = await this.keys.find(me);
    if (!current) throw new NotFoundError("No keys registered yet");
    if (current.keyVersion !== keyVersion) {
      throw new ConflictError("The keys changed meanwhile");
    }
    return this.signedPq(me, current, submission);
  }

  /** Well-formed keys that `me` signed for this account and version, with their fingerprint. */
  private signedKeys(me: string, submission: KeySubmission) {
    assertWellFormed(submission);
    const statement = this.crypto.canonicalJson(
      registrationStatement(
        me,
        submission.keyVersion,
        this.crypto.toBase64(submission.kemPublicKey),
        this.crypto.toBase64(submission.signingPublicKey),
      ),
    );
    if (
      !this.crypto.verifyEd25519(
        submission.signingPublicKey,
        statement,
        submission.signature,
      )
    ) {
      throw new InvalidInputError("The registration signature does not verify");
    }
    const { pq: pqSubmission, ...classical } = submission;
    return {
      userId: me,
      ...classical,
      fingerprint: this.crypto.sha256Hex(
        fingerprintInput(submission.kemPublicKey, submission.signingPublicKey),
      ),
      pq: pqSubmission ? this.signedPq(me, submission, pqSubmission) : null,
    };
  }

  /**
   * A post-quantum key that both keys signed for this account and version: the Ed25519 half by the classical
   * signing key, the ML-DSA-65 half by the post-quantum key itself.
   */
  private signedPq(
    me: string,
    keys: Pick<
      RegisteredKeys,
      "keyVersion" | "kemPublicKey" | "signingPublicKey"
    >,
    submission: PqSubmission,
  ): PqKey {
    const statement = this.crypto.canonicalJson(
      pqRegistrationStatement(
        me,
        keys.keyVersion,
        this.crypto.toBase64(keys.kemPublicKey),
        this.crypto.toBase64(keys.signingPublicKey),
        this.crypto.toBase64(submission.signingPublicKey),
      ),
    );
    const halves = splitComposite(submission.signature);
    if (
      !this.crypto.verifyEd25519(
        keys.signingPublicKey,
        statement,
        halves.ed25519,
      ) ||
      !this.crypto.verifyMlDsa65(
        submission.signingPublicKey,
        statement,
        halves.pq,
      )
    ) {
      throw new InvalidInputError(
        "The post-quantum key's signature does not verify",
      );
    }
    return {
      signingPublicKey: submission.signingPublicKey,
      signature: submission.signature,
      fingerprint: this.crypto.sha256Hex(
        pqFingerprintInput(
          keys.kemPublicKey,
          keys.signingPublicKey,
          submission.signingPublicKey,
        ),
      ),
    };
  }

  /**
   * The current keys of a contract's participants, for the contracts facade only: taking part in the
   * same contract (which handover checked) is reason enough to see them. Users without keys are absent.
   */
  participants(ids: string[]): Promise<RegisteredKeys[]> {
    return this.keys.findMany([...new Set(ids)]);
  }

  /** The keys a user had at `keyVersion` (e.g. the owner's keys that signed a manifest). */
  atVersion(
    userId: string,
    keyVersion: number,
  ): Promise<RegisteredKeys | null> {
    return this.keys.findVersion(userId, keyVersion);
  }

  /**
   * Public keys of the users among `ids` that `me` may encrypt to or check: themselves, the users they
   * trust and those who trust them. Users without keys are left out.
   */
  async visible(me: string, ids: string[]): Promise<RegisteredKeys[]> {
    const unique = [...new Set(ids)].slice(0, 50);
    const others = unique.filter((id) => id !== me);
    const [trusted, trusting] = await Promise.all([
      this.trust.trustedAmong(me, others),
      this.trust.whoTrusts(me, others),
    ]);
    const allowed = unique.filter(
      (id) => id === me || trusted.has(id) || trusting.has(id),
    );
    return this.keys.findMany(allowed);
  }
}
