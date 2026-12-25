import { SyncUnavailable } from "@cell/executor";
import { existsSync, fchmodSync, fstatSync } from "node:fs";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import { dependencyHelperMain } from "#linux-backend";
import type { WorkspaceFilesystem } from "#linux-workspace-fs";

import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

function emulateSpecialModes(fs: WorkspaceFilesystem, setgidTree: boolean): void {
  const open = fs.openEntry.bind(fs);
  const childDirectory = fs.childDirectory.bind(fs);
  const close = fs.closeFd.bind(fs);
  const stat = fs.entryStat.bind(fs);
  const modes = new Map<number, bigint>();
  fs.openEntry = (parent, name): number => {
    const fd = open(parent, name);
    if (name === "fixture-setuid") modes.set(fd, 0o4000n);
    if (name === "fixture-setgid") modes.set(fd, 0o2000n);
    return fd;
  };
  fs.childDirectory = (parent, name): number | undefined => {
    const fd = childDirectory(parent, name);
    if (setgidTree && name === "tree" && fd !== undefined) modes.set(fd, 0o2000n);
    return fd;
  };
  fs.closeFd = (fd): void => {
    modes.delete(fd);
    close(fd);
  };
  fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
    const result = await stat(fd);
    // The portable host may strip set-id bits even when chmod succeeds.
    result.mode |= modes.get(fd) ?? 0n;
    // Linux reports symlink permissions as 0777 regardless of umask.
    if (result.isSymbolicLink()) result.mode |= 0o777n;
    return result;
  };
}

/**
 * `fs` is the filesystem whose refusals are overridden. A test passes its own, with the rename
 * hooked, to act between two steps of the override.
 */
export function portableDependencyFilesystem(
  fs: WorkspaceFilesystem = portableWorkspaceFilesystem(),
): WorkspaceFilesystem {
  const [, , action, staging] = Bun.argv;
  emulateSpecialModes(
    fs,
    action === "publish" &&
      staging !== undefined &&
      existsSync(join(staging, "cache", "fixture-setgid-tree")),
  );
  const move = fs.moveEntry.bind(fs);
  fs.moveEntry = (parent, name, destination, leaf): void => {
    try {
      move(parent, name, destination, leaf);
    } catch (error) {
      if (!(error instanceof SyncUnavailable) || error.message !== "workspace filesystem: EACCES")
        throw error;
      const fd = fs.childDirectory(parent, name);
      if (fd === undefined) {
        // A concurrent discard moved the entry after the refusal. Asking again gets the answer
        // podman unshare gets at once, instead of the refusal that went stale: a missing entry,
        // or the move of a read-only entry published at the name since. Only the override can
        // make that move, so the bare rename here would fail it with a second refusal.
        fs.moveEntry(parent, name, destination, leaf);
        return;
      }
      // Unlike podman unshare, this fixture has no DAC override for a read-only source directory.
      const previousMode = fstatSync(fd).mode & 0o7777;
      // A mode that already has the write bit needs no change. On a published entry that bit is
      // a concurrent discard's, which clears it after its own move: restoring a mode read inside
      // that window would put the bit back on the tree in trash after the other cleared it.
      const readOnly = (previousMode & 0o200) === 0;
      try {
        if (readOnly) fchmodSync(fd, previousMode | 0o200);
        move(parent, name, destination, leaf);
      } finally {
        if (readOnly) fchmodSync(fd, previousMode);
        fs.closeFd(fd);
      }
    }
  };
  return fs;
}

function dependencyFilesystem(): WorkspaceFilesystem {
  const fs = portableDependencyFilesystem();
  const [, , action, workspace] = Bun.argv;
  if (
    action !== "mountpoints" ||
    workspace === undefined ||
    !existsSync(join(workspace, "packages", ".fixture-other-mount"))
  )
    return fs;
  const open = fs.childDirectory.bind(fs);
  let foreign: number | undefined;
  fs.childDirectory = (fd, name): number | undefined => {
    const child = open(fd, name);
    if (name === "packages") foreign = child;
    return child;
  };
  fs.mountId = (fd): Promise<string> => Promise.resolve(fd === foreign ? "foreign" : "workspace");
  return fs;
}

if (import.meta.main) {
  const uid = getuid?.();
  const gid = getgid?.();
  if (uid === undefined || gid === undefined) throw new Error("test service identity unavailable");
  await dependencyHelperMain(dependencyFilesystem, { owner: { uid, gid }, syncfs: false });
}
