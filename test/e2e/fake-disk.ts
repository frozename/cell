import type { ArchiveEntry, WorkspaceApplier } from "@cell/executor";

import { chmod, lutimes, mkdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Milliseconds from a PAX or ustar timestamp: whole seconds and an optional fraction. */
function entryMs(mtime: string): number {
  const [seconds = "0", fraction = ""] = mtime.split(".");
  return Number(seconds) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
}

// Half a millisecond past the target keeps the kernel's nanosecond truncation of the
// floating-point seconds on the right millisecond, which the manifest compares exactly.
function entryTime(entry: ArchiveEntry): number {
  return (entryMs(entry.mtime) + 0.5) / 1000;
}

async function writeEntry(root: string, entry: ArchiveEntry): Promise<void> {
  const path = join(root, entry.path);
  if (entry.type === "directory") {
    await mkdir(path, { recursive: true });
    await chmod(path, entry.mode);
    return;
  }
  await mkdir(dirname(path), { recursive: true });
  await rm(path, { force: true, recursive: true });
  if (entry.type === "symlink") {
    await symlink(entry.link ?? "", path);
    return;
  }
  await writeFile(path, entry.data, { mode: entry.mode });
  await chmod(path, entry.mode);
}

/**
 * A workspace applier that writes the archive into a real directory, so a released lease leaves
 * a tree the fake backend's revalidation can walk and a later lease can adopt. Times are set
 * after every write, deepest path first, so writing a child does not move its directory's mtime.
 */
export function diskApplier(root: string): WorkspaceApplier {
  return {
    inspect: () => Promise.resolve([]),
    async removeEntries(paths): Promise<void> {
      for (const path of paths) await rm(join(root, path), { force: true, recursive: true });
    },
    async installEntries(entries): Promise<void> {
      for (const entry of entries) await writeEntry(root, entry);
      for (const entry of entries.toReversed()) {
        const time = entryTime(entry);
        const path = join(root, entry.path);
        await (entry.type === "symlink" ? lutimes(path, time, time) : utimes(path, time, time));
      }
    },
  };
}

/** The on-disk tree operations a reusing node asks of its backend. */
export type DiskTrees = {
  create(id: string): Promise<void>;
  adopt(donorId: string, newLeaseId: string): Promise<void>;
  remove(id: string): Promise<void>;
  quarantine(id: string): Promise<void>;
  removeQuarantined(id: string): Promise<void>;
};

export function diskTrees(root: string): DiskTrees {
  const parked = (id: string): string => join(root, ".quarantine", id);
  return {
    create: async (id): Promise<void> => {
      await mkdir(join(root, id));
    },
    adopt: (donorId, newLeaseId): Promise<void> =>
      rename(join(root, donorId), join(root, newLeaseId)),
    remove: (id): Promise<void> => rm(join(root, id), { force: true, recursive: true }),
    quarantine: async (id): Promise<void> => {
      await mkdir(join(root, ".quarantine"), { recursive: true });
      await rename(join(root, id), parked(id));
    },
    removeQuarantined: (id): Promise<void> => rm(parked(id), { force: true, recursive: true }),
  };
}
