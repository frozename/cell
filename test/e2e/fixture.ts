import type { ClientFileSystem } from "@cell/sdk";

import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execPath } from "node:process";

function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

// These private fixtures have no racing writers. Production embedders must confine each I/O operation.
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

export async function tempDirectory(label: string): Promise<string> {
  return await realpath(await mkdtemp(join(tmpdir(), "cell-e2e-" + label + "-")));
}

const version = "1.0.0";
const binPath = "/usr/bin:/bin";
const packages = [
  { name: "alpha", code: 'module.exports = "alpha";', dependencies: {} },
  {
    name: "beta",
    code: 'module.exports = "beta+" + require("alpha");',
    dependencies: { alpha: version },
  },
];
type Package = (typeof packages)[number];

function tarPath(name: string): string {
  return "/" + name + "/-/" + name + "-" + version + ".tgz";
}

export const tarballPaths = packages.map(({ name }) => tarPath(name));

async function runFixture(cmd: string[], cwd: string, env: Record<string, string>): Promise<void> {
  const child = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (status !== 0) throw new Error("Fixture command failed: " + stderr);
}

type Tarball = {
  manifest: { name: string; version: string; main: string; dependencies: Package["dependencies"] };
  bytes: Uint8Array<ArrayBuffer>;
  integrity: string;
};

async function makeTarball(root: string, { name, code, dependencies }: Package): Promise<Tarball> {
  const dir = join(root, name);
  const pack = join(dir, "package");
  await mkdir(pack, { recursive: true });
  const manifest = { name, version, main: "index.js", dependencies };
  await writeFile(join(pack, "package.json"), JSON.stringify(manifest));
  await writeFile(join(pack, "index.js"), code + "\n");
  const output = join(dir, "bundle.tgz");
  await runFixture(["/usr/bin/tar", "-czf", output, "-C", dir, "package"], dir, { PATH: binPath });
  const bytes = Uint8Array.from(await readFile(output));
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  return { manifest, bytes, integrity };
}

function respond(path: string, home: string, tarballs: ReadonlyMap<string, Tarball>): Response {
  const name = path.split("/")[1] ?? "";
  const tarball = tarballs.get(name);
  if (tarball === undefined) return new Response(null, { status: 404 });
  const archive = tarPath(name);
  if (path === archive) {
    return new Response(tarball.bytes, { headers: { "Content-Type": "application/octet-stream" } });
  }
  if (path !== "/" + name) return new Response(null, { status: 404 });
  return Response.json({
    name,
    "dist-tags": { latest: version },
    versions: {
      [version]: {
        ...tarball.manifest,
        dist: { tarball: home + archive, integrity: tarball.integrity },
      },
    },
  });
}

export type FixtureRegistry = {
  home: string;
  origin: string;
  count(path: string): number;
  close(): Promise<void>;
};

export async function openFixtureRegistry(): Promise<FixtureRegistry> {
  const scratch = await tempDirectory("registry");
  try {
    const tarballs = new Map<string, Tarball>();
    for (const pack of packages) tarballs.set(pack.name, await makeTarball(scratch, pack));
    const counts = new Map<string, number>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch(request, serving) {
        const path = new URL(request.url).pathname;
        counts.set(path, (counts.get(path) ?? 0) + 1);
        return respond(path, serving.url.origin, tarballs);
      },
    });
    return {
      home: server.url.origin,
      origin: server.url.origin,
      count: (path) => counts.get(path) ?? 0,
      close: async (): Promise<void> => {
        try {
          await server.stop(true);
        } finally {
          await rm(scratch, { force: true, recursive: true });
        }
      },
    };
  } catch (error: unknown) {
    await rm(scratch, { force: true, recursive: true });
    throw error;
  }
}

export async function commitFixture(dir: string, message: string): Promise<void> {
  const scratch = await tempDirectory("commit");
  try {
    const env = { HOME: scratch, PATH: binPath, GIT_CONFIG_NOSYSTEM: "1" };
    await runFixture(["/usr/bin/git", "add", "-A"], dir, env);
    await runFixture(
      [
        "/usr/bin/git",
        "-c",
        "user.name=e2e",
        "-c",
        "user.email=e2e@example.invalid",
        "commit",
        "-q",
        "-m",
        message,
      ],
      dir,
      env,
    );
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}

export const bulkDirectory = "bulk";

export async function writeManyFiles(dir: string, count: number): Promise<void> {
  const bulk = join(dir, bulkDirectory);
  await mkdir(bulk, { recursive: true });
  for (const index of Array.from({ length: count }, (_, i) => i)) {
    const name = "file-" + String(index).padStart(5, "0") + ".txt";
    await writeFile(join(bulk, name), String(index).padStart(7, "0") + "\n");
  }
  await commitFixture(dir, "bulk files");
}

export async function writeFixtureRepo(
  dir: string,
  registry: FixtureRegistry | undefined,
  { lockfile }: { lockfile: boolean },
): Promise<void> {
  const scratch = await tempDirectory("repo");
  try {
    const manifest = {
      name: "e2e-fixture",
      version,
      private: true,
      packageManager: "bun@1.4.3",
      ...(lockfile ? { dependencies: { beta: version } } : {}),
    };
    await writeFile(join(dir, "package.json"), JSON.stringify(manifest));
    await writeFile(join(dir, ".gitignore"), "node_modules\n");
    const checks = join(dir, "checks");
    await mkdir(checks);
    const prelude = 'import { expect, test } from "bun:test";\n';
    const success = lockfile
      ? 'import beta from "beta";\ntest("sees the prepared graph", () => { expect(beta).toBe("beta+alpha"); });'
      : 'test("runs the check", () => { expect(1 + 1).toBe(2); });';
    await writeFile(join(checks, "pass.test.ts"), prelude + success + "\n");
    await writeFile(
      join(checks, "fail.test.ts"),
      prelude + 'test("fails the check", () => { expect(1).toBe(2); });\n',
    );
    if (lockfile) {
      if (registry === undefined) throw new Error("Lockfile fixture requires a registry");
      await runFixture(
        [
          execPath,
          "install",
          "--lockfile-only",
          "--ignore-scripts",
          "--registry",
          registry.home + "/",
        ],
        dir,
        { HOME: scratch, PATH: binPath, BUN_INSTALL_CACHE_DIR: join(scratch, "cache") },
      );
      if ((await fixtureFs.lstat(dir, "node_modules")) !== undefined) {
        throw new Error("Lockfile generation created node_modules");
      }
    }
    const env = { HOME: scratch, PATH: binPath, GIT_CONFIG_NOSYSTEM: "1" };
    await runFixture(["/usr/bin/git", "init", "-q"], dir, env);
    await commitFixture(dir, "fixture");
  } finally {
    await rm(scratch, { force: true, recursive: true });
  }
}

export async function writeClientState(
  stateDir: string,
  worktree: string,
  client: string,
  repoKey = "e2e-repo",
): Promise<void> {
  await writeFile(
    join(stateDir, "client.json"),
    JSON.stringify({ client, repositories: [{ worktree, repoKey }] }),
  );
}
