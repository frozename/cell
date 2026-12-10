import { lstat, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ClientFileSystem } from "../src/index.js";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// Tests use private, non-racing fixtures. Production embedders must enforce confinement during I/O.
async function fixturePath(root: string, path: string): Promise<string> {
  let current = root;
  for (const part of path.split("/").slice(0, -1)) {
    current = join(current, part);
    if (!(await lstat(current)).isDirectory()) throw new Error("Not a fixture directory");
  }
  return join(root, path);
}

export const fixtureFs: ClientFileSystem = {
  async lstat(root, path) {
    try {
      const stat = await lstat(await fixturePath(root, path));
      const type = stat.isFile()
        ? "file"
        : stat.isDirectory()
          ? "directory"
          : stat.isSymbolicLink()
            ? "symlink"
            : "other";
      return { type, mode: stat.mode, mtimeMs: stat.mtimeMs };
    } catch (error: unknown) {
      if (missing(error)) return undefined;
      throw error;
    }
  },
  async readFile(root, path) {
    const target = await fixturePath(root, path);
    if (!(await lstat(target)).isFile()) throw new Error("Not a fixture file");
    return await readFile(target);
  },
  async readlink(root, path) {
    return await readlink(await fixturePath(root, path));
  },
  async withPrivateFile(root, contents, use) {
    const dir = await mkdtemp(join(root, "ssh-"));
    try {
      const path = join(dir, "known_hosts");
      await writeFile(path, contents, { mode: 0o600, flag: "wx" });
      return await use(path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
};
