import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { transportTiming } from "../src/client-dependencies.js";
import { createClientDependencies } from "../src/index.js";
import { failureOf, inTemp, options, runTool } from "./concrete-fixtures.js";

async function git(dir: string, ...args: string[]): Promise<void> {
  await runTool(["git", ...args], dir);
}

async function commitAll(repo: string): Promise<void> {
  await writeFile(join(repo, "file"), "tracked");
  await git(repo, "add", "--", "file");
  await git(
    repo,
    "-c",
    "user.email=cell@example.com",
    "-c",
    "user.name=cell",
    "commit",
    "-qm",
    "init",
  );
}

async function worktree(dir: string, untracked: string[] = [], allowed = true): Promise<string> {
  const repo = join(dir, "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await writeFile(
    join(dir, "client.json"),
    JSON.stringify({
      client: "client",
      repositories: allowed ? [{ worktree: repo, repoKey: "repo", untracked }] : [],
      execEnv: { LANG: "C" },
    }),
  );
  return repo;
}

async function keylessWorktree(dir: string, repoKey?: string): Promise<string> {
  const repo = join(dir, "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  await writeFile(
    join(dir, "client.json"),
    JSON.stringify({
      client: "client",
      repositories: [
        {
          worktree: repo,
          ...(repoKey === undefined ? {} : { repoKey }),
          untracked: [],
        },
      ],
    }),
  );
  return repo;
}

// Kills: accepting a state directory that cannot safely form an OpenSSH known_hosts operand.
test.each(["relative", "/state with spaces", "/state/%d", "/state\n", "/state/"])(
  "rejects invalid stateDir at construction (%j)",
  (stateDir) => {
    expect(() => createClientDependencies(options(stateDir))).toThrow(/stateDir/);
  },
);

// Kills: accepting invalid timing that disables keepalives, shortens the exec backstop or the export deadline.
test.each(["sshServerAliveCountMax", "sshExecSlackMs", "controlTimeoutMs", "exportReadTimeoutMs"])(
  "rejects a negative value for %s",
  (setting) => {
    expect(() => createClientDependencies({ ...options("/state"), [setting]: -1 })).toThrow(
      setting,
    );
  },
);

// Kills: defaulting the export-read deadline to anything but 600 s, such as the 30 s exchange deadline.
test("defaults the export-read deadline to 600000 ms", () => {
  expect(transportTiming(options("/state")).exportReadTimeoutMs).toBe(600000);
});

// Kills: including an untracked symlink just because Git lists it and its name is allowlisted.
test("only includes the regular file among allowlisted untracked entries", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir, ["file", "link"]);
    await writeFile(join(repo, "file"), "snapshot");
    await symlink("file", join(repo, "link"));
    const { snapshot } = await createClientDependencies(options(dir)).readLocal(repo);
    expect(snapshot.manifest.map(({ path }) => path)).toEqual(["file"]);
  });
});

// Kills: preserving setuid or sticky bits in a tracked file's manifest mode.
test.each([0o4755, 0o1755])("masks special bits from tracked file mode %i", async (mode) => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const path = join(repo, "file");
    await writeFile(path, "snapshot");
    await git(repo, "add", "--", "file");
    await chmod(path, mode);
    const { snapshot } = await createClientDependencies(options(dir)).readLocal(repo);
    expect(snapshot.manifest).toMatchObject([{ path: "file", mode: 0o755 }]);
  });
});

// Kills: reading indexed contents, including deleted or ignored entries, omitting parents, or treating a symlink name as a denied regular file.
test("builds one worktree snapshot with exact parents, bytes and allowlisted paths", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir, ["extra", "ignored", "extra-dir"]);
    await mkdir(join(repo, "src"));
    await mkdir(join(repo, "extra-dir"));
    await writeFile(join(repo, "src/file"), "index");
    await writeFile(join(repo, "deleted"), "old");
    await writeFile(join(repo, ".gitignore"), "ignored\n");
    await symlink("src/file", join(repo, ".env-link"));
    await git(repo, "add", "--", "src/file", "deleted", ".gitignore", ".env-link");
    const bytes = new Uint8Array([0, 255, 111]);
    await writeFile(join(repo, "src/file"), bytes);
    await rm(join(repo, "deleted"));
    await writeFile(join(repo, "extra"), "allowed");
    await writeFile(join(repo, "extra-dir/file"), "not allowed");
    await writeFile(join(repo, "ignored"), "not allowed");
    await writeFile(join(repo, "other"), "not allowed");
    const local = await createClientDependencies(options(dir)).readLocal(repo);
    const entries = local.snapshot.entries;
    const manifest = local.snapshot.manifest;
    expect(local).toMatchObject({
      client: "client",
      repoKey: "repo",
      allowlisted: true,
      disabled: false,
      allowlistedExecEnv: { LANG: "C" },
    });
    expect(entries.map(({ path }) => path).sort()).toEqual([
      ".env-link",
      ".gitignore",
      "extra",
      "src",
      "src/file",
    ]);
    expect(entries.find(({ path }) => path === ".env-link")).toMatchObject({
      type: "symlink",
      link: "src/file",
    });
    expect(manifest.find(({ path }) => path === "src")).toMatchObject({
      type: "directory",
      size: 0,
    });
    expect(manifest.find(({ path }) => path === "src/file")).toMatchObject({
      type: "file",
      size: 3,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const source = entries.find(({ path }) => path === "src/file");
    expect(source?.type === "file" ? Array.from(source.data) : []).toEqual([0, 255, 111]);
  });
});

// Kills: using the fallback over a Bun packageManager pin, hashing index contents, or preferring bun.lockb to bun.lock.
test("selects the Bun pin and hashes the preferred synced lockfile's raw bytes", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const deps = createClientDependencies(options(dir));
    await writeFile(join(repo, "package.json"), '{"packageManager":"bun@1.4.3+local"}');
    await writeFile(join(repo, ".bun-version"), " 1.3.2 \n");
    await writeFile(join(repo, "bun.lock"), "indexed");
    await writeFile(join(repo, "bun.lockb"), "binary");
    await git(repo, "add", ".");
    const raw = new Uint8Array([0, 128, 255]);
    await writeFile(join(repo, "bun.lock"), raw);
    expect((await deps.readLocal(repo)).snapshot).toMatchObject({
      bunVersion: "1.4.3+local",
      lockfile: { digest: createHash("sha256").update(raw).digest("hex") },
    });
    await writeFile(join(repo, "package.json"), '{"packageManager":"other@1.0.0"}');
    await rm(join(repo, "bun.lock"));
    expect((await deps.readLocal(repo)).snapshot).toMatchObject({
      bunVersion: "1.3.2",
      lockfile: { digest: createHash("sha256").update("binary").digest("hex") },
    });
    await writeFile(join(repo, "package.json"), '{"packageManager":"bun@^1.4.3"}');
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
    await rm(join(repo, "package.json"));
    await rm(join(repo, ".bun-version"));
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
  });
});

// Kills: treating a synced symlink named bun.lock as absent and silently selecting bun.lockb.
test("does not follow a synced lockfile symlink or prepare from a different lockfile", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    await writeFile(join(repo, ".bun-version"), "1.4.3");
    await writeFile(join(repo, "bun.lockb"), "binary");
    await symlink("bun.lockb", join(repo, "bun.lock"));
    await git(repo, "add", ".");
    const deps = createClientDependencies(options(dir));
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
  });
});

// Kills: ignoring an explicit protected allowlist path when Git did not enumerate it.
test("rejects an absent protected untracked allowlist entry", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir, ["src/.GIT/file"]);
    expect(
      await createClientDependencies(options(dir))
        .readLocal(repo)
        .catch((error: unknown) => error),
    ).toMatchObject({
      reason: "client_error",
    });
  });
});

// Kills: dropping deleted tracked paths before checking protected components, or including the root dependency tree.
test("checks tracked protected names before consulting the filesystem", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules/file"), "excluded");
    await git(repo, "add", ".");
    const deps = createClientDependencies(options(dir));
    expect((await deps.readLocal(repo)).snapshot.entries).toEqual([]);
    await mkdir(join(repo, "src/NODE_MODULES"), { recursive: true });
    await writeFile(join(repo, "src/NODE_MODULES/file"), "tracked");
    await git(repo, "add", ".");
    await rm(join(repo, "src"), { recursive: true });
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
  });
});

// Kills: reading a tracked entry through a symlink substituted for a parent directory.
test("does not traverse a substituted symlink parent", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src/file"), "tracked");
    await git(repo, "add", ".");
    await rm(join(repo, "src"), { recursive: true });
    await symlink("elsewhere", join(repo, "src"));
    const config = options(dir);
    const seen: string[] = [];
    const deps = createClientDependencies({
      ...config,
      fs: {
        ...config.fs,
        lstat(root, path): ReturnType<typeof config.fs.lstat> {
          seen.push(path);
          if (path === "src/file") throw new Error("SDK touched a link descendant");
          return config.fs.lstat(root, path);
        },
      },
    });
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
    expect(seen).not.toContain("src/file");
    expect(seen).toContain("src");
  });
});

// Kills: omitting the raw credential scan, the denied basename check, or full-tree link validation.
test("refuses binary credential content, denied files and link cycles", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const deps = createClientDependencies(options(dir));
    await writeFile(
      join(repo, "bin"),
      Buffer.concat([Buffer.from([255]), Buffer.from("ghp_" + "K".repeat(24))]),
    );
    await git(repo, "add", ".");
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
    await rm(join(repo, "bin"));
    await writeFile(join(repo, ".env"), "example");
    await git(repo, "add", ".");
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
    await rm(join(repo, ".env"));
    await symlink("b", join(repo, "a"));
    await symlink("a", join(repo, "b"));
    await git(repo, "add", ".");
    expect(await deps.readLocal(repo).catch((error: unknown) => error)).toMatchObject({
      reason: "client_error",
    });
  });
});

// Kills: consulting ambient kill-switch or exec-env values, sending the ambient environment to Git, or ignoring the state sentinel.
test("takes local configuration from state, not the ambient environment", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    await writeFile(join(repo, "file"), "tracked");
    await git(repo, "add", ".");
    const bun = Bun.which("bun");
    if (bun === null) throw new Error("Missing pinned Bun");
    const source = `
      import { createClientDependencies } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
      import { options } from ${JSON.stringify(new URL("./concrete-fixtures.ts", import.meta.url).href)};
      const [state, worktree] = Bun.argv.slice(-2);
      const local = await createClientDependencies(options(state)).readLocal(worktree);
      console.log(JSON.stringify({ disabled: local.disabled, env: local.allowlistedExecEnv, paths: local.snapshot.entries.map(e => e.path) }));
    `;
    const child = Bun.spawn({
      cmd: [bun, "-e", source, dir, repo],
      env: { PENUMBRA_REMOTE_HEAVY: "0", LANG: "poison", GIT_DIR: "/missing" },
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(JSON.parse(output)).toEqual({
      disabled: false,
      env: { LANG: "C" },
      paths: ["file"],
    });
    await writeFile(join(dir, "remote-heavy.disabled"), "");
    expect((await createClientDependencies(options(dir)).readLocal(repo)).disabled).toBe(true);
  });
});

// Kills: requiring an explicit repoKey in client.json or ignoring the enrolled remote and root commit.
test("derives a repoKey from the origin remote and root commit", async () => {
  await inTemp(async (dir) => {
    const repo = await keylessWorktree(dir);
    await commitAll(repo);
    await git(repo, "remote", "add", "origin", "https://example.com/team/project.git");
    const local = await createClientDependencies(options(dir)).readLocal(repo);
    expect(local.repoKey).toMatch(/^r1-[0-9a-f]{64}$/);
    expect(local.allowlisted).toBe(true);
  });
});

// Kills: sending a reuse key for a repository that has no remote to derive one from.
test("reports no repoKey when the repository has no remote", async () => {
  await inTemp(async (dir) => {
    const repo = await keylessWorktree(dir);
    await commitAll(repo);
    const local = await createClientDependencies(options(dir)).readLocal(repo);
    expect(local.repoKey).toBe("");
    expect(local.allowlisted).toBe(true);
  });
});

// Kills: consulting Git when client.json already pins a repoKey, or returning a derived key over it.
test("returns an explicit repoKey without a usable repository", async () => {
  await inTemp(async (dir) => {
    const repo = await worktree(dir);
    const local = await createClientDependencies(options(dir)).readLocal(repo);
    expect(local.repoKey).toBe("repo");
  });
});

// Kills: accepting a malformed explicit repoKey that the contract would reject on the wire.
test("rejects an invalid explicit repoKey", async () => {
  await inTemp(async (dir) => {
    const repo = await keylessWorktree(dir, "");
    expect(await failureOf(createClientDependencies(options(dir)).readLocal(repo))).toMatchObject({
      reason: "client_error",
    });
  });
});
