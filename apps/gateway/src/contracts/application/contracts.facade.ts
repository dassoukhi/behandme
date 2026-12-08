import { Inject, Injectable } from "@nestjs/common";
import type {
  AuditEvent,
  ChainVerification,
  ClaimReason,
  ContractChanges,
  ContractRecord,
  CountersignBody,
  DecisionBody,
  PendingPqKey,
  NewContract,
  RegisteredKeyRecord,
  ReleasePackage,
  ReservedFile,
  SealedMaterial,
  SealRequestBody,
} from "@lib/contracts";
import { ConflictError, InvalidInputError } from "@lib/kernel";
import {
  HANDOVER_CLIENT,
  type HandoverClient,
} from "../../handover/application/handover-client.js";
import { KeyCareService } from "../../keys/application/key-care.service.js";
import { KeysService } from "../../keys/application/keys.service.js";
import {
  type PublicKeys,
  toPublicKeys,
} from "../../keys/application/public-keys.js";
import type { ValidatorKeyState } from "../../keys/domain/care.js";
import type { PqSubmission, RegisteredKeys } from "../../keys/domain/keys.js";
import type { Profile } from "../../users/domain/profile.js";
import { ProfileService } from "../../users/application/profile.service.js";
import { TrustService } from "../../users/application/trust.service.js";

/** A validator's key state, or `left`: they refused their role or deleted their account. */
export type ValidatorHealthState = ValidatorKeyState | "left";

/**
 * How many validators could still approve a claim: they have not left, and their keys are those the contract was
 * sealed for.
 */
export interface Health {
  usable: number;
  total: number;
  threshold: number;
  /** Owner only: how far they can count on each validator. */
  validators?: { user_id: string; state: ValidatorHealthState }[];
}

/** A contract with its participants' profiles, as the caller may see them. */
export type ContractView = Omit<ContractRecord, "sealed_validators"> & {
  owner: Profile | null;
  accessor: Profile | null;
  /** In the order of `validator_ids`; a profile that no longer exists is left out. */
  validators_list: Profile[];
  /** Null while never sealed. */
  health: Health | null;
};
/** The same as a listed contract: the list shows every participant too (their avatars on each card). */
export type ContractDetail = ContractView;

/** Sealed material, with the keys the caller's phone needs to check and use it. */
export type SealedMaterialView = SealedMaterial & {
  /** The owner's keys that signed the manifest (current or retired). */
  owner_keys: PublicKeys | null;
  /** Validator only: the accessor's current keys, to re-wrap a share for them. */
  accessor_keys?: PublicKeys | null;
};

export type ReleasePackageView = ReleasePackage & {
  owner_keys: PublicKeys | null;
};

/**
 * The app's contract routes. Handover owns contracts and their rules; the gateway adds what it owns:
 * the participants must be people the caller trusts, and profiles follow the visibility rule.
 */
@Injectable()
export class ContractsFacade {
  constructor(
    @Inject(HANDOVER_CLIENT) private readonly handover: HandoverClient,
    private readonly profiles: ProfileService,
    private readonly trust: TrustService,
    private readonly keys: KeysService,
    private readonly keyCare: KeyCareService,
  ) {}

  async list(me: string): Promise<ContractView[]> {
    const records = await this.handover.list(me);
    const [profiles, health] = await Promise.all([
      this.profiles.visibleProfiles(
        me,
        records.flatMap((r) => [r.owner_id, r.accessor_id, ...r.validator_ids]),
      ),
      this.health(me, records),
    ]);
    return records.map((record) => view(record, profiles, health));
  }

  async get(me: string, id: string): Promise<ContractDetail> {
    return this.detail(me, await this.handover.get(me, id));
  }

  async create(me: string, contract: NewContract): Promise<ContractDetail> {
    await this.assertTrusted(me, [
      contract.accessor_id,
      ...contract.validator_ids,
    ]);
    return this.detail(me, await this.handover.create(me, contract));
  }

  /**
   * Seals (or re-seals) on the owner's behalf: the participants must still be people they trust, and
   * handover receives everyone's current registered keys to check the signed manifest against them. An owner whose
   * keys have no post-quantum key yet sends the one they are about to add (`pending`, checked against their current
   * keys): the manifest's ML-DSA-65 signature is then checked with it and kept, so that no sealing is left with
   * Ed25519 alone once the key is registered, whichever request lands first.
   */
  async seal(
    me: string,
    id: string,
    sealing: SealRequestBody & Partial<PendingPqKey>,
  ): Promise<ContractDetail> {
    const {
      pq_signing_public_key: pendingKey,
      pq_key_signature: pendingSignature,
      ...request
    } = sealing;
    const participants = [sealing.accessor_id, ...sealing.validator_ids];
    await this.assertTrusted(me, participants);
    const keys = await this.keys.visible(me, [me, ...participants]);
    const missing = [me, ...participants].filter(
      (id) => !keys.some((k) => k.userId === id),
    );
    if (missing.length) {
      throw new InvalidInputError(
        `Everyone must have activated their keys first (missing: ${missing.join(", ")})`,
      );
    }
    const records = keys.map(registeredKeyRecord);
    const owner = keys.find((k) => k.userId === me)!;
    if (!owner.pq && pendingKey && pendingSignature) {
      const pending = await this.keys.pendingPq(
        me,
        owner.keyVersion,
        pqSubmission(pendingKey, pendingSignature),
      );
      const i = records.findIndex((r) => r.user_id === me);
      records[i] = {
        ...records[i],
        pq_signing_public_key: Buffer.from(pending.signingPublicKey).toString(
          "base64",
        ),
      };
    }
    return this.detail(me, await this.handover.seal(me, id, request, records));
  }

  reserveFiles(
    me: string,
    id: string,
    sizes: number[],
  ): Promise<ReservedFile[]> {
    return this.handover.reserveFiles(me, id, sizes);
  }

  putFilePart(
    me: string,
    id: string,
    fileId: string,
    part: number,
    bytes: Uint8Array,
  ): Promise<void> {
    return this.handover.putFilePart(me, id, fileId, part, bytes);
  }

  filePart(
    me: string,
    id: string,
    fileId: string,
    part: number,
  ): Promise<Uint8Array> {
    return this.handover.filePart(me, id, fileId, part);
  }

  /**
   * The owner's post-quantum signature of a sealing made before their keys had it, checked with the key they are
   * about to add (`pending`, signed by their current keys and by itself): the phone countersigns every envelope
   * first, then adds the key. Only before it is registered: afterwards a sealing carries both signatures from the
   * start, and a phone that would still sign manifests on request would sign whatever a forged Ed25519 vouched for.
   */
  async countersign(
    me: string,
    id: string,
    body: CountersignBody & Partial<PendingPqKey>,
  ): Promise<void> {
    const keys = await this.keys.mine(me);
    if (keys.pq) {
      throw new ConflictError(
        "These keys have their post-quantum key: a sealing is signed with it when made",
      );
    }
    if (!body.pq_signing_public_key || !body.pq_key_signature) {
      throw new InvalidInputError(
        "pq_signing_public_key and pq_key_signature are required: the key about to be added",
      );
    }
    const pending = await this.keys.pendingPq(
      me,
      keys.keyVersion,
      pqSubmission(body.pq_signing_public_key, body.pq_key_signature),
    );
    const ownerKey = {
      ...registeredKeyRecord(keys),
      pq_signing_public_key: Buffer.from(pending.signingPublicKey).toString(
        "base64",
      ),
    };
    await this.handover.countersign(
      me,
      id,
      { sealed_version: body.sealed_version, pq_signature: body.pq_signature },
      ownerKey,
    );
  }

  /**
   * Gives the caller's keys their post-quantum key, once every envelope they sealed with these keys carries its
   * ML-DSA-65 signature: from then on the participants' phones require it, and an envelope without it could not be
   * handed over if its owner never opened the app again.
   */
  async addPqKey(
    me: string,
    keyVersion: number,
    pq: PendingPqKey,
  ): Promise<RegisteredKeys> {
    const unsigned = (await this.handover.list(me)).filter(
      (r) =>
        r.owner_id === me &&
        r.manifest_pq_signed === false &&
        r.sealed_owner_key_version === keyVersion,
    );
    if (unsigned.length) {
      throw new ConflictError(
        `Countersign these envelopes first: ${unsigned.map((r) => r.id).join(", ")}`,
      );
    }
    return this.keys.addPq(
      me,
      keyVersion,
      pqSubmission(pq.pq_signing_public_key, pq.pq_key_signature),
    );
  }

  /** Handover hands out what the caller's role may have; the gateway adds the keys to check it with. */
  async sealed(me: string, id: string): Promise<SealedMaterialView> {
    const material = await this.handover.sealed(me, id);
    const manifest = material.manifest as {
      owner?: { user_id: string; key_version: number };
      accessor?: { user_id: string };
    };
    const ownerKeys = await this.ownerKeys(manifest);
    if (!material.share || !manifest.accessor) {
      return { ...material, owner_keys: ownerKeys };
    }
    const [accessor] = await this.keys.participants([
      manifest.accessor.user_id,
    ]);
    return {
      ...material,
      owner_keys: ownerKeys,
      accessor_keys: accessor ? toPublicKeys(accessor) : null,
    };
  }

  /** The accessor or a validator asks for the release. */
  async fileClaim(
    me: string,
    id: string,
    reason: ClaimReason,
    statement?: string,
  ): Promise<ContractDetail> {
    return this.detail(
      me,
      await this.handover.fileClaim(me, id, reason, statement),
    );
  }

  /** "I'm here": the owner stops the claim. */
  async cancelClaim(
    me: string,
    id: string,
    claimId: string,
  ): Promise<ContractDetail> {
    return this.detail(me, await this.handover.cancelClaim(me, id, claimId));
  }

  async withdrawClaim(
    me: string,
    id: string,
    claimId: string,
  ): Promise<ContractDetail> {
    return this.detail(me, await this.handover.withdrawClaim(me, id, claimId));
  }

  /**
   * A validator's decision. An approval was wrapped to the accessor's keys: handover checks it against
   * their current registered keys, which the gateway owns.
   */
  async decide(
    me: string,
    id: string,
    claimId: string,
    decision: DecisionBody,
  ): Promise<ContractDetail> {
    let accessorKey: RegisteredKeyRecord | null = null;
    if (decision.approve) {
      const contract = await this.handover.get(me, id);
      const [keys] = await this.keys.participants([contract.accessor_id]);
      accessorKey = keys ? registeredKeyRecord(keys) : null;
    }
    return this.detail(
      me,
      await this.handover.decide(me, id, claimId, decision, accessorKey),
    );
  }

  /** The accessor or a validator refuses their role; the owner is told, the contract is no longer theirs. */
  leave(me: string, id: string): Promise<void> {
    return this.handover.leave(me, id);
  }

  /** The accessor's download once released, with the owner's keys to check the manifest. */
  async release(me: string, id: string): Promise<ReleasePackageView> {
    const pack = await this.handover.release(me, id);
    return {
      ...pack,
      owner_keys: await this.ownerKeys(
        pack.manifest as { owner?: { user_id: string; key_version: number } },
      ),
    };
  }

  private async ownerKeys(manifest: {
    owner?: { user_id: string; key_version: number };
  }): Promise<PublicKeys | null> {
    if (!manifest.owner) return null;
    const keys = await this.keys.atVersion(
      manifest.owner.user_id,
      manifest.owner.key_version,
    );
    return keys ? toPublicKeys(keys) : null;
  }

  /** For each sealed contract, the validators still there whose current keys are those it was sealed for. */
  private async health(
    me: string,
    records: ContractRecord[],
  ): Promise<Map<string, Health>> {
    const stateOf = await this.keyCare.validatorStates(
      records.flatMap((r) => r.sealed_validators.map((v) => v.user_id)),
    );
    return new Map(
      records
        .filter((r) => r.sealed_validators.length > 0)
        .map((r) => [
          r.id,
          {
            usable: r.sealed_validators.filter(
              (v) => !v.left && stateOf(v) !== "lost",
            ).length,
            total: r.sealed_validators.length,
            threshold: Math.floor(r.sealed_validators.length / 2) + 1,
            ...(r.owner_id === me
              ? {
                  validators: r.sealed_validators.map((v) => ({
                    user_id: v.user_id,
                    state: v.left ? ("left" as const) : stateOf(v),
                  })),
                }
              : {}),
          },
        ]),
    );
  }

  async revoke(
    me: string,
    id: string,
    expectedVersion: number,
  ): Promise<ContractDetail> {
    return this.detail(me, await this.handover.revoke(me, id, expectedVersion));
  }

  /** Handover refuses the caller as a participant; trust is checked on the others. */
  private async assertTrusted(
    me: string,
    participants: string[],
  ): Promise<void> {
    const others = participants.filter((id) => id !== me);
    const trusted = await this.trust.trustedAmong(me, others);
    if (others.some((id) => !trusted.has(id))) {
      throw new InvalidInputError(
        "Accessor and validators must be people you trust",
      );
    }
  }

  async update(
    me: string,
    id: string,
    changes: ContractChanges,
  ): Promise<ContractDetail> {
    return this.detail(me, await this.handover.update(me, id, changes));
  }

  remove(me: string, id: string): Promise<void> {
    return this.handover.remove(me, id);
  }

  events(me: string, id: string): Promise<AuditEvent[]> {
    return this.handover.events(me, id);
  }

  verify(me: string, id: string): Promise<ChainVerification> {
    return this.handover.verify(me, id);
  }

  private async detail(
    me: string,
    record: ContractRecord,
  ): Promise<ContractDetail> {
    const [profiles, health] = await Promise.all([
      this.profiles.visibleProfiles(me, [
        record.owner_id,
        record.accessor_id,
        ...record.validator_ids,
      ]),
      this.health(me, [record]),
    ]);
    return view(record, profiles, health);
  }
}

function view(
  record: ContractRecord,
  profiles: Map<string, Profile>,
  health: Map<string, Health>,
): ContractView {
  // The sealed keys only serve to compute health: the app gets the result.
  const visible: Omit<ContractRecord, "sealed_validators"> & {
    sealed_validators?: unknown;
  } = { ...record };
  delete visible.sealed_validators;
  return {
    ...visible,
    owner: profiles.get(record.owner_id) ?? null,
    accessor: profiles.get(record.accessor_id) ?? null,
    validators_list: record.validator_ids
      .map((id) => profiles.get(id))
      .filter((p): p is Profile => p !== undefined),
    health: health.get(record.id) ?? null,
  };
}

const pqSubmission = (key: string, signature: string): PqSubmission => ({
  signingPublicKey: new Uint8Array(Buffer.from(key, "base64")),
  signature: new Uint8Array(Buffer.from(signature, "base64")),
});

/** A user's current keys as handover checks them. */
function registeredKeyRecord(keys: RegisteredKeys): RegisteredKeyRecord {
  return {
    user_id: keys.userId,
    key_version: keys.keyVersion,
    fingerprint: keys.fingerprint,
    signing_public_key: Buffer.from(keys.signingPublicKey).toString("base64"),
    pq_signing_public_key: keys.pq
      ? Buffer.from(keys.pq.signingPublicKey).toString("base64")
      : null,
    usable_from: keys.usableFrom.toISOString(),
  };
}
