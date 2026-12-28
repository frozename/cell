import type { DataPlaneError, ManifestEntry, SandboxKind } from "@cell/contract";

import { KeyedMap } from "@cell/contract/untrusted";
import { createHash } from "node:crypto";

import type { GitImportEntry } from "../exec/types.js";
import type { ArchiveEntry } from "../workspace/sync.js";

import { WorkPacer } from "../workspace/work-pacer.js";

/** The offered kinds whose workspace arrives through `git-in` rather than client sync. */
export function permitsGitIn(kind: SandboxKind): boolean {
  return kind === "terminal" || kind === "scratch";
}

const reasonPattern = /^[a-z][a-z-]{0,63}$/u;

export function gitRefusal(reason: string): DataPlaneError {
  if (reason === "unavailable")
    return { code: "unavailable", sshExit: 69, message: "Git import unavailable" };
  // The reason reaches the client's error line, so only a plain code is echoed.
  return {
    code: "reject",
    sshExit: 65,
    message: reasonPattern.test(reason) ? `Git bundle refused: ${reason}` : "Git bundle refused",
  };
}

const DIRECTORY_MODE = 0o755;

const HASH_CHUNK_BYTES = 1024 * 1024;

async function sha256Hex(data: Uint8Array, pacer: WorkPacer): Promise<string> {
  const hash = createHash("sha256");
  for (let offset = 0; offset < data.byteLength; offset += HASH_CHUNK_BYTES) {
    const chunk = data.subarray(offset, offset + HASH_CHUNK_BYTES);
    hash.update(chunk);
    await pacer.spend(chunk.byteLength);
  }
  return hash.digest("hex");
}

/**
 * Git records no times, so every entry carries mtime 0 and content alone decides what a later
 * import changes. The workspace synchronization validates the manifest and archive again. An
 * imported tree can be far larger than its bundle, so the hashing yields the event loop, and
 * `check` runs at each yield and throws to end the work.
 */
export async function gitWorkspace(
  entries: readonly GitImportEntry[],
  check: () => void,
): Promise<{
  readonly manifest: ManifestEntry[];
  readonly archive: ReadonlyMap<string, ArchiveEntry>;
}> {
  const manifest: ManifestEntry[] = [];
  const archive = new KeyedMap<string, ArchiveEntry>();
  const empty = new Uint8Array(0);
  const pacer = new WorkPacer(check);
  for (const entry of entries) {
    await pacer.spend(0);
    const { path } = entry;
    const base = { path, mtime: "0", sparse: false };
    if (entry.type === "directory") {
      manifest.push({ path, type: "directory", size: 0, mtime: 0, mode: DIRECTORY_MODE });
      archive.set(path, { ...base, type: "directory", size: 0, mode: DIRECTORY_MODE, data: empty });
    } else if (entry.type === "symlink") {
      manifest.push({ path, type: "symlink", size: 0, mtime: 0, mode: 0, link: entry.link });
      archive.set(path, {
        ...base,
        type: "symlink",
        size: 0,
        mode: 0,
        data: empty,
        link: entry.link,
      });
    } else {
      const { data, mode } = entry;
      const sha256 = await sha256Hex(data, pacer);
      manifest.push({ path, type: "file", size: data.byteLength, mtime: 0, mode, sha256 });
      archive.set(path, { ...base, type: "file", size: data.byteLength, mode, data });
    }
  }
  return { manifest, archive };
}

/** The archive entry of each needed path that has one, in the order of `need`. */
export async function neededEntries(
  need: readonly string[],
  archive: ReadonlyMap<string, ArchiveEntry>,
  pacer: WorkPacer,
): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  for (const path of need) {
    const entry = archive.get(path);
    if (entry !== undefined) entries.push(entry);
    await pacer.spend(0);
  }
  return entries;
}
