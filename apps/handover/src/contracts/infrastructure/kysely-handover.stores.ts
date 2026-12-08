import { Inject, Injectable } from "@nestjs/common";
import canonicalize from "canonicalize";
import { type Kysely, type Selectable, sql } from "kysely";
import { currentCorrelationId, newId, systemClock } from "@lib/kernel";
import { type Executor, TransactionalOutbox } from "@lib/messaging";
import { DATABASE } from "@lib/platform";
import type { Claim, ClaimStatus, Decision } from "../domain/claims.js";
import type { AuditEntry } from "../domain/audit-events.js";
import type { ChainEvent } from "../domain/audit-chain.js";
import {
  type Category,
  type ClaimReason,
  type Contract,
  type ContractChanges,
  DEFAULT_CONTEST_DAYS,
  type Departure,
  type DraftInput,
  type LeftReason,
  type Status,
} from "../domain/contract.js";
import type { EnvelopeFile } from "../domain/files.js";
import type {
  AuditLog,
  ClaimRepository,
  ContractRepository,
  EventPublisher,
  FileRepository,
  HandoverStore,
  HandoverStores,
  Sealing,
  SealingRepository,
} from "../application/ports.js";
import type {
  ClaimsTable,
  ContractsTable,
  FilesTable,
  HandoverDatabase,
} from "./tables.js";

type Db = Kysely<HandoverDatabase>;

function handover(db: Executor): Db {
  return (db as unknown as Db).withSchema("handover");
}

class KyselyContracts implements ContractRepository {
  constructor(private readonly db: Db) {}

  async find(id: string): Promise<Contract | null> {
    const row = await this.db
      .selectFrom("contracts")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? (await this.withParticipants([row]))[0] : null;
  }

  async lock(id: string): Promise<Contract | null> {
    const row = await this.db
      .selectFrom("contracts")
      .selectAll()
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    return row ? (await this.withParticipants([row]))[0] : null;
  }

  async listFor(userId: string): Promise<Contract[]> {
    const rows = await this.db
      .selectFrom("contracts")
      .selectAll()
      .where((eb) =>
        eb.or([
          eb("owner_id", "=", userId),
          eb(
            "id",
            "in",
            eb
              .selectFrom("participants")
              .select("contract_id")
              .where("user_id", "=", userId)
              .where("left_at", "is", null),
          ),
        ]),
      )
      .orderBy("created_at", "desc")
      .orderBy("id")
      .execute();
    return this.withParticipants(rows);
  }

  async insert(ownerId: string, input: DraftInput): Promise<Contract> {
    const row = await this.db
      .insertInto("contracts")
      .values({
        owner_id: ownerId,
        category: input.category,
        description: input.description,
        contest_days: input.contestDays ?? DEFAULT_CONTEST_DAYS,
        incapacity_allowed: input.incapacityAllowed ?? false,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.db
      .insertInto("participants")
      .values([
        {
          contract_id: row.id,
          user_id: input.accessorId,
          role: "accessor",
          position: 0,
        },
        ...input.validatorIds.map((userId, position) => ({
          contract_id: row.id,
          user_id: userId,
          role: "validator" as const,
          position,
        })),
      ])
      .execute();
    return toContract(row, input.accessorId, input.validatorIds);
  }

  async update(
    id: string,
    changes: ContractChanges,
    expectedVersion: number,
  ): Promise<Contract | null> {
    const { contestDays, incapacityAllowed, ...fields } = changes;
    const row = await this.db
      .updateTable("contracts")
      .set({
        ...fields,
        ...(contestDays !== undefined ? { contest_days: contestDays } : {}),
        ...(incapacityAllowed !== undefined
          ? { incapacity_allowed: incapacityAllowed }
          : {}),
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .where("version", "=", expectedVersion)
      .returningAll()
      .executeTakeFirst();
    return row ? (await this.withParticipants([row]))[0] : null;
  }

  async delete(id: string): Promise<void> {
    await this.db.deleteFrom("contracts").where("id", "=", id).execute();
  }

  async markSealed(
    id: string,
    sealing: {
      sealedVersion: number;
      accessorId: string;
      validatorIds: string[];
    },
    expectedVersion: number,
  ): Promise<Contract | null> {
    const row = await this.db
      .updateTable("contracts")
      .set({
        status: "active",
        sealed_version: sealing.sealedVersion,
        sealed_at: sql<Date>`now()`,
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .where("version", "=", expectedVersion)
      .returningAll()
      .executeTakeFirst();
    if (!row) return null;
    await this.db
      .deleteFrom("participants")
      .where("contract_id", "=", id)
      .execute();
    await this.db
      .insertInto("participants")
      .values([
        {
          contract_id: id,
          user_id: sealing.accessorId,
          role: "accessor",
          position: 0,
        },
        ...sealing.validatorIds.map((userId, position) => ({
          contract_id: id,
          user_id: userId,
          role: "validator" as const,
          position,
        })),
      ])
      .execute();
    return toContract(row, sealing.accessorId, sealing.validatorIds);
  }

  async markRevoked(
    id: string,
    expectedVersion: number,
  ): Promise<Contract | null> {
    const row = await this.db
      .updateTable("contracts")
      .set({
        status: "revoked",
        revoked_at: sql<Date>`now()`,
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .where("version", "=", expectedVersion)
      .returningAll()
      .executeTakeFirst();
    return row ? (await this.withParticipants([row]))[0] : null;
  }

  async markLeft(
    id: string,
    userId: string,
    departure: { reason: LeftReason; at: Date },
  ): Promise<Contract | null> {
    const left = await this.db
      .updateTable("participants")
      .set({ left_at: departure.at, left_reason: departure.reason })
      .where("contract_id", "=", id)
      .where("user_id", "=", userId)
      .where("left_at", "is", null)
      .returning("user_id")
      .executeTakeFirst();
    if (!left) return null;
    const row = await this.db
      .updateTable("contracts")
      .set({
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirst();
    return row ? (await this.withParticipants([row]))[0] : null;
  }

  async eraseDescription(id: string): Promise<void> {
    await this.db
      .updateTable("contracts")
      .set({ description: null, updated_at: sql<Date>`now()` })
      .where("id", "=", id)
      .execute();
  }

  async transition(
    id: string,
    from: Status,
    to: Status,
  ): Promise<Contract | null> {
    const row = await this.db
      .updateTable("contracts")
      .set({
        status: to,
        ...(to === "released" ? { released_at: sql<Date>`now()` } : {}),
        version: sql<number>`version + 1`,
        updated_at: sql<Date>`now()`,
      })
      .where("id", "=", id)
      .where("status", "=", from)
      .returningAll()
      .executeTakeFirst();
    return row ? (await this.withParticipants([row]))[0] : null;
  }

  async draftsOwnedBy(userId: string): Promise<Contract[]> {
    const rows = await this.db
      .selectFrom("contracts")
      .selectAll()
      .where("owner_id", "=", userId)
      .where("status", "=", "draft")
      .execute();
    return this.withParticipants(rows);
  }

  private async withParticipants(
    rows: Selectable<ContractsTable>[],
  ): Promise<Contract[]> {
    if (rows.length === 0) return [];
    const participants = await this.db
      .selectFrom("participants")
      .selectAll()
      .where(
        "contract_id",
        "in",
        rows.map((r) => r.id),
      )
      .orderBy("position")
      .execute();
    return rows.map((row) => {
      const own = participants.filter((p) => p.contract_id === row.id);
      return toContract(
        row,
        own.find((p) => p.role === "accessor")?.user_id ?? "",
        own.filter((p) => p.role === "validator").map((p) => p.user_id),
        own.flatMap((p): Departure[] =>
          p.left_at && p.left_reason
            ? [
                {
                  userId: p.user_id,
                  role: p.role,
                  reason: p.left_reason,
                  at: p.left_at.toISOString(),
                },
              ]
            : [],
        ),
      );
    });
  }
}

class KyselySealings implements SealingRepository {
  constructor(private readonly db: Db) {}

  async find(contractId: string): Promise<Sealing | null> {
    const row = await this.db
      .selectFrom("envelopes")
      .selectAll()
      .where("contract_id", "=", contractId)
      .executeTakeFirst();
    if (!row) return null;
    const shares = await this.db
      .selectFrom("key_wraps")
      .selectAll()
      .where("contract_id", "=", contractId)
      .orderBy("share_index")
      .execute();
    return {
      sealedVersion: row.sealed_version,
      envelope: new Uint8Array(row.envelope),
      envelopeHash: row.envelope_hash,
      manifestText: row.manifest,
      manifestSignature: new Uint8Array(row.manifest_signature),
      manifestPqSignature: row.manifest_pq_signature
        ? new Uint8Array(row.manifest_pq_signature)
        : null,
      ownerWrap: new Uint8Array(row.owner_wrap),
      ownerKeyVersion: row.owner_key_version,
      shares: shares.map((s) => ({
        userId: s.user_id,
        index: s.share_index,
        keyVersion: s.key_version,
        wrap: new Uint8Array(s.wrap),
      })),
    };
  }

  async replace(contractId: string, sealing: Sealing): Promise<void> {
    await this.delete(contractId);
    await this.db
      .insertInto("envelopes")
      .values({
        contract_id: contractId,
        sealed_version: sealing.sealedVersion,
        envelope: sealing.envelope,
        envelope_hash: sealing.envelopeHash,
        manifest: sealing.manifestText,
        manifest_signature: sealing.manifestSignature,
        manifest_pq_signature: sealing.manifestPqSignature,
        owner_wrap: sealing.ownerWrap,
        owner_key_version: sealing.ownerKeyVersion,
      })
      .execute();
    await this.db
      .insertInto("key_wraps")
      .values(
        sealing.shares.map((s) => ({
          contract_id: contractId,
          share_index: s.index,
          user_id: s.userId,
          key_version: s.keyVersion,
          wrap: s.wrap,
        })),
      )
      .execute();
  }

  async delete(contractId: string): Promise<void> {
    // Wraps go with their envelope (on delete cascade).
    await this.db
      .deleteFrom("envelopes")
      .where("contract_id", "=", contractId)
      .execute();
  }

  async countersign(
    contractId: string,
    sealedVersion: number,
    signature: Uint8Array,
  ): Promise<boolean> {
    const row = await this.db
      .updateTable("envelopes")
      .set({ manifest_pq_signature: signature })
      .where("contract_id", "=", contractId)
      .where("sealed_version", "=", sealedVersion)
      .where("manifest_pq_signature", "is", null)
      .returning("contract_id")
      .executeTakeFirst();
    return row !== undefined;
  }

  async manifests(
    contractIds: string[],
  ): Promise<
    Map<string, { text: string; pqSigned: boolean; ownerKeyVersion: number }>
  > {
    if (contractIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("envelopes")
      .select((eb) => [
        "contract_id",
        "manifest",
        "owner_key_version",
        eb("manifest_pq_signature", "is not", null).as("pq_signed"),
      ])
      .where("contract_id", "in", contractIds)
      .execute();
    return new Map(
      rows.map((r) => [
        r.contract_id,
        {
          text: r.manifest,
          pqSigned: Boolean(r.pq_signed),
          ownerKeyVersion: r.owner_key_version,
        },
      ]),
    );
  }
}

class KyselyClaims implements ClaimRepository {
  constructor(private readonly db: Db) {}

  async find(claimId: string): Promise<Claim | null> {
    const row = await this.db
      .selectFrom("claims")
      .selectAll()
      .where("id", "=", claimId)
      .executeTakeFirst();
    return row ? toClaim(row) : null;
  }

  async lockOpen(claimId: string): Promise<Claim | null> {
    const row = await this.db
      .selectFrom("claims")
      .selectAll()
      .where("id", "=", claimId)
      .where("status", "=", "open")
      .forUpdate()
      .executeTakeFirst();
    return row ? toClaim(row) : null;
  }

  async openFor(contractIds: string[]): Promise<Claim[]> {
    if (contractIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("claims")
      .selectAll()
      .where("contract_id", "in", contractIds)
      .where("status", "=", "open")
      .execute();
    return rows.map(toClaim);
  }

  async released(contractId: string): Promise<Claim | null> {
    const row = await this.db
      .selectFrom("claims")
      .selectAll()
      .where("contract_id", "=", contractId)
      .where("status", "=", "released")
      .executeTakeFirst();
    return row ? toClaim(row) : null;
  }

  async lastClosedBy(
    claimantId: string,
    contractIds: string[],
  ): Promise<Claim[]> {
    if (contractIds.length === 0) return [];
    const rows = await this.db
      .selectFrom("claims")
      .selectAll()
      .distinctOn("contract_id")
      .where("claimant_id", "=", claimantId)
      .where("contract_id", "in", contractIds)
      .where("status", "!=", "open")
      .orderBy("contract_id")
      .orderBy("closed_at", "desc")
      .execute();
    return rows.map(toClaim);
  }

  async insert(
    claim: Pick<
      Claim,
      | "contractId"
      | "claimantId"
      | "sealedVersion"
      | "filedAt"
      | "contestUntil"
      | "expiresAt"
    > & { reason: ClaimReason; statement: string | null },
  ): Promise<Claim> {
    const row = await this.db
      .insertInto("claims")
      .values({
        contract_id: claim.contractId,
        claimant_id: claim.claimantId,
        reason: claim.reason,
        statement: claim.statement,
        sealed_version: claim.sealedVersion,
        filed_at: claim.filedAt,
        contest_until: claim.contestUntil,
        expires_at: claim.expiresAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return toClaim(row);
  }

  async close(
    claimId: string,
    status: Exclude<ClaimStatus, "open">,
    closedBy: string | null,
    at: Date,
  ): Promise<boolean> {
    const row = await this.db
      .updateTable("claims")
      // A claim that ends forgets the claimant's statement: it served the decision only.
      .set({ status, closed_by: closedBy, closed_at: at, statement: null })
      .where("id", "=", claimId)
      .where("status", "=", "open")
      .returning("id")
      .executeTakeFirst();
    return row !== undefined;
  }

  async decisions(claimIds: string[]): Promise<Map<string, Decision[]>> {
    const result = new Map<string, Decision[]>(claimIds.map((id) => [id, []]));
    if (claimIds.length === 0) return result;
    const rows = await this.db
      .selectFrom("decisions")
      .selectAll()
      .where("claim_id", "in", claimIds)
      .orderBy("decided_at")
      .execute();
    for (const row of rows) {
      result.get(row.claim_id)!.push({
        validatorId: row.validator_id,
        approve: row.approve,
        shareIndex: row.share_index,
        accessorKeyVersion: row.accessor_key_version,
        releaseWrap: row.release_wrap ? new Uint8Array(row.release_wrap) : null,
      });
    }
    return result;
  }

  async decide(claimId: string, decision: Decision): Promise<boolean> {
    const row = await this.db
      .insertInto("decisions")
      .values({
        claim_id: claimId,
        validator_id: decision.validatorId,
        approve: decision.approve,
        share_index: decision.shareIndex,
        accessor_key_version: decision.accessorKeyVersion,
        release_wrap: decision.releaseWrap,
      })
      .onConflict((oc) => oc.columns(["claim_id", "validator_id"]).doNothing())
      .returning("claim_id")
      .executeTakeFirst();
    return row !== undefined;
  }

  async eraseReleaseWraps(claimId: string): Promise<void> {
    await this.db
      .updateTable("decisions")
      .set({ release_wrap: null })
      .where("claim_id", "=", claimId)
      .execute();
  }

  async due(now: Date): Promise<Claim[]> {
    const rows = await this.db
      .selectFrom("claims")
      .selectAll()
      .where("status", "=", "open")
      .where((eb) =>
        eb.or([eb("contest_until", "<=", now), eb("expires_at", "<=", now)]),
      )
      .orderBy("contest_until")
      .execute();
    return rows.map(toClaim);
  }
}

function toClaim(row: Selectable<ClaimsTable>): Claim {
  return {
    id: row.id,
    contractId: row.contract_id,
    claimantId: row.claimant_id,
    reason: row.reason,
    statement: row.statement,
    sealedVersion: row.sealed_version,
    status: row.status as ClaimStatus,
    filedAt: row.filed_at,
    contestUntil: row.contest_until,
    expiresAt: row.expires_at,
    closedAt: row.closed_at,
    closedBy: row.closed_by,
  };
}

class KyselyAuditLog implements AuditLog {
  constructor(private readonly db: Db) {}

  async append(
    contractId: string,
    actorId: string | null,
    entry: AuditEntry,
  ): Promise<void> {
    // RFC 8785: the same object always gives the same text, so the hash is reproducible.
    const body = canonicalize(entry.body);
    if (body === undefined) throw new Error("Audit body is not serialisable");
    await sql`select handover.append_event(${contractId}::uuid, ${entry.type}, ${actorId}, ${body})`.execute(
      this.db,
    );
  }

  async list(contractId: string): Promise<ChainEvent[]> {
    return this.db
      .selectFrom("contract_events")
      .select([
        "contract_id",
        "seq",
        "type",
        "actor_id",
        "body",
        "occurred_at",
        "prev_hash",
        "hash",
      ])
      .where("contract_id", "=", contractId)
      .orderBy("seq")
      .execute();
  }

  async contractIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("contract_events")
      .select("contract_id")
      .distinct()
      .orderBy("contract_id")
      .execute();
    return rows.map((r) => r.contract_id);
  }
}

class KyselyFiles implements FileRepository {
  constructor(private readonly db: Db) {}

  async find(fileId: string): Promise<EnvelopeFile | null> {
    const row = await this.db
      .selectFrom("files")
      .selectAll()
      .where("id", "=", fileId)
      .executeTakeFirst();
    return row ? toFile(row) : null;
  }

  async lockFor(contractId: string): Promise<EnvelopeFile[]> {
    const rows = await this.db
      .selectFrom("files")
      .selectAll()
      .where("contract_id", "=", contractId)
      .where("deleted_at", "is", null)
      .orderBy("id")
      .forUpdate()
      .execute();
    return rows.map(toFile);
  }

  async insert(
    files: (Pick<EnvelopeFile, "contractId" | "ownerId" | "size" | "parts"> & {
      createdAt: Date;
    })[],
  ): Promise<EnvelopeFile[]> {
    const added: EnvelopeFile[] = [];
    // One by one: the ids must come back in the order of the files.
    for (const file of files) {
      const row = await this.db
        .insertInto("files")
        .values({
          contract_id: file.contractId,
          owner_id: file.ownerId,
          size: file.size,
          parts: file.parts,
          created_at: file.createdAt,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      added.push(toFile(row));
    }
    return added;
  }

  async markUploaded(fileId: string, part: number): Promise<boolean> {
    const row = await this.db
      .updateTable("files")
      .set({
        uploaded_parts: sql<
          number[]
        >`case when ${part}::int = any(uploaded_parts) then uploaded_parts else array_append(uploaded_parts, ${part}::int) end`,
      })
      .where("id", "=", fileId)
      .where("attached_at", "is", null)
      .where("deleted_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    return row !== undefined;
  }

  async attach(fileIds: string[], at: Date): Promise<void> {
    await this.db
      .updateTable("files")
      .set({ attached_at: at })
      .where("id", "in", fileIds)
      .where("attached_at", "is", null)
      .execute();
  }

  async markDeleted(
    contractId: string,
    at: Date,
    keep: string[],
  ): Promise<number> {
    let query = this.db
      .updateTable("files")
      .set({ deleted_at: at })
      .where("contract_id", "=", contractId)
      .where("deleted_at", "is", null);
    if (keep.length > 0) query = query.where("id", "not in", keep);
    return Number((await query.executeTakeFirst()).numUpdatedRows);
  }

  async markAbandoned(before: Date, at: Date): Promise<number> {
    const result = await this.db
      .updateTable("files")
      .set({ deleted_at: at })
      .where("created_at", "<", before)
      .where("attached_at", "is", null)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows);
  }

  async lockDeleted(max: number, contractId?: string): Promise<EnvelopeFile[]> {
    let query = this.db
      .selectFrom("files")
      .selectAll()
      .where("deleted_at", "is not", null);
    if (contractId) query = query.where("contract_id", "=", contractId);
    const rows = await query.orderBy("id").limit(max).forUpdate().execute();
    return rows.map(toFile);
  }

  async remove(fileIds: string[]): Promise<void> {
    await this.db.deleteFrom("files").where("id", "in", fileIds).execute();
  }

  async lockStoredBytes(
    ownerId: string,
  ): Promise<{ owner: number; total: number }> {
    await sql`select pg_advisory_xact_lock(hashtext('handover.files'))`.execute(
      this.db,
    );
    const row = await this.db
      .selectFrom("files")
      .select([
        sql<string>`coalesce(sum(size) filter (where owner_id = ${ownerId} and deleted_at is null), 0)`.as(
          "owner",
        ),
        sql<string>`coalesce(sum(size), 0)`.as("total"),
      ])
      .executeTakeFirstOrThrow();
    return { owner: Number(row.owner), total: Number(row.total) };
  }

  async attachedCounts(contractIds: string[]): Promise<Map<string, number>> {
    if (contractIds.length === 0) return new Map();
    const rows = await this.db
      .selectFrom("files")
      .select(["contract_id", sql<string>`count(*)`.as("count")])
      .where("contract_id", "in", contractIds)
      .where("attached_at", "is not", null)
      .where("deleted_at", "is", null)
      .groupBy("contract_id")
      .execute();
    return new Map(rows.map((r) => [r.contract_id, Number(r.count)]));
  }
}

function toFile(row: Selectable<FilesTable>): EnvelopeFile {
  return {
    id: row.id,
    contractId: row.contract_id,
    ownerId: row.owner_id,
    size: row.size,
    parts: row.parts,
    uploadedParts: row.uploaded_parts,
    attached: row.attached_at !== null,
    deleted: row.deleted_at !== null,
  };
}

function store(db: Executor): HandoverStore {
  const scoped = handover(db);
  const outbox = new TransactionalOutbox(db, {
    schema: "handover",
    context: { correlationId: currentCorrelationId() ?? newId() },
    clock: systemClock,
  });
  const events: EventPublisher = {
    publish: async (event, options) => {
      await outbox.publish(event, options);
    },
  };
  return {
    contracts: new KyselyContracts(scoped),
    sealings: new KyselySealings(scoped),
    claims: new KyselyClaims(scoped),
    files: new KyselyFiles(scoped),
    audit: new KyselyAuditLog(scoped),
    events,
  };
}

/** Handover's repositories on its connection (svc_handover) or one of its transactions. */
@Injectable()
export class KyselyHandoverStores implements HandoverStores {
  readonly root: HandoverStore;

  constructor(@Inject(DATABASE) private readonly db: Kysely<any>) {
    this.root = store(db);
  }

  bind(tx: Executor): HandoverStore {
    return store(tx);
  }

  transaction<T>(work: (store: HandoverStore) => Promise<T>): Promise<T> {
    return this.db.transaction().execute((tx) => work(store(tx)));
  }
}

function toContract(
  row: Selectable<ContractsTable>,
  accessorId: string,
  validatorIds: string[],
  departures: Departure[] = [],
): Contract {
  return {
    id: row.id,
    ownerId: row.owner_id,
    category: row.category as Category,
    description: row.description,
    status: row.status as Status,
    version: row.version,
    sealedVersion: row.sealed_version,
    contestDays: row.contest_days,
    incapacityAllowed: row.incapacity_allowed,
    accessorId,
    validatorIds,
    departures,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
