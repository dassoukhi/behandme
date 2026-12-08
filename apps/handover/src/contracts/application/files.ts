import { FilesPurgeDue } from "@lib/contracts";
import { ConflictError } from "@lib/kernel";
import type { Contract } from "../domain/contract.js";
import {
  assertFileSizes,
  assertHoldsFiles,
  isComplete,
} from "../domain/files.js";
import type { HandoverStore } from "./ports.js";

// What a sealing or the end of a contract does to its files. Always in the transaction of that change, after the
// statement that locks the contract's row: a reservation made meanwhile waits, or is seen here.

/**
 * A sealing lists every file the envelope now holds: they are attached, and the contract's others (replaced, removed, or
 * never sent in full) are to erase.
 */
export async function attachFiles(
  store: HandoverStore,
  contract: Contract,
  fileIds: string[],
  at: Date,
): Promise<void> {
  if (fileIds.length > 0) {
    assertHoldsFiles(contract.category);
    const files = (await store.files.lockFor(contract.id)).filter((f) =>
      fileIds.includes(f.id),
    );
    if (files.length !== new Set(fileIds).size || !files.every(isComplete)) {
      throw new ConflictError(
        "A file is missing or was not sent in full: send it again",
      );
    }
    assertFileSizes(files.map((f) => f.size));
    await store.files.attach(fileIds, at);
  }
  await discardFiles(store, contract.id, at, fileIds);
}

/** Marks the contract's files (but `keep`) to erase, and asks for it: nobody will read them any more. */
export async function discardFiles(
  store: HandoverStore,
  contractId: string,
  at: Date,
  keep: string[] = [],
): Promise<void> {
  if ((await store.files.markDeleted(contractId, at, keep)) > 0) {
    await store.events.publish(FilesPurgeDue.create({ contractId }));
  }
}
