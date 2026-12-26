import {
  type ManifestEntry,
  parseManifestPaced,
  parseSyncPlanResponsePaced,
  parseWorkspaceInspectionPaced,
  type SyncPlanResponse,
} from "@cell/contract";

import type { WorkPacer } from "./work-pacer.js";

type Parse<T> = (value: unknown, spent: WorkPacer["spend"]) => Promise<T | undefined>;

/**
 * Values of one kind that this process has validated. Membership is the decision, not a property
 * an object could carry, so data from outside never passes for one. Whoever holds such a value
 * must not change it.
 */
class Validated<T extends object> {
  private readonly values = new WeakMap<object, T>();
  private readonly validate: Parse<T>;

  constructor(validate: Parse<T>) {
    this.validate = validate;
  }

  known(value: unknown): T | undefined {
    return typeof value === "object" && value !== null ? this.values.get(value) : undefined;
  }

  mark(value: T): T {
    this.values.set(value, value);
    return value;
  }

  async parse(value: unknown, pacer: WorkPacer): Promise<T | undefined> {
    const known = this.known(value);
    if (known !== undefined) return known;
    const parsed = await this.validate(value, pacer.spend);
    return parsed === undefined ? undefined : this.mark(parsed);
  }
}

export const manifests = new Validated<ManifestEntry[]>(parseManifestPaced);
export const inspections = new Validated<ManifestEntry[]>(parseWorkspaceInspectionPaced);
export const planResponses = new Validated<SyncPlanResponse>(parseSyncPlanResponsePaced);

/**
 * Validates a sync manifest in steps between which the event loop is yielded; undefined when it
 * is invalid. A manifest this returned is returned again as it is, so the layers one request
 * passes through validate it once between them.
 */
export async function parseManifest(
  value: unknown,
  pacer: WorkPacer,
): Promise<ManifestEntry[] | undefined> {
  return await manifests.parse(value, pacer);
}

/** Validates a sync plan's reply in the same way. */
export async function parsePlanResponse(
  value: unknown,
  pacer: WorkPacer,
): Promise<SyncPlanResponse | undefined> {
  return await planResponses.parse(value, pacer);
}

const checkedRows = new WeakSet<object>();

/**
 * Records that a parser has checked every row of an inspection and that no two rows have the same
 * path, so that they are not checked again.
 */
export function checkedInspection<T extends object>(rows: T): T {
  checkedRows.add(rows);
  return rows;
}

export function isCheckedInspection(rows: object): boolean {
  return checkedRows.has(rows);
}
