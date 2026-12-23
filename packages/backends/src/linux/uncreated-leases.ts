import type { FileHandle } from "node:fs/promises";

import { mkdir, open, readdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { confinedIO } from "./dependency-cache.js";
import { leaseIdFromUnitName, safeLeaseName } from "./validation.js";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function synced(handle: Promise<FileHandle>): Promise<void> {
  const opened = await handle;
  try {
    await opened.sync();
  } finally {
    await opened.close();
  }
}

/**
 * Durable record of the leases that were registered with `lazyLeaseContainer` and have no
 * container yet. Podman is the only other evidence of a unit, so without this a node restart
 * cannot tell "not created yet, by design" from "created and removed". A mark is cleared before
 * every `podman create` (the node fences a lazy create's window with its replacement mark) and on
 * release, so a container that existed and vanished is never covered by one.
 *
 * The lease database commits with a full sync, so a mark and its removal are synced to disk
 * before they are reported: otherwise a crash could keep a lease row whose mark was lost, and
 * startup would end the unused lease as missing, or bring back a cleared mark that keeps an ended
 * lease live. A mark is an empty file, so creating it in place cannot leave a partial one, and
 * the file and its directory are synced instead of renaming a temporary file over it.
 */
export class UncreatedLeases {
  private readonly root: string;
  private readonly dir: string;

  constructor(root: string) {
    this.root = root;
    this.dir = join(root, "uncreated-leases");
  }

  async mark(leaseId: string): Promise<void> {
    const path = join(this.dir, safeLeaseName(leaseId));
    const created = await confinedIO(this.root, this.dir, mkdir, { recursive: true, mode: 0o700 });
    await synced(confinedIO(this.root, path, open, "w", 0o600));
    await this.syncDirectory();
    // The directory's own entry in the root must last as long as the marks inside it.
    if (created !== undefined) await synced(confinedIO(dirname(this.root), this.root, open, "r"));
  }

  /** Resolves true when a mark was removed, false when the lease had none. */
  async clear(leaseId: string): Promise<boolean> {
    try {
      await confinedIO(this.root, join(this.dir, safeLeaseName(leaseId)), unlink);
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
    await this.syncDirectory();
    return true;
  }

  async list(): Promise<ReadonlySet<string>> {
    let names: string[];
    try {
      names = await confinedIO<Promise<string[]>, [{ encoding: "utf8" }]>(
        this.root,
        this.dir,
        readdir,
        { encoding: "utf8" },
      );
    } catch (error) {
      if (missing(error)) return new Set();
      throw error;
    }
    const ids = new Set<string>();
    for (const name of names) {
      const id = leaseIdFromUnitName(name);
      if (id !== undefined) ids.add(id);
    }
    return ids;
  }

  private async syncDirectory(): Promise<void> {
    await synced(confinedIO(this.root, this.dir, open, "r"));
  }
}
