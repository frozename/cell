import type { InspectedEntry } from "@cell/executor";
import type { BigIntStats } from "node:fs";

import { SyncQuota, SyncReject } from "@cell/executor";
import { createHash } from "node:crypto";
import { read } from "node:fs";
import { readdir } from "node:fs/promises";
import { promisify } from "node:util";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

interface InspectionLimits {
  readonly entries: number;
  readonly bytes: number;
}

type Identity = Pick<BigIntStats, "dev" | "ino">;
type WorkspaceMount = { readonly dev: bigint; readonly id: string | undefined };

const limits: InspectionLimits = { entries: 100_000, bytes: 512 * 1024 * 1024 };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const readChunk = promisify(read);

function decode(bytes: Uint8Array): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

function protectedComponent(name: string): boolean {
  const folded = name.toLowerCase();
  return folded === ".git" || folded === "node_modules";
}

function sameInode(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

class WorkspaceInspection {
  private readonly fs: WorkspaceFilesystem;
  private readonly root: WorkspaceMount;
  private readonly budget: InspectionLimits;
  private readonly hashes = new Map<string, string>();
  private readonly buffer = Buffer.alloc(64 * 1024);
  private entries = 0;
  private bytes = 0;

  constructor(fs: WorkspaceFilesystem, root: WorkspaceMount, budget: InspectionLimits) {
    this.fs = fs;
    this.root = root;
    this.budget = budget;
  }

  async walk(fd: number, prefix: string): Promise<void> {
    this.fs.enterDirectory(fd);
    const names = await readdir(".", { encoding: "buffer" });
    for (const raw of names) {
      const name = decode(raw);
      if (name === undefined || name.includes("\\")) throw new SyncReject();
      if (protectedComponent(name)) continue;
      if (++this.entries > this.budget.entries) throw new SyncQuota();
      await this.inspect(fd, name, prefix + name);
    }
  }

  private async checkedStat(fd: number): Promise<BigIntStats> {
    const stat = await this.fs.entryStat(fd);
    if (stat.dev !== this.root.dev || (await this.fs.mountId(fd)) !== this.root.id)
      throw new SyncReject();
    return stat;
  }

  private async inspect(parent: number, name: string, path: string): Promise<void> {
    const handle = this.fs.openEntry(parent, name);
    try {
      const stat = await this.checkedStat(handle);
      if (stat.isDirectory()) await this.directory(parent, name, path, stat);
      else await emit(await this.leaf(handle, parent, name, path, stat));
    } finally {
      this.fs.closeFd(handle);
    }
  }

  private async directory(
    parent: number,
    name: string,
    path: string,
    stat: BigIntStats,
  ): Promise<void> {
    const fd = this.fs.childDirectory(parent, name);
    if (fd === undefined) throw new SyncReject();
    try {
      if (!sameInode(stat, await this.checkedStat(fd))) throw new SyncReject();
      await emit({
        path,
        type: "directory",
        mode: Number(stat.mode & 0o7777n),
        mtimeNs: stat.mtimeNs,
      });
      await this.walk(fd, path + "/");
    } finally {
      this.fs.closeFd(fd);
    }
  }

  private async leaf(
    handle: number,
    parent: number,
    name: string,
    path: string,
    stat: BigIntStats,
  ): Promise<InspectedEntry> {
    if (stat.isFile()) return await this.file(parent, name, path, stat);
    if (stat.isSymbolicLink()) {
      const target = this.fs.readLink(handle, parent, name);
      const link = target === undefined ? undefined : decode(target);
      if (link !== undefined) return { path, type: "symlink", mtimeNs: stat.mtimeNs, link };
    }
    return { path, type: "other" };
  }

  private async file(
    parent: number,
    name: string,
    path: string,
    stat: BigIntStats,
  ): Promise<InspectedEntry> {
    const fd = this.fs.openRegular(parent, name);
    try {
      const opened = await this.checkedStat(fd);
      if (!opened.isFile() || !sameInode(stat, opened)) throw new SyncReject();
      return {
        path,
        type: "file",
        size: Number(opened.size),
        mode: Number(opened.mode & 0o7777n),
        mtimeNs: opened.mtimeNs,
        sha256: await this.digest(fd, opened),
      };
    } finally {
      this.fs.closeFd(fd);
    }
  }

  private async digest(fd: number, stat: BigIntStats): Promise<string> {
    const inode = `${String(stat.dev)}:${String(stat.ino)}`;
    const cached = this.hashes.get(inode);
    if (cached !== undefined) return cached;
    if (stat.size > BigInt(this.budget.bytes - this.bytes)) throw new SyncQuota();
    const hash = createHash("sha256");
    let size = 0;
    for (;;) {
      const { bytesRead } = await readChunk(fd, this.buffer, 0, this.buffer.length, null);
      if (bytesRead === 0) break;
      this.bytes += bytesRead;
      if (this.bytes > this.budget.bytes) throw new SyncQuota();
      size += bytesRead;
      hash.update(this.buffer.subarray(0, bytesRead));
    }
    if (BigInt(size) !== stat.size) throw new SyncReject();
    const result = hash.digest("hex");
    this.hashes.set(inode, result);
    return result;
  }
}

async function emit(entry: InspectedEntry): Promise<void> {
  const line = entry.type === "other" ? entry : { ...entry, mtimeNs: String(entry.mtimeNs) };
  await Bun.write(Bun.stdout, JSON.stringify(line) + "\n");
}

export async function inspectWorkspace(
  fs: WorkspaceFilesystem,
  path: string,
  budget: InspectionLimits = limits,
): Promise<void> {
  const { parentFd, workspaceFd } = fs.openWorkspace(path);
  try {
    const { dev } = await fs.entryStat(workspaceFd);
    const id = await fs.mountId(workspaceFd);
    await new WorkspaceInspection(fs, { dev, id }, budget).walk(workspaceFd, "");
  } finally {
    fs.closeFd(workspaceFd);
    fs.closeFd(parentFd);
  }
}
