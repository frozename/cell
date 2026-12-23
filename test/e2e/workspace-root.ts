import { readdir } from "node:fs/promises";
import { join } from "node:path";

// The backend keeps .stage as its permanent shared staging directory; the GC test requires it empty.
const stage = ".stage";

function message(root: string, entries: readonly string[]): string {
  return [
    `Workspace root ${root} holds entries left by an earlier run:`,
    ...entries.map((entry) => "  " + entry),
    "This run's GC cannot collect them, so the GC test would fail. Remove them before running again.",
    "Files written from inside the container can only be removed inside the Podman user namespace:",
    ...entries.map((entry) => "  podman unshare rm -rf --one-file-system -- " + join(root, entry)),
  ].join("\n");
}

export class StaleWorkspaceRootError extends Error {
  override readonly name = "StaleWorkspaceRootError";
  readonly entries: readonly string[];

  constructor(root: string, entries: readonly string[]) {
    super(message(root, entries));
    this.entries = entries;
  }
}

async function names(path: string): Promise<string[]> {
  try {
    return (await readdir(path)).sort();
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

/**
 * Fails when the fixed e2e workspace root holds anything but an empty `.stage`.
 * Each run starts a fresh node database, so its GC knows only its own leases and never collects
 * what an interrupted earlier run left. Checking for leftovers, rather than against a snapshot
 * taken at the start, reports them instead of hiding them.
 */
export async function assertWorkspaceRootClean(root: string): Promise<void> {
  const leftovers = [
    ...(await names(root)).filter((name) => name !== stage),
    ...(await names(join(root, stage))).map((name) => stage + "/" + name),
  ];
  if (leftovers.length > 0) throw new StaleWorkspaceRootError(root, leftovers);
}
