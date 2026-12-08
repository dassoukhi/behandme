// Internal HTTP API of the handover service, called by the gateway with an internal token whose
// subject is the user the request is for (libs/platform, internal-token.ts).

export const HANDOVER_AUDIENCE = "handover";

/** `networks` is social media and cloud. `storage` is its cloud half from before the merge: same name, no longer offered. */
export const CONTRACT_CATEGORIES = [
  "letter",
  "memories",
  "networks",
  "devices",
  "storage",
  "finances",
] as const;
export type ContractCategory = (typeof CONTRACT_CATEGORIES)[number];

/** Why a claim is filed: the owner died, or (only if they consented to it) can no longer act. */
export const CLAIM_REASONS = ["death", "incapacity"] as const;
export type ClaimReason = (typeof CLAIM_REASONS)[number];

export const CONTRACT_STATUSES = [
  "draft",
  "active",
  "claimed",
  "released",
  "revoked",
] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export type ContractRole = "owner" | "accessor" | "validator";

/** What the user may do on the contract now; the app shows only these actions. */
export type ContractAction =
  | "update"
  | "delete"
  | "seal"
  | "revoke"
  /** Accessor or validator: ask for the release (the owner can no longer act). */
  | "claim"
  /** Owner: "I'm here", the open claim is cancelled. */
  | "cancel_claim"
  /** The claimant takes their claim back. */
  | "withdraw_claim"
  /** A validator who has not decided on the open claim yet. */
  | "decide"
  /** The accessor, once released: fetch the release package. */
  | "open"
  /** The accessor or a validator refuses their role: the contract is no longer theirs. */
  | "leave"
  /** The owner consents to a claim for an incapacity (not for finances; 2 validators once sealed). */
  | "grant_consent"
  /** The owner withdraws their consent to a claim for an incapacity, even during a claim (which then closes). */
  | "withdraw_consent";

export const CLAIM_STATUSES = [
  "open",
  "cancelled",
  "withdrawn",
  "rejected",
  "expired",
  "released",
] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

/** A claim, as a participant of its contract sees it. */
export interface ClaimRecord {
  id: string;
  claimant_id: string;
  /** Null for a claim filed before reasons were asked. */
  reason: ClaimReason | null;
  /** A claim for an incapacity: why, in the claimant's words (health data, for the participants only). */
  statement: string | null;
  status: ClaimStatus;
  filed_at: string;
  /** The owner may cancel until then; release needs both this date and enough approvals. */
  contest_until: string;
  /** An open claim is closed as expired after this. */
  expires_at: string;
  approvals: number;
  rejections: number;
  /** Approvals needed (k of n). */
  threshold: number;
  /** The caller's decision, when they are a validator who decided. */
  my_decision: "approve" | "reject" | null;
}

/** A validator's key at the current sealing (from the signed manifest): the gateway derives health. */
export interface SealedKey {
  user_id: string;
  key_version: number;
  fingerprint: string;
  /** They left the contract: their share will never be used. */
  left: boolean;
}

/** A participant who left the contract (they stay named until the owner seals again). */
export interface DepartureRecord {
  user_id: string;
  role: "accessor" | "validator";
  /** declined: they refused their role; account_deleted: their account is gone. */
  reason: "declined" | "account_deleted";
  left_at: string;
}

/** A contract as one of its participants sees it. */
export interface ContractRecord {
  id: string;
  owner_id: string;
  category: ContractCategory;
  description: string | null;
  status: ContractStatus;
  /** Bumped by every change. */
  version: number;
  /** Number of the current sealing (0 while a draft). */
  sealed_version: number;
  accessor_id: string;
  /** In order. */
  validator_ids: string[];
  created_at: string;
  updated_at: string;
  my_role: ContractRole;
  allowed_actions: ContractAction[];
  /** Days the owner has to cancel a claim (3 to 90). */
  contest_days: number;
  /** Owner only (null for the others): the files sealed with it. With some, its category cannot change. */
  file_count: number | null;
  open_claim: ClaimRecord | null;
  /** The validators' keys at the current sealing; empty while never sealed. */
  sealed_validators: SealedKey[];
  /**
   * The owner signed the current sealing's manifest with their post-quantum key too (ML-DSA-65); false for a
   * sealing from before their keys had one, which their phone then countersigns; null while never sealed.
   */
  manifest_pq_signed: boolean | null;
  /** The owner's key version the current sealing was made with; null while never sealed. */
  sealed_owner_key_version: number | null;
  /** Owner only (empty for the others): who left, and why. */
  departures: DepartureRecord[];
  /**
   * Whether a claim could succeed: false while the accessor is gone or too few validators remain, until the owner
   * seals again with someone else.
   */
  handover_possible: boolean;
  /** After a claim closed by the owner, the caller may claim again only from then; else null. */
  claim_cooldown_until: string | null;
  /** The owner's explicit consent to a claim saying they can no longer act (a health matter: GDPR art. 9). */
  incapacity_allowed: boolean;
  /** The reasons a claim may give on this contract: a death always, an incapacity only with that consent. */
  claim_reasons: ClaimReason[];
  /** Days the owner would have to cancel a claim for each reason: twice theirs, at least 30, for an incapacity. */
  claim_contest_days: Record<ClaimReason, number>;
}

export interface NewContract {
  category: ContractCategory;
  description?: string | null;
  accessor_id: string;
  validator_ids: string[];
  /** 15 by default. */
  contest_days?: number;
  /** False by default. */
  incapacity_allowed?: boolean;
}

export interface ContractChanges {
  category?: ContractCategory;
  description?: string | null;
  contest_days?: number;
  incapacity_allowed?: boolean;
}

export interface FileClaimBody {
  reason: ClaimReason;
  /** Required for an incapacity (20 to 1,000 characters), refused for a death. */
  statement?: string;
}

/**
 * A validator's decision on the open claim. Approving is re-wrapping their share to the accessor
 * (the app's docs/crypto-protocol.md, "Reading and release"). Base64.
 */
export interface DecisionBody {
  approve: boolean;
  /** Approve only: the validator's share, wrapped to the accessor's current key for this claim. */
  release_wrap?: string;
  /** Approve only: the accessor key version the share was wrapped to. */
  accessor_key_version?: number;
}

/** What the accessor downloads once the contract is released. Base64. */
export interface ReleasePackage {
  sealed_version: number;
  manifest: Record<string, unknown>;
  manifest_signature: string;
  /** The owner's ML-DSA-65 signature of the manifest; null for a sealing they have not countersigned yet. */
  manifest_pq_signature: string | null;
  envelope: string;
  claim_id: string;
  /** At least `threshold` shares, wrapped to the accessor. */
  shares: { index: number; key_version: number; wrap: string }[];
}

/** One entry of a contract's audit log, with what is needed to check its hash. */
export interface AuditEvent {
  seq: number;
  type: string;
  /** Clerk id of who did it; null for the system. */
  actor_id: string | null;
  /** Canonical JSON (RFC 8785), exactly as hashed. */
  body: string;
  /** ISO 8601 with milliseconds, exactly as hashed. */
  occurred_at: string;
  prev_hash: string;
  hash: string;
}

export interface ChainVerification {
  ok: boolean;
  length: number;
  /** Hash of the last event; null when the log is empty. */
  head_hash: string | null;
  /** First seq that does not verify; null when ok. */
  broken_at: number | null;
}

/** A user's current public keys, as the gateway (which owns them) passes them to handover. */
export interface RegisteredKeyRecord {
  user_id: string;
  key_version: number;
  fingerprint: string;
  /** Ed25519, base64. */
  signing_public_key: string;
  /** ML-DSA-65, base64; null until the user's phone added it. */
  pq_signing_public_key: string | null;
  usable_from: string;
}

/** Sealed material made on the owner's phone (the app's docs/crypto-protocol.md, "Sealing"). Base64. */
export interface SealRequestBody {
  /** The contract version the owner saw. */
  expected_version: number;
  accessor_id: string;
  validator_ids: string[];
  envelope: string;
  owner_wrap: string;
  shares: {
    user_id: string;
    index: number;
    key_version: number;
    wrap: string;
  }[];
  /** Exactly the object the owner signed (the server checks the signature over its RFC 8785 JSON). */
  manifest: Record<string, unknown>;
  manifest_signature: string;
  /** ML-DSA-65 by the owner over the same: required once the owner's keys have their post-quantum key. */
  manifest_pq_signature?: string;
  /** Every file the envelope now holds (reserved and sent before, or sealed with it already); its others are erased. */
  file_ids?: string[];
}

/** Encrypted bytes of each file the owner is about to send, every part together. */
export interface ReserveFilesBody {
  sizes: number[];
}

/** A file to send in `parts` parts: 4 MiB each (FILE_PART_BYTES), the last one the rest. */
export interface ReservedFile {
  id: string;
  size: number;
  parts: number;
}

/** The longest part of a file, encrypted. */
export const FILE_PART_BYTES = 4 * 1024 * 1024;

/** The owner's ML-DSA-65 signature of the current sealing's manifest, made after it (base64). */
export interface CountersignBody {
  sealed_version: number;
  pq_signature: string;
}

/**
 * The post-quantum key the owner is about to register, signed by their current keys and by itself: a countersignature
 * is checked with it before the key is registered, so that no envelope is left without one once it is.
 */
export interface PendingPqKey {
  pq_signing_public_key: string;
  pq_key_signature: string;
}

/** What one participant may download of a sealed contract. Base64. */
export interface SealedMaterial {
  sealed_version: number;
  manifest: Record<string, unknown>;
  manifest_signature: string;
  /** The owner's ML-DSA-65 signature of the manifest; null for a sealing they have not countersigned yet. */
  manifest_pq_signature: string | null;
  /** Owner only. */
  envelope?: string;
  /** Owner only: the contract key wrapped to them. */
  owner_wrap?: string;
  /** Validator only: their share, wrapped to them. */
  share?: { index: number; key_version: number; wrap: string };
}
