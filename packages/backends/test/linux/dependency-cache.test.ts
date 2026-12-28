import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { type CommandRequest, LinuxContainerBackend } from "#linux-backend";
import { DependencyCache } from "#linux-dependency-cache";

import {
  dependencyHarness,
  entry,
  fixtureOptions,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup, rejectionReason } from "./harness.js";

// Kills: trusting tampered trees or running full verification on every warm hit.
test("first check is full, later fast checks verify the entry and manifest", async () => {
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
  try {
    const { dependencies } = await openLease(state);
    expect(await dependencies.checkEntry(tuple, "0".repeat(64), "fast")).toBe("absent");
    await dependencies.suspend();
    const result = await dependencies.fill(tuple, inputs, signal);
    if (!result.ok) throw new Error(result.detail);
    const options = fixtureOptions(state.root);
    const wrongOwner = new LinuxContainerBackend({
      ...options,
      serviceUid: options.serviceUid + 1,
    });
    const other = await openLease({ ...state, backend: wrongOwner }, "other-owner");
    expect(await other.dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe(
      "corrupt",
    );
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("valid");
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("valid");
    expect(
      (await readFile(state.argvLog, "utf8")).split("\n").filter((arg) => arg === "verify"),
    ).toHaveLength(1);
    const path = join(entry(state.root), "tree", "node_modules", "pkg", "index.js");
    await chmod(path, 0o644);
    await writeFile(path, "Content");
    await chmod(path, 0o444);
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("valid");
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "full")).toBe("corrupt");
    await chmod(entry(state.root), 0o755);
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("corrupt");
    await chmod(entry(state.root), 0o555);
    const manifest = join(entry(state.root), "manifest.json");
    await chmod(manifest, 0o644);
    await writeFile(manifest, "[]\n");
    await chmod(manifest, 0o444);
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("corrupt");
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: verify-mode-unchecked and verify-extra-entry.
test.each(["directory mode", "file mode", "extra entry"])(
  "full verification rejects %s",
  async (change) => {
    const state = await dependencyHarness({
      dependencyOptions: {
        dependencyFetcher: async ({ staging }) => {
          await writeModules(staging);
          return { ok: true };
        },
      },
    });
    try {
      const { dependencies } = await openLease(state);
      await dependencies.suspend();
      const result = await dependencies.fill(tuple, inputs, signal);
      if (!result.ok) throw new Error(result.detail);
      const root = entry(state.root);
      const dir = join(root, "tree/node_modules/pkg");
      expect(await dependencies.checkEntry(tuple, result.manifestSha256, "full")).toBe("valid");
      if (change === "directory mode") await chmod(dir, 0o755);
      else if (change === "file mode") {
        const file = join(dir, "index.js");
        await chmod(file, 0o644);
        expect(await readFile(file, "utf8")).toBe("content");
      } else {
        await chmod(root, 0o755);
        await writeFile(join(root, "stray"), "unexpected");
        await chmod(root, 0o555);
      }
      expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("valid");
      expect(await dependencies.checkEntry(tuple, result.manifestSha256, "full")).toBe("corrupt");
    } finally {
      await relax(join(state.root, "dependency-cache"));
      await cleanup(state.root);
    }
  },
);

// Kills: discarding in place or deleting a sibling entry.
test("discard moves only the addressed cache entry to trash", async () => {
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
  try {
    const { dependencies } = await openLease(state);
    await dependencies.suspend();
    const result = await dependencies.fill(tuple, inputs, signal);
    if (!result.ok) throw new Error(result.detail);
    const sibling = "c".repeat(64);
    await mkdir(entry(state.root, sibling));
    await dependencies.discard(tuple);
    await dependencies.discard(tuple);
    expect(await dependencies.checkEntry(tuple, result.manifestSha256, "fast")).toBe("absent");
    expect(await readdir(join(entry(state.root), ".."))).toEqual([sibling]);
    const trash = await readdir(join(state.root, "dependency-cache", "trash"));
    expect(trash).toHaveLength(1);
    expect(trash[0]).toMatch(/^[0-9a-f]{32}$/u);
  } finally {
    await relax(join(state.root, "dependency-cache"));
    await cleanup(state.root);
  }
});

// Kills: sending an unconfined staging path to privileged rm, including through a replaced parent.
test.each([
  "relative",
  "traversal",
  "outside",
  "prefix-sibling",
  "nested",
  "symlink-parent",
] as const)("stage cleanup refuses %s paths", async (kind) => {
  const f = await dependencyHarness();
  try {
    const root = await realpath(f.root);
    const options = fixtureOptions(root);
    const cacheRoot = join(root, "dependency-cache");
    const cache = new DependencyCache(root, cacheRoot, options.serviceUid, {
      base: (argv): CommandRequest => ({ argv, env: {} }),
      run: async ({ argv }): Promise<never> => {
        await writeFile(join(root, "unexpected-rm"), argv.join("\n"));
        throw new Error("must not dispatch rm");
      },
      runMove: (): Promise<never> => Promise.reject(new Error("must not dispatch")),
      launcher: {
        argv: (): never => {
          throw new Error("unexpected helper");
        },
      },
    });
    const stage = await cache.stage();
    const paths = {
      relative: "dependency-cache/staging/fixture",
      traversal: `${stage}/../fixture`,
      outside: join(cacheRoot, "entries", "fixture"),
      "prefix-sibling": join(cacheRoot, "staging-evil", "fixture"),
      nested: join(stage, "inner"),
      "symlink-parent": stage,
    };
    if (kind === "symlink-parent") {
      const foreign = join(root, "foreign");
      await rename(cacheRoot, foreign);
      await symlink(foreign, cacheRoot);
    }
    await cache.cleanupStage(paths[kind]);
    expect(await Bun.file(join(root, "unexpected-rm")).exists()).toBe(false);
  } finally {
    await cleanup(f.root);
  }
});

// Kills: dropping or loosening the hex-digest address check (unanchored pattern, uppercase or traversal accepted), which would hand an unchecked entry path to the privileged verify, discard and publish helpers.
test.each([
  ["traversal namespace", { namespace: "..", cacheKey: tuple.cacheKey }],
  ["traversal cache key", { namespace: tuple.namespace, cacheKey: "../".repeat(21) + "a" }],
  ["uppercase cache key", { namespace: tuple.namespace, cacheKey: "A".repeat(64) }],
  ["short namespace", { namespace: "b".repeat(63), cacheKey: tuple.cacheKey }],
  ["trailing path", { namespace: tuple.namespace, cacheKey: `${"a".repeat(64)}/..` }],
  ["leading path", { namespace: `../${"b".repeat(64)}`, cacheKey: tuple.cacheKey }],
] as const)("a %s address is refused before any helper or view access", async (_name, address) => {
  const f = await dependencyHarness();
  try {
    const root = await realpath(f.root);
    const options = fixtureOptions(root);
    const dispatched: string[] = [];
    const cache = new DependencyCache(root, join(root, "dependency-cache"), options.serviceUid, {
      base: (argv): CommandRequest => ({ argv, env: {} }),
      run: ({ argv }): Promise<never> => {
        dispatched.push(...argv);
        return Promise.reject(new Error("must not dispatch"));
      },
      runMove: (): Promise<never> => Promise.reject(new Error("must not dispatch")),
      launcher: {
        argv: (kind, action, args): string[] => {
          dispatched.push(kind, action, ...args);
          throw new Error("must not launch helper");
        },
      },
    });
    const bad = { ...tuple, ...address };
    const refused = "Invalid dependency cache address";
    const stage = await cache.stage();
    expect(await rejectionReason(cache.checkEntry(bad, "0".repeat(64), "full"))).toContain(refused);
    expect(await rejectionReason(cache.discard(bad))).toContain(refused);
    expect(await rejectionReason(cache.publish(bad, stage, [], [], signal))).toContain(refused);
    expect(await rejectionReason(cache.viewSources({ ...address, members: [] }))).toContain(
      refused,
    );
    expect(dispatched).toEqual([]);
  } finally {
    await cleanup(f.root);
  }
});

// Kills: failing a fill that already published when its entry vanishes before the cache names its generation.
test("an entry that vanished has no generation", async () => {
  const f = await dependencyHarness();
  try {
    const root = await realpath(f.root);
    const options = fixtureOptions(root);
    const cache = new DependencyCache(root, join(root, "dependency-cache"), options.serviceUid, {
      base: (argv): CommandRequest => ({ argv, env: {} }),
      run: (): Promise<never> => Promise.reject(new Error("must not dispatch")),
      runMove: (): Promise<never> => Promise.reject(new Error("must not dispatch")),
      launcher: {
        argv: (): never => {
          throw new Error("unexpected helper");
        },
      },
    });
    await cache.stage();
    expect(await cache.generation(tuple, "0".repeat(64))).toBeUndefined();
    await mkdir(join(root, "dependency-cache", "entries", tuple.namespace), { mode: 0o700 });
    expect(await cache.generation(tuple, "0".repeat(64))).toBeUndefined();
  } finally {
    await cleanup(f.root);
  }
});
