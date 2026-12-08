import type { Executor, NewEvent } from "@lib/messaging";
import type { Claim, ClaimStatus, Decision } from "../domain/claims.js";
import type { AuditEntry } from "../domain/audit-events.js";
import type { EnvelopeFile } from "../domain/files.js";
import type { SealCrypto } from "../domain/sealing.js";
import type { ChainEvent } from "../domain/audit-chain.js";
import type {
  ClaimReason,
  Contract,
  ContractChanges,
  DraftInput,
  LeftReason,
  Status,
} from "../domain/contract.js";

export interface ContractRepository {
  find(id: string): Promise<Contract | null>;
  /**
   * The contract, its row locked until the transaction ends. Whatever changes its claim or its participants takes
   * this lock first, then the claim's: such changes run one after the other, each seeing what the other committed,
   * and never wait on each other in a circle.
   */
  lock(id: string): Promise<Contract | null>;
  /** Contracts the user owns or takes part in (not those they left), newest first. */
  listFor(userId: string): Promise<Contract[]>;
  insert(ownerId: string, input: DraftInput): Promise<Contract>;
  /** Null when the contract is gone or its version is no longer `expectedVersion`. */
  update(
    id: string,
    changes: ContractChanges,
    expectedVersion: number,
  ): Promise<Contract | null>;
  delete(id: string): Promise<void>;
  draftsOwnedBy(userId: string): Promise<Contract[]>;
  /**
   * Records a new sealing: participants replaced, status active, sealed_version set. Null when the
   * version is no longer `expectedVersion`.
   */
  markSealed(
    id: string,
    sealing: {
      sealedVersion: number;
      accessorId: string;
      validatorIds: string[];
    },
    expectedVersion: number,
  ): Promise<Contract | null>;
  markRevoked(id: string, expectedVersion: number): Promise<Contract | null>;
  /**
   * Records that a participant left (the version is bumped: a sealing prepared before must be redone). Null
   * when they are not a participant, or already left.
   */
  markLeft(
    id: string,
    userId: string,
    departure: { reason: LeftReason; at: Date },
  ): Promise<Contract | null>;
  /**
   * Forgets what the owner wrote about a contract, once their account is gone. The version stays: this is
   * not an edit, and nobody can edit the contract anymore.
   */
  eraseDescription(id: string): Promise<void>;
  /** Moves a contract from `from` to `to` (claims, release). Null when it is no longer `from`. */
  transition(id: string, from: Status, to: Status): Promise<Contract | null>;
}

export interface ClaimRepository {
  find(claimId: string): Promise<Claim | null>;
  /**
   * The claim if it is still open, locked until the transaction ends: two decisions (or a decision and
   * the deadline) on one claim run one after the other, each seeing the other's result.
   */
  lockOpen(claimId: string): Promise<Claim | null>;
  /** The open claim of each of these contracts that has one. */
  openFor(contractIds: string[]): Promise<Claim[]>;
  /** The claim that released the contract. */
  released(contractId: string): Promise<Claim | null>;
  /** The last closed claim of `claimantId` on each of these contracts. */
  lastClosedBy(claimantId: string, contractIds: string[]): Promise<Claim[]>;
  insert(
    claim: Pick<
      Claim,
      | "contractId"
      | "claimantId"
      | "sealedVersion"
      | "filedAt"
      | "contestUntil"
      | "expiresAt"
    > & { reason: ClaimReason; statement: string | null },
  ): Promise<Claim>;
  /**
   * False when the claim is no longer open. `at`: the service's clock, as for every deadline. The claimant's
   * statement is erased with it.
   */
  close(
    claimId: string,
    status: Exclude<ClaimStatus, "open">,
    closedBy: string | null,
    at: Date,
  ): Promise<boolean>;
  decisions(claimIds: string[]): Promise<Map<string, Decision[]>>;
  /** False when this validator already decided. */
  decide(claimId: string, decision: Decision): Promise<boolean>;
  /** A claim closed without release: the shares re-wrapped to the accessor are erased. */
  eraseReleaseWraps(claimId: string): Promise<void>;
  /** Open claims past their contest window or their expiry at `now`. */
  due(now: Date): Promise<Claim[]>;
}

/** Events for the other services (and delayed ones for handover itself), committed with the change. */
export interface EventPublisher {
  publish(event: NewEvent, options?: { deliverAt?: Date }): Promise<void>;
}

/** The current sealing of a contract (handover.envelopes and key_wraps). */
export interface Sealing {
  sealedVersion: number;
  envelope: Uint8Array;
  envelopeHash: string;
  manifestText: string;
  manifestSignature: Uint8Array;
  /** The owner's ML-DSA-65 signature of the manifest; null until they countersign a sealing from before it. */
  manifestPqSignature: Uint8Array | null;
  ownerWrap: Uint8Array;
  ownerKeyVersion: number;
  shares: {
    userId: string;
    index: number;
    keyVersion: number;
    wrap: Uint8Array;
  }[];
}

export interface SealingRepository {
  find(contractId: string): Promise<Sealing | null>;
  /** Replaces the previous sealing, if any. */
  replace(contractId: string, sealing: Sealing): Promise<void>;
  delete(contractId: string): Promise<void>;
  /**
   * Adds the owner's ML-DSA-65 signature to the sealing of that version, if it has none. False when the contract
   * was sealed again or revoked meanwhile, or already has one.
   */
  countersign(
    contractId: string,
    sealedVersion: number,
    signature: Uint8Array,
  ): Promise<boolean>;
  /**
   * The signed manifest (canonical JSON) of each of these contracts that is sealed, whether it is signed twice, and
   * the owner's key version it was sealed with.
   */
  manifests(
    contractIds: string[],
  ): Promise<
    Map<string, { text: string; pqSigned: boolean; ownerKeyVersion: number }>
  >;
}

/** What the bucket holds (handover.files): a row stays until its objects are really erased. */
export interface FileRepository {
  find(fileId: string): Promise<EnvelopeFile | null>;
  /** The contract's files that are not to erase, locked until the transaction ends. */
  lockFor(contractId: string): Promise<EnvelopeFile[]>;
  insert(
    files: (Pick<EnvelopeFile, "contractId" | "ownerId" | "size" | "parts"> & {
      createdAt: Date;
    })[],
  ): Promise<EnvelopeFile[]>;
  /** False when the file is gone, to erase, or sealed. */
  markUploaded(fileId: string, part: number): Promise<boolean>;
  attach(fileIds: string[], at: Date): Promise<void>;
  /** Marks the contract's files to erase, except `keep`; how many were. */
  markDeleted(contractId: string, at: Date, keep: string[]): Promise<number>;
  /** Marks to erase the files created before `before` that no sealing attached. */
  markAbandoned(before: Date, at: Date): Promise<number>;
  /** Files marked to erase (of one contract, or any), locked. */
  lockDeleted(max: number, contractId?: string): Promise<EnvelopeFile[]>;
  remove(fileIds: string[]): Promise<void>;
  /**
   * Encrypted bytes kept for an owner (without those to erase) and in all (with them). Held until the transaction ends:
   * reservations run one after the other, each counting the others'.
   */
  lockStoredBytes(ownerId: string): Promise<{ owner: number; total: number }>;
  /** Files sealed with each of these contracts; none: absent. */
  attachedCounts(contractIds: string[]): Promise<Map<string, number>>;
}

/** The private bucket. One bucket per database: a file's row says nothing of where it is. */
export interface FileStorage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Null when there is no such object. */
  get(key: string): Promise<Uint8Array | null>;
  /** Objects that do not exist are ignored; throws when one that exists was not deleted. */
  delete(keys: string[]): Promise<void>;
}
export const FILE_STORAGE = Symbol("FileStorage");

export interface FileQuotas {
  accountBytes: number;
  totalBytes: number;
}
export const FILE_QUOTAS = Symbol("FileQuotas");

export interface AuditLog {
  /** Adds the next event of the contract's chain, in the current transaction. */
  append(
    contractId: string,
    actorId: string | null,
    entry: AuditEntry,
  ): Promise<void>;
  /** The contract's events in order. */
  list(contractId: string): Promise<ChainEvent[]>;
  /** Every contract that has a log, deleted drafts included. */
  contractIds(): Promise<string[]>;
}

/** Handover's repositories, bound to one connection or transaction. */
export interface HandoverStore {
  contracts: ContractRepository;
  sealings: SealingRepository;
  claims: ClaimRepository;
  files: FileRepository;
  audit: AuditLog;
  events: EventPublisher;
}

export interface HandoverStores {
  /** On the service's pool, outside any transaction. */
  root: HandoverStore;
  /** Bound to `tx`, e.g. the transaction of a message being handled. */
  bind(tx: Executor): HandoverStore;
  /** Runs `work` in a new transaction: a change and its audit event commit together. */
  transaction<T>(work: (store: HandoverStore) => Promise<T>): Promise<T>;
}
export const HANDOVER_STORES = Symbol("HandoverStores");

/** Lowercase hex SHA-256 of a UTF-8 string. */
export type Sha256Hex = (text: string) => string;
export const SHA256 = Symbol("Sha256");

export const SEAL_CRYPTO = Symbol("SealCrypto");
export type { SealCrypto };

export const CLOCK = Symbol("Clock");

/** Development only: replaces every contract's contest window, in milliseconds (null in production). */
export const CONTEST_OVERRIDE = Symbol("ContestOverride");
