import { Inject, Injectable } from "@nestjs/common";
import type { Clock, Logger } from "@lib/kernel";
import { contractDeleted } from "../domain/audit-events.js";
import { verifyChain } from "../domain/audit-chain.js";
import { leaveContract, revokeContract } from "./endings.js";
import { discardFiles } from "./files.js";
import { CLOCK, type HandoverStore, SHA256, type Sha256Hex } from "./ports.js";

/** Handover's reactions to the other services' events. Each runs in the event's transaction. */
@Injectable()
export class HandoverEvents {
  constructor(
    @Inject(SHA256) private readonly sha256: Sha256Hex,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * The account is gone (account deletion). Its drafts are deleted and its sealed contracts revoked:
   * nobody will open them. Released ones stay, for their accessor. The others lose their description:
   * their participants keep the category and the log, not what the owner wrote. In other people's
   * contracts it leaves, as when a role is refused (endings.ts, leaveContract): it stays named but its keys
   * are gone, a claim that can no longer succeed is closed, and the owner is told to re-seal with someone
   * else.
   */
  async userDeleted(
    store: HandoverStore,
    userId: string,
  ): Promise<{ deleted: number; revoked: number; left: number }> {
    const now = this.clock.now();
    const result = { deleted: 0, revoked: 0, left: 0 };
    for (const contract of await store.contracts.listFor(userId)) {
      if (contract.ownerId === userId) {
        if (contract.status === "draft") {
          await store.contracts.delete(contract.id);
          await discardFiles(store, contract.id, now);
          await store.audit.append(
            contract.id,
            null,
            contractDeleted("account_deleted"),
          );
          result.deleted++;
          continue;
        }
        if (contract.status === "active" || contract.status === "claimed") {
          await revokeContract(store, contract, {
            actor: null,
            reason: "account_deleted",
            at: now,
          });
          result.revoked++;
        }
        // Revoked now or earlier: nobody is left to read what the owner wrote.
        if (contract.status !== "released" && contract.description !== null) {
          await store.contracts.eraseDescription(contract.id);
        }
        continue;
      }
      if (contract.status === "released" || contract.status === "revoked") {
        continue;
      }
      await leaveContract(store, contract.id, {
        userId,
        reason: "account_deleted",
        at: now,
      });
      result.left++;
    }
    return result;
  }

  /** Checks every contract's chain; a broken one is an incident, logged as an error. */
  async verifyAll(
    store: HandoverStore,
    logger: Logger,
  ): Promise<{ checked: number; broken: string[] }> {
    const broken: string[] = [];
    const ids = await store.audit.contractIds();
    for (const id of ids) {
      const check = verifyChain(id, await store.audit.list(id), this.sha256);
      if (!check.ok) {
        broken.push(id);
        logger.error(
          `Audit log of contract ${id} is broken at event ${check.brokenAt}`,
        );
      }
    }
    return { checked: ids.length, broken };
  }
}
