import { MAX_TRANSFER_BYTES } from "@cell/contract";

import { reject } from "./write-back-rejection.js";

/** What a write-back may cost. Each limit covers the whole bundle, not one tree or one commit. */
export const WRITE_BACK_LIMITS = {
  /** Entries of the pack. */
  packObjects: 1_000_000,
  /** Bytes of the pack's inflated streams. */
  inflatedBytes: MAX_TRANSFER_BYTES,
  /** Bytes of the pack's objects once every delta is applied. */
  expandedBytes: MAX_TRANSFER_BYTES,
  /** Bytes of the client's own objects that deltas name as bases. */
  baseBytes: MAX_TRANSFER_BYTES / 2,
  /** Commits between the base and the head. */
  commits: 100_000,
  /** Distinct objects that the new commits reach: commits, trees and blobs. */
  objects: 1_000_000,
  /** Bytes of those objects. */
  objectBytes: MAX_TRANSFER_BYTES,
  /** Bytes of the distinct trees among them, whose names are kept while links are checked. */
  treeBytes: MAX_TRANSFER_BYTES / 8,
  /** Entries parsed from those trees. */
  treeEntries: 1_000_000,
  /** Bytes of the distinct link targets, which are kept too. */
  linkBytes: MAX_TRANSFER_BYTES / 32,
  /** Steps taken to resolve links, so repeated subtrees cannot expand into unbounded walks. */
  linkSteps: 4 * 1024 * 1024,
};

export type WriteBackCost = keyof typeof WRITE_BACK_LIMITS;
export type WriteBackLimits = Readonly<Record<WriteBackCost, number>>;

/** Counts the work of one write-back and refuses it as soon as a limit is passed. */
export class WriteBackBudget {
  private readonly limits: WriteBackLimits;
  private readonly spent = new Map<WriteBackCost, number>();

  constructor(limits: Partial<WriteBackLimits> = {}) {
    this.limits = { ...WRITE_BACK_LIMITS, ...limits };
  }

  spend(cost: WriteBackCost, amount: number): void {
    const total = this.total(cost) + amount;
    this.spent.set(cost, total);
    if (total > this.limits[cost]) reject("oversized");
  }

  total(cost: WriteBackCost): number {
    return this.spent.get(cost) ?? 0;
  }
}
