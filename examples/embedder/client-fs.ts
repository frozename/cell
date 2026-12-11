import type { ClientFileStat, ClientFileSystem } from "@cell/sdk";
import type { Stats } from "node:fs";

import { constants } from "node:fs";
import { lstat, mkdtemp, open, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { confinedIO } from "./local-fs.js";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function inspect(root: string, path: string): Promise<Stats> {
  return confinedIO<Promise<Stats>, [{ bigint: false }]>(root, path, lstat, { bigint: false });
}

async function requireDirectory(root: string, path: string): Promise<void> {
  if (!(await inspect(root, path)).isDirectory()) throw new Error("Expected a demo directory");
}

function pathParts(path: string): string[] {
  const parts = path.split("/");
  if (
    parts.some(
      (part) =>
        part === "" || part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
    )
  ) {
    throw new Error("Expected a relative demo path");
  }
  return parts;
}

async function filePath(root: string, path: string): Promise<string> {
  let current = root;
  for (const part of pathParts(path).slice(0, -1)) {
    current = join(current, part);
    await requireDirectory(root, current);
  }
  return join(root, path);
}

// The demo creates both roots under its own private directory and has no racing writers.
// A production adapter for concurrently writable roots needs handle-relative operations.
export function demoFileSystem(roots: ReadonlySet<string>): ClientFileSystem {
  async function checkRoot(root: string): Promise<void> {
    if (!isAbsolute(root) || !roots.has(root)) throw new Error("Unknown demo filesystem root");
    await requireDirectory(root, root);
    // lstat only refuses a link at the leaf, so also refuse symlinks in the root's ancestors.
    if ((await confinedIO<Promise<string>, ["utf8"]>(root, root, realpath, "utf8")) !== root) {
      throw new Error("Non-canonical demo filesystem root");
    }
  }

  return {
    async lstat(root, path): Promise<ClientFileStat | undefined> {
      await checkRoot(root);
      try {
        const stat = await inspect(root, await filePath(root, path));
        let type: ClientFileStat["type"] = "other";
        if (stat.isFile()) type = "file";
        if (stat.isDirectory()) type = "directory";
        if (stat.isSymbolicLink()) type = "symlink";
        return { type, mode: stat.mode, mtimeMs: stat.mtimeMs };
      } catch (error: unknown) {
        if (missing(error)) return undefined;
        throw error;
      }
    },
    async readFile(root, path): Promise<Uint8Array> {
      await checkRoot(root);
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const file = await confinedIO(root, await filePath(root, path), open, flags);
      try {
        if (!(await file.stat()).isFile()) throw new Error("Expected a regular demo file");
        return await file.readFile();
      } finally {
        await file.close();
      }
    },
    async readlink(root, path): Promise<string> {
      await checkRoot(root);
      return await confinedIO<Promise<string>, ["utf8"]>(
        root,
        await filePath(root, path),
        readlink,
        "utf8",
      );
    },
    async withPrivateFile<T>(
      root: string,
      contents: Uint8Array,
      use: (path: string) => Promise<T>,
    ): Promise<T> {
      await checkRoot(root);
      const scratch = await confinedIO<Promise<string>, ["utf8"]>(
        root,
        join(root, "exchange-"),
        mkdtemp,
        "utf8",
      );
      try {
        const path = join(scratch, "body");
        await confinedIO(scratch, path, writeFile, contents, { flag: "wx", mode: 0o600 });
        return await use(path);
      } finally {
        await confinedIO(root, scratch, rm, { recursive: true, force: true });
      }
    },
  };
}
