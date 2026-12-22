import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { confinedIO } from "./dependency-cache.js";
import { leaseIdFromUnitName, safeLeaseName } from "./validation.js";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Durable record of the leases that were registered with `lazyLeaseContainer` and have no
 * container yet. Podman is the only other evidence of a unit, so without this a node restart
 * cannot tell "not created yet, by design" from "created and removed". A mark is cleared before
 * the first `podman create` is attempted (the node fences that window with its replacement mark)
 * and on release, so a container that existed and vanished is never covered by one.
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
    await confinedIO(this.root, this.dir, mkdir, { recursive: true, mode: 0o700 });
    await confinedIO(this.root, path, writeFile, "", { mode: 0o600 });
  }

  async clear(leaseId: string): Promise<void> {
    await confinedIO(this.root, join(this.dir, safeLeaseName(leaseId)), rm, { force: true });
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
}
