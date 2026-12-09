import { SyncLeaseInvalid, SyncQuota, SyncReject, SyncUnavailable } from "@cell/executor";
import { exit } from "node:process";
import { setImmediate } from "node:timers/promises";

import type { Identity, WorkspaceFilesystem } from "./workspace-fs.js";
import type { InstallEntry, WorkspaceBatch } from "./workspace-protocol.js";

import { linuxWorkspaceFilesystem } from "./workspace-fs.js";
import { WorkspaceInput } from "./workspace-input.js";
import { batchExit, stagingReadyByte } from "./workspace-protocol.js";

function target(path: string): { parts: string[]; name: string } {
  const parts = path.split("/");
  const name = parts.pop();
  if (name === undefined) throw new SyncReject();
  return { parts, name };
}

class WorkspaceTransaction {
  private readonly input = new WorkspaceInput();
  private readonly fs: WorkspaceFilesystem;

  constructor(fs: WorkspaceFilesystem) {
    this.fs = fs;
  }

  private async permit(): Promise<void> {
    await Bun.write(Bun.stdout, Uint8Array.of(stagingReadyByte));
    await this.input.beginPublication();
  }

  private async removePaths(workspaceFd: number, paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      await setImmediate();
      this.input.check();
      const { parts, name } = target(path);
      const parentFd = this.fs.pathParent(workspaceFd, parts);
      if (parentFd < 0) continue;
      try {
        this.fs.removeEntry(parentFd, name);
      } finally {
        this.fs.closeFd(parentFd);
      }
    }
  }

  private async prepareEntry(
    batchFd: number,
    entry: InstallEntry,
    key: string,
    owner: Identity,
  ): Promise<void> {
    await this.input.expectEntry(entry);
    if (entry.type === "file")
      await this.fs.stageFile(batchFd, key, entry.mode, owner, this.input.bytes(entry.size));
    if (entry.type === "directory") await this.fs.stageDirectory(batchFd, key, owner);
    if (entry.type === "symlink") this.fs.stageLink(batchFd, key, entry.link, owner);
    this.fs.setTimestamp(batchFd, key, entry.mtime);
  }

  private publishEntry(
    batchFd: number,
    workspaceFd: number,
    entry: InstallEntry,
    key: string,
  ): void {
    const { parts, name } = target(entry.path);
    const parentFd = this.fs.pathParent(workspaceFd, parts);
    if (parentFd < 0) throw new SyncReject();
    try {
      if (entry.type === "directory") {
        const existingFd = this.fs.childDirectory(parentFd, name);
        if (existingFd !== undefined) {
          this.fs.closeFd(existingFd);
          return;
        }
      }
      this.fs.moveEntry(batchFd, key, parentFd, name);
    } finally {
      this.fs.closeFd(parentFd);
    }
  }

  private async finishDirectory(workspaceFd: number, entry: InstallEntry): Promise<void> {
    const { parts, name } = target(entry.path);
    const parentFd = this.fs.pathParent(workspaceFd, parts);
    if (parentFd < 0) throw new SyncReject();
    try {
      const dirFd = this.fs.childDirectory(parentFd, name);
      if (dirFd === undefined) throw new SyncReject();
      try {
        await this.fs.directoryMode(dirFd, entry.mode);
        this.input.check();
        this.fs.setTimestamp(parentFd, name, entry.mtime);
      } finally {
        this.fs.closeFd(dirFd);
      }
    } finally {
      this.fs.closeFd(parentFd);
    }
  }

  private async applyBatch(
    batchFd: number,
    workspaceFd: number,
    batch: WorkspaceBatch,
    owner: Identity,
  ): Promise<void> {
    const ordered = batch.install.map((entry, i) => ({ entry, key: String(i) }));
    const directories = ordered.filter(({ entry }) => entry.type === "directory");
    directories.sort((a, b) => a.entry.path.split("/").length - b.entry.path.split("/").length);
    for (const { entry, key } of ordered) await this.prepareEntry(batchFd, entry, key, owner);
    await this.permit();
    await this.removePaths(workspaceFd, batch.remove);
    for (const { entry, key } of [
      ...directories,
      ...ordered.filter(({ entry }) => entry.type !== "directory"),
    ]) {
      await setImmediate();
      this.input.check();
      this.publishEntry(batchFd, workspaceFd, entry, key);
    }
    for (const { entry } of directories.reverse()) {
      this.input.check();
      await this.finishDirectory(workspaceFd, entry);
    }
  }

  private async applyStagedBatch(
    stageFd: number,
    key: string,
    workspaceFd: number,
    batch: WorkspaceBatch,
    owner: Identity,
  ): Promise<void> {
    const batchFd = this.fs.openBatch(stageFd, key);
    try {
      await this.applyBatch(batchFd, workspaceFd, batch, owner);
    } finally {
      this.fs.closeFd(batchFd);
    }
  }

  async apply(path: string, key: string): Promise<void> {
    const batch = await this.input.readBatch();
    const workspace = this.fs.openWorkspace(path);
    try {
      if (batch.install.length === 0) {
        await this.permit();
        await this.removePaths(workspace.workspaceFd, batch.remove);
        return;
      }
      await this.fs.preflight(workspace, { bytes: batch.bytes, entries: batch.install.length });
      const owner = await this.fs.workspaceOwner(workspace.workspaceFd);
      const stageFd = await this.fs.openStage(workspace.parentFd, key);
      try {
        await this.applyStagedBatch(stageFd, key, workspace.workspaceFd, batch, owner).catch(
          async (error: unknown) => {
            await this.fs.sweepBatch(stageFd, key).catch(() => undefined);
            throw error;
          },
        );
        await this.fs.sweepBatch(stageFd, key);
        this.input.check();
      } finally {
        this.fs.closeFd(stageFd);
      }
    } finally {
      this.fs.closeFd(workspace.workspaceFd);
      this.fs.closeFd(workspace.parentFd);
    }
  }
}

async function run(fs: WorkspaceFilesystem): Promise<void> {
  const [, , action, path, key] = Bun.argv;
  if (path === undefined || key === undefined || !/^[a-f0-9]{64}$/.test(key))
    throw new SyncReject();
  if (action === "apply") {
    await new WorkspaceTransaction(fs).apply(path, key);
    return;
  }
  if (action !== "sweep") throw new SyncReject();
  const parentFd = fs.openParent(path);
  try {
    await fs.sweepStage(parentFd, key);
  } finally {
    fs.closeFd(parentFd);
  }
}

export async function workspaceHelperMain(filesystem: () => WorkspaceFilesystem): Promise<void> {
  try {
    await run(filesystem());
    exit(0);
  } catch (error) {
    if (error instanceof SyncReject) exit(batchExit.reject);
    if (error instanceof SyncLeaseInvalid) exit(batchExit.cancelled);
    if (error instanceof SyncQuota) exit(batchExit.quota);
    if (error instanceof SyncUnavailable) console.error(error.message);
    else if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string" &&
      /^[A-Z0-9_]{1,32}$/.test(error.code)
    )
      console.error(`workspace filesystem: ${error.code}`);
    else console.error("workspace helper operation failed");
    exit(batchExit.unavailable);
  }
}

if (import.meta.main) await workspaceHelperMain(linuxWorkspaceFilesystem);
