import type { DependencyCaps } from "./types.js";

import { BackendConfigError } from "./backend-config-error.js";
import { record } from "./dependency-inputs.js";

/** What one publish may still add: the fill caps, lowered to what its namespace has left. */
export interface TreeLimits {
  readonly bytes?: number;
  readonly inodes?: number;
}

/** What a published tree counts toward the caps; `bytes` covers its files and its manifest. */
export interface TreeUsage {
  readonly bytes: number;
  readonly inodes: number;
}

const capKeys = ["fillBytes", "fillInodes", "namespaceBytes", "namespaceInodes"] as const;

export function dependencyCaps(caps: DependencyCaps | undefined): DependencyCaps {
  const copy: { -readonly [Key in keyof DependencyCaps]: number } = {};
  for (const key of capKeys) {
    const value = caps?.[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new BackendConfigError(
        "INVALID_OPTION",
        "dependency cache caps must be positive safe integers",
      );
    copy[key] = value;
  }
  return Object.freeze(copy);
}

export function namespaceCapped(caps: DependencyCaps): boolean {
  return caps.namespaceBytes !== undefined || caps.namespaceInodes !== undefined;
}

function lowest(
  fill: number | undefined,
  namespace: number | undefined,
  used: number,
): number | undefined {
  const left = namespace === undefined ? undefined : Math.max(0, namespace - used);
  if (fill === undefined) return left;
  return left === undefined ? fill : Math.min(fill, left);
}

export function treeLimits(caps: DependencyCaps, used: TreeUsage): TreeLimits {
  const bytes = lowest(caps.fillBytes, caps.namespaceBytes, used.bytes);
  const inodes = lowest(caps.fillInodes, caps.namespaceInodes, used.inodes);
  return {
    ...(bytes === undefined ? {} : { bytes }),
    ...(inodes === undefined ? {} : { inodes }),
  };
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The decoded limits of a publish request; absent limits mean no cap. */
export function decodeTreeLimits(value: unknown): TreeLimits {
  if (value === undefined) return {};
  if (!record(value)) throw new Error("Invalid dependency tree limits");
  const { bytes, inodes } = value;
  if ((bytes !== undefined && !count(bytes)) || (inodes !== undefined && !count(inodes)))
    throw new Error("Invalid dependency tree limits");
  return {
    ...(bytes === undefined ? {} : { bytes }),
    ...(inodes === undefined ? {} : { inodes }),
  };
}

/** The recorded or counted usage of a published tree. */
export function decodeTreeUsage(value: unknown): TreeUsage {
  if (!record(value) || !count(value["bytes"]) || !count(value["inodes"]))
    throw new Error("Invalid dependency tree usage");
  return { bytes: value["bytes"], inodes: value["inodes"] };
}

/** Serializes publishes per namespace, so each sees every tree published before it. */
export class NamespaceLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(namespace: string, body: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(namespace) ?? Promise.resolve();
    const done = Promise.withResolvers<undefined>();
    const tail = previous.then(() => done.promise);
    this.tails.set(namespace, tail);
    await previous;
    try {
      return await body();
    } finally {
      done.resolve(undefined);
      if (this.tails.get(namespace) === tail) this.tails.delete(namespace);
    }
  }
}
