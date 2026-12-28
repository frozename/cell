import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "../workspace/work-pacer.js";

import { isJsonObject, type JsonObject, PrepareInputError } from "./types.js";

/**
 * The most characters in one package name, version, version range, override, catalog entry, package
 * key or package resolution. It is checked before any of them is split. The longest in 14
 * public bun.lock files of up to 4.3 MB has 223, and npm refuses a package name over 214.
 */
export const maxDependencyText = 4096;
/** What checking one entry costs beside its text, in bytes of hashing. */
const entryCost = 256;
/** What checking one character costs, for a range of many short parts. */
const textCost = 16;
/** What comparing one entry of two maps costs, with a value of up to the length limit. */
const equalCost = entryCost + maxDependencyText / 4;

export type SpecMap = ReadonlyMap<string, string>;

const noEntries: JsonObject = new KeyedMap();

export function requireShort(text: string): void {
  if (text.length > maxDependencyText)
    throw new PrepareInputError("Dependency name or version exceeds length limit");
}

/** Counts the work of checking one entry with `characters` of names, keys and ranges. */
export function spendEntry(pacer: WorkPacer, characters = 0): Promise<void> | undefined {
  return pacer.spend(entryCost + characters * textCost);
}

/** Refuses a key over the length limit, before it is compared or split. */
export async function hasCaseCollision(object: JsonObject, pacer: WorkPacer): Promise<boolean> {
  const folded = new KeyedSet<string>();
  for (const key of object.keys()) {
    requireShort(key);
    folded.add(key.toLowerCase());
    await pacer.spend(entryCost + key.length);
  }
  return folded.size !== object.size;
}

export async function isSpecMap(
  value: unknown,
  pacer: WorkPacer,
  isAllowed: (spec: string, name: string) => boolean,
): Promise<boolean> {
  if (!isJsonObject(value)) return false;
  if (await hasCaseCollision(value, pacer)) return false;
  for (const [name, spec] of value) {
    if (typeof spec !== "string") return false;
    requireShort(spec);
    if (!isAllowed(spec, name)) return false;
    await spendEntry(pacer, spec.length);
  }
  return true;
}

/** Whether two maps hold the same entries; a value that is not a map holds none. */
export async function equalEntries(
  left: unknown,
  right: unknown,
  pacer: WorkPacer,
): Promise<boolean> {
  const own = isJsonObject(left) ? left : noEntries;
  const other = isJsonObject(right) ? right : noEntries;
  if (own.size !== other.size) return false;
  for (const [key, value] of own) {
    if (!other.has(key) || other.get(key) !== value) return false;
    await pacer.spend(equalCost);
  }
  return true;
}
