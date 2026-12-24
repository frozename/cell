import type { DataPlaneError, ManifestEntry, SandboxKind } from "@cell/contract";

import { createHash } from "node:crypto";

import type { GitImportEntry } from "../exec/types.js";
import type { ArchiveEntry } from "../workspace/sync.js";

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

/**
 * Git records no times, so every entry carries mtime 0 and content alone decides what a later
 * import changes. The workspace synchronization validates the manifest and archive again.
 */
export function gitWorkspace(entries: readonly GitImportEntry[]): {
  readonly manifest: ManifestEntry[];
  readonly archive: ReadonlyMap<string, ArchiveEntry>;
} {
  const manifest: ManifestEntry[] = [];
  const archive = new Map<string, ArchiveEntry>();
  const empty = new Uint8Array(0);
  for (const entry of entries) {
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
      const sha256 = createHash("sha256").update(data).digest("hex");
      manifest.push({ path, type: "file", size: data.byteLength, mtime: 0, mode, sha256 });
      archive.set(path, { ...base, type: "file", size: data.byteLength, mode, data });
    }
  }
  return { manifest, archive };
}
