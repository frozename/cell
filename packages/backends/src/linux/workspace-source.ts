import { SyncQuota, SyncReject } from "@cell/executor";
import { randomBytes } from "node:crypto";

import type { WorkspaceFilesystem } from "./workspace-fs.js";

import { maxBatchEntries as defaultRemovalEntries } from "./workspace-protocol.js";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** How many directories a removal holds open at once, one per level it has descended. */
const maxOpenDirectories = 256;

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
  const dir = await fs.openSourceDirectory(fd);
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
  private readonly maxBatchEntries: number;
  // The directories being emptied, outermost first.
  private readonly open: number[] = [];
  // Directories moved up into the outermost one, still to be removed from there.
  private readonly raised: string[] = [];
  private entries = 0;

  constructor(
    fs: WorkspaceFilesystem,
    root: WorkspaceMount,
    check: () => void,
    maxBatchEntries = defaultRemovalEntries,
  ) {
    this.fs = fs;
    this.root = root;
    this.check = check;
    this.maxBatchEntries = maxBatchEntries;
  }

  async checkMount(fd: number): Promise<void> {
    if (
      (await this.fs.entryStat(fd)).dev !== this.root.dev ||
      (await this.fs.mountId(fd)) !== this.root.id
    )
      throw new SyncReject();
  }

  // Callers refuse removes that reach a managed dependency view: the helper
  // cannot see the container's view binds under `podman unshare`, so a
  // protected-named child here is ordinary unprotected content, not a mount.
  async remove(parentFd: number, name: string | Buffer): Promise<void> {
    this.check();
    if (this.fs.removeEntry(parentFd, name, true)) return;
    const [outermost] = this.open;
    if (outermost !== undefined && this.open.length >= maxOpenDirectories) {
      this.raise(parentFd, name, outermost);
      return;
    }
    const fd = this.fs.childDirectory(parentFd, name);
    if (fd === undefined) throw new SyncReject();
    this.open.push(fd);
    try {
      await this.checkMount(fd);
      const { maxBatchEntries } = this;
      const names = await readSourceNames(this.fs, fd, (child) => {
        if (++this.entries > maxBatchEntries) throw new SyncQuota();
        this.check();
        // Descendants of a removed directory need not be representable as manifest paths.
        return child;
      });
      for (const child of names) await this.remove(fd, child);
      if (outermost === undefined) await this.removeRaised(fd);
      this.check();
      this.fs.removeEntry(parentFd, name);
    } finally {
      this.open.pop();
      this.fs.closeFd(fd);
    }
  }

  /**
   * Content can be nested deeper than the directories the helper may hold open. Such a directory
   * moves into the outermost one, which is being removed too, and is emptied from there. An
   * interrupted removal leaves it inside the directory the next plan removes again.
   */
  private raise(parentFd: number, name: string | Buffer, outermost: number): void {
    const raised = randomBytes(16).toString("hex");
    this.fs.moveEntry(parentFd, name, outermost, raised);
    this.raised.push(raised);
  }

  private async removeRaised(outermost: number): Promise<void> {
    for (let name = this.raised.pop(); name !== undefined; name = this.raised.pop())
      await this.remove(outermost, name);
  }
}
