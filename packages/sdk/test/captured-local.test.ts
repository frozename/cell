import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { type ClientFileSystem, createClientDependencies } from "../src/index.js";
import { failureOf, inTemp, options, runTool } from "./concrete-fixtures.js";
import { fixtureFs } from "./concrete-fs.js";

async function git(dir: string, ...args: string[]): Promise<void> {
  await runTool(["git", ...args], dir);
}

async function worktree(dir: string, untracked: string[] = []): Promise<string> {
  const repo = join(dir, "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await writeFile(
    join(dir, "client.json"),
    JSON.stringify({
      client: "client",
      repositories: [{ worktree: repo, repoKey: "repo", untracked }],
      execEnv: { LANG: "C" },
    }),
  );
  return repo;
}

function spyFs(roots: string[]): ClientFileSystem {
  return {
    ...fixtureFs,
    async lstat(root, path): ReturnType<typeof fixtureFs.lstat> {
      roots.push(root);
      return await fixtureFs.lstat(root, path);
    },
    async readFile(root, path): ReturnType<typeof fixtureFs.readFile> {
      roots.push(root);
      return await fixtureFs.readFile(root, path);
    },
    async readlink(root, path): ReturnType<typeof fixtureFs.readlink> {
      roots.push(root);
      return await fixtureFs.readlink(root, path);
    },
  };
}

// Kills: reading the enrolled worktree's mutable bytes or widening the allowlist through the captured inventory.
test("reads captured bytes under the enrolled identity", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir, ["extra"]);
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/file"), "live");
    await git(repo, "add", "--", "src/file");
    const capture = join(dir, "capture");
    await mkdir(join(capture, "src"), { recursive: true });
    await writeFile(join(capture, "src/file"), "captured");
    await writeFile(join(capture, "extra"), "captured-extra");
    await writeFile(join(capture, "other"), "x");
    const deps = createClientDependencies({
      ...options(dir),
      capturedSource: { root: capture, tracked: ["src/file"], untracked: ["extra", "other"] },
    });
    await writeFile(join(repo, "src/file"), "mutated");
    const local = await deps.readLocal(repo);
    expect(local).toMatchObject({ repoKey: "repo", allowlisted: true });
    expect(local.snapshot.manifest.map(({ path }) => path)).toEqual(["extra", "src", "src/file"]);
    expect(local.snapshot.manifest.find(({ path }) => path === "src/file")).toMatchObject({
      sha256: createHash("sha256").update("captured").digest("hex"),
    });
  });
});

// Kills: spawning Git or touching the enrolled worktree's bytes when a captured source is supplied.
test("does not spawn git or read the enrolled worktree", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const capture = join(dir, "capture");
    await mkdir(capture);
    await writeFile(join(capture, "file"), "captured");
    const roots: string[] = [];
    const deps = createClientDependencies({
      ...options(dir),
      fs: spyFs(roots),
      gitBinary: "/nonexistent/git",
      capturedSource: { root: capture, tracked: ["file"], untracked: [] },
    });
    expect((await deps.readLocal(repo)).allowlisted).toBe(true);
    expect(roots.length).toBeGreaterThan(0);
    for (const root of roots) expect([dir, capture]).toContain(root);
  });
});

// Kills: accepting the captured root, or any path besides the enrolled worktree, as the repository identity.
test("keeps an unenrolled identity repo_not_allowed", async () => {
  await inTemp(async (dir) => {
    await worktree(dir);
    const capture = join(dir, "capture");
    await mkdir(capture);
    const roots: string[] = [];
    const deps = createClientDependencies({
      ...options(dir),
      fs: spyFs(roots),
      capturedSource: { root: capture, tracked: [], untracked: [] },
    });
    const local = await deps.readLocal(join(dir, "elsewhere"));
    expect(local).toMatchObject({ allowlisted: false, repoKey: "" });
    expect(roots).not.toContain(capture);
  });
});

// Kills: letting captured inventory reads run before the remote-heavy disable check.
test("honors the disable switch before any captured read", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const capture = join(dir, "capture");
    await mkdir(capture);
    await writeFile(join(dir, "remote-heavy.disabled"), "");
    const roots: string[] = [];
    const deps = createClientDependencies({
      ...options(dir),
      fs: spyFs(roots),
      capturedSource: { root: capture, tracked: [], untracked: [] },
    });
    expect((await deps.readLocal(repo)).disabled).toBe(true);
    expect(roots).not.toContain(capture);
  });
});

// Kills: trusting a malformed captured inventory: duplicates, overlap, escapes or protected names.
test.each([
  { name: "a duplicate tracked path", tracked: ["file", "file"], untracked: [] },
  { name: "a path in both lists", tracked: ["file"], untracked: ["file"] },
  { name: "a dotdot escape", tracked: ["../escape"], untracked: [] },
  { name: "an empty path segment", tracked: [], untracked: ["a//b"] },
  { name: "a protected tracked component", tracked: ["src/.git/config"], untracked: [] },
  { name: "a non-string inventory item", tracked: [1 as unknown as string], untracked: [] },
])("fails closed on $name", async ({ tracked, untracked }) => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const capture = join(dir, "capture");
    await mkdir(capture);
    const deps = createClientDependencies({
      ...options(dir),
      capturedSource: { root: capture, tracked, untracked },
    });
    expect(await failureOf(deps.readLocal(repo))).toMatchObject({ reason: "client_error" });
  });
});

// Kills: letting the captured root be, sit inside, or contain the enrolled worktree, which is the live tree.
test.each([
  { name: "equal to it", pick: (_dir: string, repo: string): string => repo },
  { name: "inside it", pick: (_dir: string, repo: string): string => join(repo, "inner") },
  { name: "containing it", pick: (dir: string, _repo: string): string => dir },
])("fails closed on a captured root $name", async ({ pick }) => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const deps = createClientDependencies({
      ...options(dir),
      capturedSource: { root: pick(dir, repo), tracked: [], untracked: [] },
    });
    expect(await failureOf(deps.readLocal(repo))).toMatchObject({ reason: "client_error" });
  });
});

// Kills: skipping the denied-basename or Bun-pin checks on captured bytes.
test("still applies content checks to captured bytes", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const capture = join(dir, "capture");
    await mkdir(capture);
    await writeFile(join(capture, ".env"), "example");
    const denied = createClientDependencies({
      ...options(dir),
      capturedSource: { root: capture, tracked: [".env"], untracked: [] },
    });
    expect(await failureOf(denied.readLocal(repo))).toMatchObject({ reason: "client_error" });
    await rm(join(capture, ".env"));
    await writeFile(join(capture, "package.json"), '{"packageManager":"bun@^1.4.3"}');
    const pinned = createClientDependencies({
      ...options(dir),
      capturedSource: { root: capture, tracked: ["package.json"], untracked: [] },
    });
    expect(await failureOf(pinned.readLocal(repo))).toMatchObject({ reason: "client_error" });
  });
});

// Kills: accepting a relative captured root at construction, which later reads could resolve anywhere.
test("rejects a relative captured root at construction", () => {
  expect(() =>
    createClientDependencies({
      ...options("/state"),
      capturedSource: { root: "relative", tracked: [], untracked: [] },
    }),
  ).toThrow(TypeError);
});

// Kills: requiring capturedSource on the default path or changing live-mode enumeration.
test("still reads live worktree bytes without capturedSource", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    await writeFile(join(repo, "file"), "live");
    await git(repo, "add", "--", "file");
    const local = await createClientDependencies(options(dir)).readLocal(repo);
    expect(local.snapshot.manifest).toMatchObject([
      { path: "file", sha256: createHash("sha256").update("live").digest("hex") },
    ]);
  });
});
