import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { WorkPacer } from "../workspace/work-pacer.js";

import { validatePatchHeaders } from "./patch-headers.js";
import { isConfinedPatchPath } from "./patch-path.js";
import {
  type DependencyInputs,
  isJsonObject,
  type JsonObject,
  objectEntries,
  PrepareInputError,
  type ValidatedInputs,
} from "./types.js";

export interface PatchLimits {
  readonly patchCount: number;
  readonly patchFileBytes: number;
  readonly patchTotalBytes: number;
}

/** What one entry of the patch map or one patch file costs beside its text, in bytes of hashing. */
const entryCost = 4096;
/** What checking one character of a path costs, for a path of many short components. */
const pathCost = 32;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function isPatchMap(value: unknown): value is JsonObject | undefined {
  return value === undefined || isJsonObject(value);
}

export async function readPatchMap(
  value: unknown,
  registryKeys: ReadonlySet<string>,
  maxEntries: number,
  pacer: WorkPacer,
): Promise<ReadonlyMap<string, string>> {
  if (!isPatchMap(value)) throw new PrepareInputError("Invalid patched dependencies map");
  const result = new KeyedMap<string, string>();
  if (value === undefined) return result;
  if (value.size > maxEntries) throw new PrepareInputError("Too many patched dependencies");
  for (const [key, path] of objectEntries(value)) {
    if (!registryKeys.has(key))
      throw new PrepareInputError("Patch key does not name a registry package");
    if (typeof path !== "string" || !path.endsWith(".patch") || !isConfinedPatchPath(path))
      throw new PrepareInputError("Invalid patch path");
    result.set(key, path);
    await pacer.spend(entryCost + path.length * pathCost);
  }
  return result;
}

async function validatePatchFile(raw: Uint8Array, pacer: WorkPacer): Promise<void> {
  let text: string;
  try {
    text = decoder.decode(raw);
  } catch {
    throw new PrepareInputError("Invalid patch UTF-8");
  }
  await validatePatchHeaders(text, pacer);
}

async function readPatchFiles(
  patches: DependencyInputs["patches"],
  wanted: ReadonlySet<string>,
  limits: PatchLimits,
  pacer: WorkPacer,
): Promise<ReadonlyMap<string, Uint8Array>> {
  const files = new KeyedMap<string, Uint8Array>();
  let total = 0;
  for (const { path, bytes } of patches) {
    if (!wanted.has(path) || files.has(path)) throw new PrepareInputError("Unexpected patch file");
    if (bytes.byteLength > limits.patchFileBytes)
      throw new PrepareInputError("Patch file exceeds size limit");
    total += bytes.byteLength;
    if (total > limits.patchTotalBytes)
      throw new PrepareInputError("Patch files exceed total size limit");
    files.set(path, new Uint8Array(bytes));
    await pacer.spend(entryCost + bytes.byteLength);
  }
  for (const bytes of files.values()) {
    // Every line of the text is charged for more than decoding it costs.
    await validatePatchFile(bytes, pacer);
  }
  return files;
}

export async function validatePatches(
  root: ReadonlyMap<string, string>,
  lock: ReadonlyMap<string, string>,
  patches: DependencyInputs["patches"],
  limits: PatchLimits,
  pacer: WorkPacer,
): Promise<ValidatedInputs["patches"]> {
  const entries = [...root];
  if (root.size !== lock.size || entries.some(([key, path]) => lock.get(key) !== path))
    throw new PrepareInputError("Manifest and lockfile patch maps do not match");
  const files = await readPatchFiles(patches, new KeyedSet(root.values()), limits, pacer);
  return entries.map(([key, path]) => {
    const bytes = files.get(path);
    if (bytes === undefined) throw new PrepareInputError("Patch file is missing");
    return { key, path, bytes };
  });
}
