import { SyncQuota, SyncReject } from "@cell/executor";
import { opendir } from "node:fs/promises";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { maxBatchEntries } from "./workspace-protocol.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type WorkspaceMount = { readonly dev: bigint; readonly id: string | undefined };

export function decodeSourceText(bytes: Uint8Array): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

export function protectedComponent(name: string): boolean {
  const folded = name.toLowerCase();
  return folded === ".git" || folded === "node_modules";
}

export async function readSourceNames<T>(
  fs: WorkspaceFilesystem,
  fd: number,
  accept: (name: Buffer) => T | undefined,
): Promise<T[]> {
  fs.enterDirectory(fd);
  const dir = await opendir(".", { encoding: "buffer" as BufferEncoding, bufferSize: 1 });
  try {
    const names: T[] = [];
    for (let entry = await dir.read(); entry !== null; entry = await dir.read()) {
      // Bun returns the raw name directly in buffer mode, rather than wrapping it in a Dirent.
      const raw: unknown = Buffer.isBuffer(entry) ? entry : entry.name;
      if (!Buffer.isBuffer(raw)) throw new SyncReject();
      const name = accept(raw);
      if (name !== undefined) names.push(name);
    }
    return names;
  } finally {
    // Don't retain the stream FD while processing a child directory.
    await dir.close();
  }
}

export class WorkspaceRemovalTree {
  private readonly fs: WorkspaceFilesystem;
  private readonly root: WorkspaceMount;
  private readonly check: () => void;
  private entries = 0;

  constructor(fs: WorkspaceFilesystem, root: WorkspaceMount, check: () => void) {
    this.fs = fs;
    this.root = root;
    this.check = check;
  }

  async checkMount(fd: number): Promise<void> {
    if (
      (await this.fs.entryStat(fd)).dev !== this.root.dev ||
      (await this.fs.mountId(fd)) !== this.root.id
    )
      throw new SyncReject();
  }

  async remove(parentFd: number, name: string | Buffer): Promise<void> {
    this.check();
    if (this.fs.removeEntry(parentFd, name, true)) return;
    const fd = this.fs.childDirectory(parentFd, name);
    if (fd === undefined) throw new SyncReject();
    try {
      await this.checkMount(fd);
      const names = await readSourceNames(this.fs, fd, (child) => {
        // §4.2 requires detaching managed views. Until supported, reject rather than remove protected content.
        if (protectedComponent(child.toString("latin1"))) throw new SyncReject();
        if (++this.entries > maxBatchEntries) throw new SyncQuota();
        this.check();
        // Descendants of a removed directory need not be representable as manifest paths.
        return child;
      });
      for (const child of names) await this.remove(fd, child);
      this.check();
      this.fs.removeEntry(parentFd, name);
    } finally {
      this.fs.closeFd(fd);
    }
  }
}
