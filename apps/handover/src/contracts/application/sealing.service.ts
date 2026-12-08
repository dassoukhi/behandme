import { Inject, Injectable } from "@nestjs/common";
import {
  type ContractRecord,
  ContractSealed,
  type SealedMaterial,
} from "@lib/contracts";
import {
  type Clock,
  ConflictError,
  InvalidInputError,
  NotFoundError,
} from "@lib/kernel";
import { contractSealed } from "../domain/audit-events.js";
import { type Contract, type Role, roleOf } from "../domain/contract.js";
import { assertAllowed } from "../domain/lifecycle.js";
import {
  checkPqSignature,
  checkSeal,
  type Manifest,
  namedForTheFirstTime,
  type RegisteredKey,
  type SealRequest,
} from "../domain/sealing.js";
import { revokeContract } from "./endings.js";
import { attachFiles } from "./files.js";
import { recordsFor } from "./records.js";
import {
  CLOCK,
  HANDOVER_STORES,
  type HandoverStore,
  type HandoverStores,
  SEAL_CRYPTO,
  type SealCrypto,
} from "./ports.js";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/**
 * Sealed contracts: storing what the owner's phone sealed (after checking it), handing each participant
 * only what their role may have, and revoking. The server never holds anything that opens a secret.
 */
@Injectable()
export class SealingService {
  constructor(
    @Inject(HANDOVER_STORES) private readonly stores: HandoverStores,
    @Inject(SEAL_CRYPTO) private readonly crypto: SealCrypto,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * `keys`: the current public keys of the owner and of every participant named in the request, given
   * by the gateway (which owns them). `fileIds`: every file the envelope now holds; its others are erased.
   */
  async seal(
    me: string,
    id: string,
    request: SealRequest,
    keys: ReadonlyMap<string, RegisteredKey>,
    fileIds: string[] = [],
  ): Promise<ContractRecord> {
    return this.stores.transaction(async (store) => {
      const { contract, role } = await visible(store, me, id);
      assertAllowed("seal", contract, role);
      const { manifest, manifestText, manifestPqSignature } = checkSeal(
        contract,
        request,
        keys,
        this.crypto,
        this.clock.now(),
      );
      const sealing = {
        sealedVersion: manifest.version,
        envelope: request.envelope,
        envelopeHash: manifest.envelope_hash,
        manifestText,
        manifestSignature: request.manifestSignature,
        manifestPqSignature,
        ownerWrap: request.ownerWrap,
        ownerKeyVersion: manifest.owner.key_version,
        shares: request.shares,
      };
      const updated = await store.contracts.markSealed(
        id,
        {
          sealedVersion: sealing.sealedVersion,
          accessorId: request.accessorId,
          validatorIds: request.validatorIds,
        },
        request.expectedVersion,
      );
      if (!updated)
        throw new ConflictError(
          "The contract changed meanwhile: reload it and seal again",
        );
      await store.sealings.replace(id, sealing);
      await attachFiles(store, updated, fileIds, this.clock.now());
      // Someone named in it should know it, and what their role is: a validator to keep their keys, the accessor
      // that it is not for now. Told when named, not at each re-seal.
      const { newAccessor, newValidatorIds } = namedForTheFirstTime(
        contract,
        request,
      );
      if (newAccessor || newValidatorIds.length > 0) {
        await store.events.publish(
          ContractSealed.create({
            contractId: id,
            category: contract.category,
            ownerId: contract.ownerId,
            accessorId: request.accessorId,
            newAccessor,
            newValidatorIds,
            validatorCount: request.validatorIds.length,
            threshold: manifest.threshold,
            contestDays: contract.contestDays,
            incapacityAllowed: contract.incapacityAllowed,
          }),
        );
      }
      await store.audit.append(
        id,
        me,
        contractSealed({
          sealedVersion: sealing.sealedVersion,
          envelopeHash: sealing.envelopeHash,
          threshold: manifest.threshold,
          accessorId: request.accessorId,
          validatorIds: request.validatorIds,
        }),
      );
      return (await recordsFor(store, me, [updated], this.clock.now()))[0];
    });
  }

  /**
   * The owner gets the envelope and their copy of the key; a validator their share; the accessor only
   * the manifest until release (phase 5). Everyone gets the signed manifest, to check it.
   */
  async material(me: string, id: string): Promise<SealedMaterial> {
    const { contract, role } = await visible(this.stores.root, me, id);
    const sealing = await this.stores.root.sealings.find(id);
    if (!sealing || contract.status === "revoked") {
      throw new NotFoundError("This contract is not sealed");
    }
    const material: SealedMaterial = {
      sealed_version: sealing.sealedVersion,
      manifest: JSON.parse(sealing.manifestText) as Record<string, unknown>,
      manifest_signature: b64(sealing.manifestSignature),
      manifest_pq_signature: sealing.manifestPqSignature
        ? b64(sealing.manifestPqSignature)
        : null,
    };
    if (role === "owner") {
      material.envelope = b64(sealing.envelope);
      material.owner_wrap = b64(sealing.ownerWrap);
    }
    if (role === "validator") {
      const share = sealing.shares.find((s) => s.userId === me)!;
      material.share = {
        index: share.index,
        key_version: share.keyVersion,
        wrap: b64(share.wrap),
      };
    }
    return material;
  }

  /**
   * The owner's phone signs, with their post-quantum key, the manifest of a sealing made before their keys had one:
   * nothing is encrypted again, and from then on the participants' phones require both signatures. `ownerKey`: the
   * owner's current keys, from the gateway. Sent again, it changes nothing.
   */
  async countersign(
    me: string,
    id: string,
    sealedVersion: number,
    signature: Uint8Array,
    ownerKey: RegisteredKey,
  ): Promise<void> {
    const { contract, role } = await visible(this.stores.root, me, id);
    if (role !== "owner") {
      throw new NotFoundError("Contract not found");
    }
    const sealing = await this.stores.root.sealings.find(id);
    if (!sealing || contract.status === "revoked") {
      throw new NotFoundError("This contract is not sealed");
    }
    if (sealing.sealedVersion !== sealedVersion) {
      throw new ConflictError(
        "The contract was sealed again meanwhile: reload it",
      );
    }
    const manifest = JSON.parse(sealing.manifestText) as Manifest;
    if (manifest.owner.key_version !== ownerKey.keyVersion) {
      throw new ConflictError(
        "Sealed with other keys: only a new sealing can be signed by these",
      );
    }
    if (!ownerKey.pqSigningPublicKey) {
      throw new InvalidInputError(
        "Add the post-quantum key to your keys first",
      );
    }
    checkPqSignature(
      sealing.manifestText,
      signature,
      ownerKey.pqSigningPublicKey,
      this.crypto,
    );
    if (sealing.manifestPqSignature) return;
    if (
      !(await this.stores.root.sealings.countersign(
        id,
        sealedVersion,
        signature,
      ))
    ) {
      throw new ConflictError(
        "The contract was sealed again meanwhile: reload it",
      );
    }
  }

  /** Deletes every ciphertext, files included: from now on nobody, the accessor included, can open the secret. */
  async revoke(
    me: string,
    id: string,
    expectedVersion: number,
  ): Promise<ContractRecord> {
    return this.stores.transaction(async (store) => {
      const { contract, role } = await visible(store, me, id);
      assertAllowed("revoke", contract, role);
      if (contract.version !== expectedVersion) {
        throw new ConflictError(
          "The contract changed meanwhile: reload it and try again",
        );
      }
      const updated = await revokeContract(store, contract, {
        actor: me,
        reason: "owner",
        at: this.clock.now(),
      });
      return (await recordsFor(store, me, [updated], this.clock.now()))[0];
    });
  }
}

async function visible(
  store: HandoverStore,
  me: string,
  id: string,
): Promise<{ contract: Contract; role: Role }> {
  const contract = await store.contracts.find(id);
  const role = contract ? roleOf(contract, me) : null;
  if (!contract || !role) throw new NotFoundError("Contract not found");
  return { contract, role };
}
