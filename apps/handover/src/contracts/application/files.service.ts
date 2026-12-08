import { Inject, Injectable } from "@nestjs/common";
import type { ReservedFile } from "@lib/contracts";
import {
  type Clock,
  ConflictError,
  InvalidInputError,
  type Logger,
  NotFoundError,
  UnprocessableError,
} from "@lib/kernel";
import { type Contract, type Role, roleOf } from "../domain/contract.js";
import {
  ABANDONED_FILE_MS,
  assertFileSizes,
  assertHoldsFiles,
  type EnvelopeFile,
  partBytes,
  partCount,
  partKey,
  partKeys,
} from "../domain/files.js";
import { assertAllowed } from "../domain/lifecycle.js";
import { discardFiles } from "./files.js";
import {
  CLOCK,
  FILE_QUOTAS,
  FILE_STORAGE,
  type FileQuotas,
  type FileStorage,
  HANDOVER_STORES,
  type HandoverStore,
  type HandoverStores,
} from "./ports.js";

/** The storage did not do what it was asked: nothing is wrong with the database, so its transaction may go on. */
class StorageError extends Error {}

/** Files erased per round: each is at most 7 objects, and the storage takes 1,000 a request. */
const PURGE_BATCH = 100;

/**
 * The encrypted files of "memories" envelopes. The owner reserves them, sends their parts, then seals the envelope that
 * lists them (files.ts, attachFiles); only then can they be read, by the owner, and by the accessor once released.
 * Anyone else, the accessor before that included, gets "not found".
 */
@Injectable()
export class FilesService {
  constructor(
    @Inject(HANDOVER_STORES) private readonly stores: HandoverStores,
    /** Null where no storage is configured: no file can be added. */
    @Inject(FILE_STORAGE) private readonly storage: FileStorage | null,
    @Inject(FILE_QUOTAS) private readonly quotas: FileQuotas,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Room for the files the next sealing adds, all at once: too many or too big, nothing is sent for nothing. Those
   * reserved before and never sealed (an upload given up) make room for them.
   */
  async reserve(
    me: string,
    id: string,
    sizes: number[],
  ): Promise<ReservedFile[]> {
    if (sizes.length === 0) throw new InvalidInputError("No file to reserve");
    assertFileSizes(sizes);
    return this.stores.transaction(async (store) => {
      const contract = await store.contracts.lock(id);
      const role = contract ? roleOf(contract, me) : null;
      if (!contract || !role) throw new NotFoundError("Contract not found");
      assertAllowed("seal", contract, role);
      assertHoldsFiles(contract.category);
      if (!this.storage) {
        throw new UnprocessableError("Files cannot be added for now");
      }
      const attached = (await store.files.lockFor(id)).filter(
        (f) => f.attached,
      );
      await discardFiles(
        store,
        id,
        this.clock.now(),
        attached.map((f) => f.id),
      );
      const added = sizes.reduce((sum, size) => sum + size, 0);
      // In all, files to erase still take room until they are; an account's own no longer count.
      const stored = await store.files.lockStoredBytes(me);
      if (stored.owner + added > this.quotas.accountBytes) {
        throw new UnprocessableError(
          "The files of your envelopes take all the room an account has",
        );
      }
      if (stored.total + added > this.quotas.totalBytes) {
        throw new UnprocessableError("No room for more files for now");
      }
      const files = await store.files.insert(
        sizes.map((size) => ({
          contractId: id,
          ownerId: me,
          size,
          parts: partCount(size),
          createdAt: this.clock.now(),
        })),
      );
      return files.map(({ id, size, parts }) => ({ id, size, parts }));
    });
  }

  /** Keeps one encrypted part. Sent again (an answer that got lost), it replaces itself. */
  async putPart(
    me: string,
    id: string,
    fileId: string,
    n: number,
    bytes: Uint8Array,
  ): Promise<void> {
    const store = this.stores.root;
    const { contract, role } = await this.visible(me, id);
    assertAllowed("seal", contract, role);
    const file = await this.file(id, fileId, n);
    if (file.attached) {
      throw new ConflictError("This file is sealed: it can no longer change");
    }
    const expected = partBytes(file, n);
    if (bytes.length !== expected) {
      throw new InvalidInputError(
        `Part ${n} is ${expected} bytes, not ${bytes.length}`,
      );
    }
    const key = partKey(fileId, n);
    await this.storageOrThrow().put(key, bytes);
    if (await store.files.markUploaded(fileId, n)) return;
    // Changed while the part was being written. Sealed meanwhile: an earlier sending of this same part had arrived.
    // Given up meanwhile: the purge may have passed before this object was there, so it goes now.
    const now = await store.files.find(fileId);
    if (now && !now.deleted) return;
    await this.storageOrThrow().delete([key]);
    throw new ConflictError("This file was given up meanwhile: send it again");
  }

  /** One encrypted part of a sealed file, for the owner, or for the accessor once released. */
  async part(
    me: string,
    id: string,
    fileId: string,
    n: number,
  ): Promise<Uint8Array> {
    const { contract, role } = await this.visible(me, id);
    if (
      role === "validator" ||
      (role === "accessor" && contract.status !== "released")
    ) {
      throw new NotFoundError("File not found");
    }
    const file = await this.file(id, fileId, n);
    if (!file.attached) throw new NotFoundError("File not found");
    const bytes = await this.storageOrThrow().get(partKey(fileId, n));
    if (!bytes) throw new Error(`Part ${n} of file ${fileId} is missing`);
    return bytes;
  }

  /** Erases for good the files marked to erase (those of one contract, or all): their objects, then their rows. */
  async purge(store: HandoverStore, contractId?: string): Promise<number> {
    let erased = 0;
    for (;;) {
      const files = await store.files.lockDeleted(PURGE_BATCH, contractId);
      if (files.length === 0) return erased;
      await this.erase(files.flatMap(partKeys));
      await store.files.remove(files.map((f) => f.id));
      erased += files.length;
    }
  }

  /**
   * Daily: erases the files reserved a day ago and never sealed, and whatever an event failed to erase. A storage that
   * does not answer is logged, and tried again the next day: the rest of the retention must not wait for it.
   */
  async retention(store: HandoverStore, logger: Logger): Promise<number> {
    const now = this.clock.now();
    await store.files.markAbandoned(
      new Date(now.getTime() - ABANDONED_FILE_MS),
      now,
    );
    try {
      return await this.purge(store);
    } catch (error) {
      if (!(error instanceof StorageError)) throw error;
      logger.error(`Files to erase were not: ${error.message}`);
      return 0;
    }
  }

  private async erase(keys: string[]): Promise<void> {
    try {
      await this.storageOrThrow().delete(keys);
    } catch (error) {
      throw new StorageError((error as Error).message, { cause: error });
    }
  }

  private storageOrThrow(): FileStorage {
    if (!this.storage) throw new Error("No file storage is configured");
    return this.storage;
  }

  private async visible(
    me: string,
    id: string,
  ): Promise<{ contract: Contract; role: Role }> {
    const contract = await this.stores.root.contracts.find(id);
    const role = contract ? roleOf(contract, me) : null;
    if (!contract || !role) throw new NotFoundError("Contract not found");
    return { contract, role };
  }

  /** The contract's file, if it has that part and is not to erase. */
  private async file(
    contractId: string,
    fileId: string,
    n: number,
  ): Promise<EnvelopeFile> {
    const file = await this.stores.root.files.find(fileId);
    if (
      !file ||
      file.deleted ||
      file.contractId !== contractId ||
      !Number.isInteger(n) ||
      n < 1 ||
      n > file.parts
    ) {
      throw new NotFoundError("File not found");
    }
    return file;
  }
}
