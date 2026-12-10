import { SyncUnavailable } from "@cell/executor";
import { fchmodSync, fstatSync } from "node:fs";
import { getgid, getuid } from "node:process";

import { dependencyHelperMain } from "#linux-backend";
import type { WorkspaceFilesystem } from "#linux-workspace-fs";

import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

function portableDependencyFilesystem(): WorkspaceFilesystem {
  const fs = portableWorkspaceFilesystem();
  const open = fs.openEntry.bind(fs);
  const stat = fs.entryStat.bind(fs);
  let setuid: number | undefined;
  fs.openEntry = (parent, name): number => {
    const fd = open(parent, name);
    setuid = name === "fixture-setuid" ? fd : undefined;
    return fd;
  };
  fs.entryStat = async (fd): ReturnType<WorkspaceFilesystem["entryStat"]> => {
    const result = await stat(fd);
    // The portable host may strip the setuid bit from a regular file.
    if (fd === setuid) result.mode |= 0o4000n;
    return result;
  };
  const move = fs.moveEntry.bind(fs);
  fs.moveEntry = (parent, name, destination, leaf): void => {
    try {
      move(parent, name, destination, leaf);
    } catch (error) {
      if (!(error instanceof SyncUnavailable) || error.message !== "workspace filesystem: EACCES")
        throw error;
      const fd = fs.childDirectory(parent, name);
      if (fd === undefined) throw error;
      // Unlike podman unshare, this fixture has no DAC override for a read-only source directory.
      const previousMode = fstatSync(fd).mode & 0o7777;
      try {
        fchmodSync(fd, previousMode | 0o200);
        move(parent, name, destination, leaf);
      } finally {
        fchmodSync(fd, previousMode);
        fs.closeFd(fd);
      }
    }
  };
  return fs;
}

const uid = getuid?.();
const gid = getgid?.();
if (uid === undefined || gid === undefined) throw new Error("test service identity unavailable");
await dependencyHelperMain(portableDependencyFilesystem, { owner: { uid, gid }, syncfs: false });
