import { SyncLeaseInvalid, SyncQuota, SyncReject } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { exit } from "node:process";
import { setImmediate } from "node:timers/promises";

import type { InstallEntry, WorkspaceBatch } from "./workspace-protocol.js";

import {
  childDirectory,
  closeFd,
  directoryMode,
  type Identity,
  mkdirIn,
  moveEntry,
  openStage,
  openWorkspace,
  pathParent,
  removeEntry,
  setTimestamp,
  stageDirectory,
  stageFile,
  stageLink,
  storageIdentity,
} from "./workspace-fs.js";
import { WorkspaceInput } from "./workspace-input.js";
import { batchExit } from "./workspace-protocol.js";

function target(path: string): { parts: string[]; name: string } {
  const parts = path.split("/");
  const name = parts.pop();
  if (name === undefined) throw new SyncReject();
  return { parts, name };
}

async function removePaths(
  workspace: number,
  paths: readonly string[],
  input: WorkspaceInput,
): Promise<void> {
  await input.beginPublication();
  for (const path of paths) {
    await setImmediate();
    input.check();
    const { parts, name } = target(path);
    const parent = pathParent(workspace, parts);
    if (parent < 0) continue;
    try {
      removeEntry(parent, name);
    } finally {
      closeFd(parent);
    }
  }
}

async function prepareEntry(
  stage: number,
  entry: InstallEntry,
  key: string,
  owner: Identity,
  input: WorkspaceInput,
): Promise<void> {
  if (entry.type === "file")
    await stageFile(stage, key, entry.mode, owner, input.bytes(entry.size));
  if (entry.type === "directory") await stageDirectory(stage, key, owner);
  if (entry.type === "symlink") stageLink(stage, key, entry.link, owner);
  setTimestamp(stage, key, entry.mtime);
}

function publishEntry(stage: number, workspace: number, entry: InstallEntry, key: string): void {
  const { parts, name } = target(entry.path);
  const parent = pathParent(workspace, parts);
  if (parent < 0) throw new SyncReject();
  try {
    if (entry.type === "directory") {
      const existing = childDirectory(parent, name);
      if (existing !== undefined) {
        closeFd(existing);
        return;
      }
    }
    moveEntry(stage, key, parent, name);
  } finally {
    closeFd(parent);
  }
}

async function finishDirectory(
  workspace: number,
  entry: InstallEntry,
  input: WorkspaceInput,
): Promise<void> {
  const { parts, name } = target(entry.path);
  const parent = pathParent(workspace, parts);
  if (parent < 0) throw new SyncReject();
  try {
    const fd = childDirectory(parent, name);
    if (fd === undefined) throw new SyncReject();
    try {
      await directoryMode(fd, entry.mode);
      input.check();
      setTimestamp(parent, name, entry.mtime);
    } finally {
      closeFd(fd);
    }
  } finally {
    closeFd(parent);
  }
}

async function installBatch(
  stage: number,
  workspace: number,
  entries: readonly InstallEntry[],
  owner: Identity,
  input: WorkspaceInput,
): Promise<void> {
  const ordered = entries.map((entry, i) => ({ entry, key: String(i) }));
  const directories = ordered.filter(({ entry }) => entry.type === "directory");
  directories.sort((a, b) => a.entry.path.split("/").length - b.entry.path.split("/").length);
  try {
    for (const { entry, key } of ordered) await prepareEntry(stage, entry, key, owner, input);
    await input.beginPublication();
    for (const { entry, key } of [
      ...directories,
      ...ordered.filter(({ entry }) => entry.type !== "directory"),
    ]) {
      await setImmediate();
      input.check();
      publishEntry(stage, workspace, entry, key);
    }
    for (const { entry } of directories.reverse()) {
      input.check();
      await finishDirectory(workspace, entry, input);
    }
  } finally {
    // Flat, private scratch. Never recursively delete a directory in the workspace.
    for (const { key } of ordered) removeEntry(stage, key);
  }
}

async function install(
  parent: number,
  workspace: number,
  batch: Extract<WorkspaceBatch, { install: unknown }>,
  input: WorkspaceInput,
): Promise<void> {
  const owner = await storageIdentity(parent, workspace, batch.bytes, batch.install.length);
  const stage = await openStage(parent);
  try {
    const name = randomUUID();
    mkdirIn(stage, name);
    try {
      const batchDir = childDirectory(stage, name);
      if (batchDir === undefined) throw new SyncReject();
      try {
        await installBatch(batchDir, workspace, batch.install, owner, input);
      } finally {
        closeFd(batchDir);
      }
    } finally {
      removeEntry(stage, name);
    }
  } finally {
    closeFd(stage);
  }
}

async function apply(): Promise<void> {
  const path = Bun.argv[2];
  if (path === undefined) throw new SyncReject();
  const input = new WorkspaceInput();
  // The only producer is the validated backend. Workspace filesystem names are
  // still checked one component at a time at the syscall boundary.
  const batch = JSON.parse(await input.readHeader()) as WorkspaceBatch;
  const { parent, workspace } = openWorkspace(path);
  try {
    if ("remove" in batch) await removePaths(workspace, batch.remove, input);
    else await install(parent, workspace, batch, input);
  } finally {
    closeFd(workspace);
    closeFd(parent);
  }
}

if (import.meta.main) {
  try {
    await apply();
    exit(0);
  } catch (error) {
    if (error instanceof SyncReject) exit(batchExit.reject);
    if (error instanceof SyncLeaseInvalid) exit(batchExit.cancelled);
    if (error instanceof SyncQuota) exit(batchExit.quota);
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error.code === "ENOSPC" || error.code === "EDQUOT")
    )
      exit(batchExit.quota);
    exit(batchExit.unavailable);
  }
}
