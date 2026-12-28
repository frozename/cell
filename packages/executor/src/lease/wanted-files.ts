import type { ManifestEntry } from "@cell/contract";

import { KeyedMap } from "@cell/contract/untrusted";

import type { WorkPacer } from "../workspace/work-pacer.js";

type WantedFile = Pick<ManifestEntry, "path" | "size">;

export async function sizesByPath(
  files: readonly WantedFile[],
  pacer: WorkPacer,
): Promise<ReadonlyMap<string, number>> {
  const sizes = new KeyedMap<string, number>();
  for (const { path, size } of files) {
    sizes.set(path, size);
    await pacer.spend(0);
  }
  return sizes;
}

/** Whether `files`, whose paths are distinct, are exactly those `sizes` holds. */
export async function sameFiles(
  sizes: ReadonlyMap<string, number> | undefined,
  files: readonly WantedFile[],
  pacer: WorkPacer,
): Promise<boolean> {
  if (sizes?.size !== files.length) return false;
  for (const { path, size } of files) {
    if (sizes.get(path) !== size) return false;
    await pacer.spend(0);
  }
  return true;
}
