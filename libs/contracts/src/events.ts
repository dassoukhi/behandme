import { z } from "zod";
import { defineEvent } from "./event-definition.js";
import { CONTRACT_CATEGORIES } from "./handover-api.js";

// Events exchanged between services. Routing (which queue receives which type) is in the
// messaging.subscriptions table (supabase/migrations). Changing a payload means a new version.

const userId = z.string().min(1);

/** Gateway: `ownerId` now trusts `trustedId`. */
export const TrustAdded = defineEvent(
  "trust.added",
  1,
  z.object({
    ownerId: userId,
    trustedId: userId,
    /** How the owner is shown to the person they added; null when they have no name. */
    ownerName: z.string().min(1).nullable(),
  }),
);

/**
 * Gateway: `inviteeId` accepted an invitation of `inviterId`, who now trusts them; `trustedBack` when the invitee
 * also chose to trust the inviter.
 */
export const InvitationAccepted = defineEvent(
  "invitation.accepted",
  1,
  z.object({
    inviterId: userId,
    inviteeId: userId,
    /** How the invitee is shown to the inviter; null when they have no name. */
    inviteeName: z.string().min(1).nullable(),
    trustedBack: z.boolean(),
  }),
);

/**
 * Gateway: `userId` replaced their end-to-end keys (lost or compromised). Others may encrypt to the new
 * keys from `usableFrom`, after a quarantine that leaves time to react if it was not them.
 */
export const KeysRotated = defineEvent(
  "keys.rotated",
  1,
  z.object({
    userId,
    keyVersion: z.number().int().min(2),
    usableFrom: z.iso.datetime(),
    /** How the user is shown to others; null when they have no name. */
    userName: z.string().min(1).nullable(),
    /** The people who trust the user: they may encrypt to them, and should compare the new code. */
    trusterIds: z.array(userId),
  }),
);

const contractId = z.uuid();
const claimId = z.uuid();
// "finances", then "letter" and "memories", came later: every event that carries a category still parses as before, and
// the services that publish and consume it ship together.
const category = z.enum(CONTRACT_CATEGORIES);

/**
 * Handover: someone asks for the release of a contract; the owner may cancel until `contestUntil` (v2: the reason they
 * give, a death or an incapacity).
 */
export const ClaimFiled = defineEvent(
  "claim.filed",
  2,
  z.object({
    contractId,
    claimId,
    category,
    ownerId: userId,
    claimantId: userId,
    reason: z.enum(["death", "incapacity"]),
    /** The validators who have not left. */
    validatorIds: z.array(userId),
    contestUntil: z.iso.datetime(),
  }),
);

/**
 * Handover: the owner sealed a contract; those it names for the first time (validators, or the accessor) are told
 * who chose them, and the rules they are part of (v2: `ownerId`, for the e-mail; v3: the accessor, the quorum and the
 * days the owner has to cancel a claim; v4: whether a claim may say the owner can no longer act, or only that they
 * died).
 */
export const ContractSealed = defineEvent(
  "contract.sealed",
  4,
  z
    .object({
      contractId,
      category,
      ownerId: userId,
      accessorId: userId,
      /** The accessor was not the accessor of the last sealing. */
      newAccessor: z.boolean(),
      newValidatorIds: z.array(userId),
      validatorCount: z.number().int().min(1).max(3),
      /** Approvals needed to release. */
      threshold: z.number().int().min(1).max(3),
      contestDays: z.number().int().min(1),
      incapacityAllowed: z.boolean(),
    })
    .refine((p) => p.newAccessor || p.newValidatorIds.length > 0, {
      message: "Nobody is named for the first time",
    }),
);

/**
 * Handover: the owner of a sealed contract allowed, or no longer allows, a claim saying they can no longer act. Those
 * still named are told (accessorId null when the accessor left).
 */
export const ContractRulesChanged = defineEvent(
  "contract.rules_changed",
  1,
  z.object({
    contractId,
    category,
    ownerId: userId,
    accessorId: userId.nullable(),
    validatorIds: z.array(userId),
    incapacityAllowed: z.boolean(),
  }),
);

/** Handover: enough validators approved; the release follows at `contestUntil` unless cancelled. */
export const ClaimQuorumReached = defineEvent(
  "claim.quorum_reached",
  1,
  z.object({
    contractId,
    claimId,
    category,
    ownerId: userId,
    contestUntil: z.iso.datetime(),
  }),
);

/** Handover: a claim ended without release. */
export const ClaimClosed = defineEvent(
  "claim.closed",
  1,
  z.object({
    contractId,
    claimId,
    category,
    reason: z.enum([
      "cancelled",
      "withdrawn",
      "rejected",
      "expired",
      "revoked",
      "participant_left",
    ]),
    /** Who closed it: null for the system (rejection count, expiry, deleted account), the leaver for a refused role. */
    closedBy: userId.nullable(),
    ownerId: userId,
    claimantId: userId,
    /** The validators who have not left. */
    validatorIds: z.array(userId),
  }),
);

/** Handover: the contract is released; the accessor can open it. */
export const ContractReleased = defineEvent(
  "contract.released",
  1,
  z.object({
    contractId,
    claimId,
    category,
    ownerId: userId,
    accessorId: userId,
    /** The validators who have not left. */
    validatorIds: z.array(userId),
  }),
);

/**
 * Handover: nobody can open the contract any more (the owner revoked it or deleted their account). The
 * participants to tell: those who have not left (accessorId null when the accessor left).
 */
export const ContractRevoked = defineEvent(
  "contract.revoked",
  2,
  z.object({
    contractId,
    category,
    reason: z.enum(["owner", "account_deleted"]),
    ownerId: userId,
    accessorId: userId.nullable(),
    validatorIds: z.array(userId),
  }),
);

/**
 * Handover: a participant left the contract, because they refused their role or deleted their account; the
 * owner should seal again with someone else.
 */
export const ParticipantLeft = defineEvent(
  "participant.left",
  2,
  z.object({
    contractId,
    category,
    ownerId: userId,
    participantId: userId,
    role: z.enum(["accessor", "validator"]),
    reason: z.enum(["declined", "account_deleted"]),
  }),
);

/** Handover to itself, delayed to the end of the contest window: release if the quorum is there. */
export const ClaimDeadlineDue = defineEvent(
  "claim.deadline_due",
  1,
  z.object({ contractId, claimId }),
);

/** Handover to itself, delayed to a day before the end of the contest window: remind who has not acted. */
export const ClaimReminderDue = defineEvent(
  "claim.reminder_due",
  1,
  z.object({ contractId, claimId }),
);

/**
 * Handover: the contest window ends soon (or, for a claim for an incapacity, is halfway through); the owner may still
 * cancel, some validators have not decided. v2: `last`, false for the reminder halfway.
 */
export const ClaimReminder = defineEvent(
  "claim.reminder",
  2,
  z.object({
    contractId,
    claimId,
    category,
    ownerId: userId,
    /** Validators who have not decided yet and have not left (the claimant excluded). */
    pendingValidatorIds: z.array(userId),
    /** Enough approvals already: without a cancel, the release follows at the end of the window. */
    quorum: z.boolean(),
    contestUntil: z.iso.datetime(),
    last: z.boolean(),
  }),
);

/** Handover to itself: the contract has files to erase from the storage (removed, replaced, revoked, deleted). */
export const FilesPurgeDue = defineEvent(
  "files.purge_due",
  1,
  z.object({ contractId }),
);

/** Worker, hourly: handover settles every open claim past its deadline (catch-up for lost messages). */
export const ClaimsDue = defineEvent("maintenance.claims_due", 1, z.object({}));

/** Gateway: the profile is gone; every service forgets the user's data. */
export const UserDeleted = defineEvent("user.deleted", 1, z.object({ userId }));

/**
 * Gateway: a profile was created or synced (each sign-in). The notifier keeps a copy of the address and
 * name, to send e-mails and to name people in them. `email` is null while the address is not verified;
 * it is checked by Clerk, not here (a stricter check than Clerk's would break the sign-in).
 */
export const UserProfileChanged = defineEvent(
  "user.profile_changed",
  1,
  z.object({
    userId,
    email: z.string().min(3).max(320).nullable(),
    firstName: z.string().nullable(),
    lastName: z.string().nullable(),
  }),
);

/** pg_cron (ops.send_tick), every minute, to the worker. */
export const SchedulerTick = defineEvent("scheduler.tick", 1, z.object({}));

/** Worker: time to check the receipts of the pushes sent. */
export const PushReceiptsDue = defineEvent(
  "maintenance.push_receipts_due",
  1,
  z.object({}),
);

/** Worker, daily: handover checks the hash chain of every contract's audit log. */
export const AuditVerifyDue = defineEvent(
  "maintenance.audit_verify_due",
  1,
  z.object({}),
);

/** Worker, daily: each service deletes the data it no longer needs. */
export const RetentionDue = defineEvent(
  "maintenance.retention_due",
  1,
  z.object({}),
);

/** Gateway: a new phone took the user's keys from their old one. If it was not them, they must act now. */
export const KeysTransferred = defineEvent(
  "keys.transferred",
  1,
  z.object({ userId }),
);

/** Gateway: a session verified again a moment ago took the user's passkey backup. If it was not them, they must act now. */
export const KeysBackupOpened = defineEvent(
  "keys.backup_opened",
  1,
  z.object({ userId }),
);

/** Worker, daily: the gateway looks for those whose keys or recovery phrase are due for a check. */
export const KeyCareDue = defineEvent(
  "maintenance.key_care_due",
  1,
  z.object({}),
);

/** Gateway: a user's recovery phrase, or their yearly check-up, is due. The notifier tells them. */
export const KeyCareReminder = defineEvent(
  "keys.care_reminder",
  1,
  z.object({ userId, kind: z.enum(["phrase_check", "key_checkup"]) }),
);
