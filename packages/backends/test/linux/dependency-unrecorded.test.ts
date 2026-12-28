import type { LinuxDependencyRetention } from "@cell/backends";
import type { DependencyPreparer } from "@cell/executor";

import { expect, spyOn, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runMoveProcess } from "#linux-workspace-move-process";

import {
  dependencyHarness,
  entry,
  type Fixture,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup } from "./harness.js";

const keys = ["a", "b", "c"].map((letter) => letter.repeat(64));
const none = (): boolean => false;

interface Filled {
  readonly state: Fixture;
  readonly owner: LinuxDependencyRetention;
  readonly dependencies: DependencyPreparer;
  /** Called as each publish helper starts. */
  readonly hooks: { onPublish: () => Promise<void>; unconfirmed: boolean };
}

/** A cache that holds one entry for each key. */
async function filled(): Promise<Filled> {
  const hooks: Filled["hooks"] = {
    onPublish: () => Promise.resolve(),
    unconfirmed: false,
  };
  const state = await dependencyHarness({
    internals: {
      runMove: async (request) => {
        await hooks.onPublish();
        return hooks.unconfirmed ? { kind: "unconfirmed" } : await runMoveProcess(request);
      },
    },
    dependencyOptions: {
      dependencyRetention: { id: "cache" },
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
  const { dependencies } = await openLease(state);
  await dependencies.suspend();
  for (const cacheKey of keys) {
    const result = await dependencies.fill({ ...tuple, cacheKey }, inputs, signal);
    if (!result.ok) throw new Error(result.detail);
  }
  const owner = state.backend.dependencyRetention;
  if (owner === undefined) throw new Error("Expected opt-in dependency retention");
  return { state, owner, dependencies, hooks };
}

async function found(
  owner: LinuxDependencyRetention,
  accounted: Parameters<LinuxDependencyRetention["unrecorded"]>[0] = none,
): Promise<string[]> {
  return (await owner.unrecorded(accounted)).map(({ cacheKey }) => cacheKey);
}

/** Lists two containers, and answers the inspection of both with `mounts`. */
async function mounting(state: Fixture, mounts: string): Promise<void> {
  await writeFile(
    join(state.root, "podman-hook"),
    `if [ "$5" = ps ]; then /usr/bin/printf '%s\\n' cell-one other; exit 0; fi
if [ "$5" = inspect ]; then ${mounts}; fi\n`,
  );
}

function mountRows(...rows: unknown[]): string {
  return `/usr/bin/printf '%s\\n' ${rows.map((row) => `'${JSON.stringify(row)}'`).join(" ")}; exit 0`;
}

async function clean(state: Fixture): Promise<void> {
  await relax(join(state.root, "dependency-cache"));
  await cleanup(state.root);
}

// Kills: missing an entry on disk, reporting one that is accounted for, or describing it by other
// than its own inode, manifest, size and time of publication.
test("entries that nothing accounts for are found as they are on disk", async () => {
  const { state, owner, dependencies } = await filled();
  try {
    const [first, second, third] = keys;
    if (first === undefined || second === undefined) throw new Error("missing keys");
    const refilled = await dependencies.fill({ ...tuple, cacheKey: second }, inputs, signal);
    if (!refilled.ok) throw new Error(refilled.detail);
    const asked: string[] = [];
    const entries = await owner.unrecorded(({ namespace, cacheKey }) => {
      expect(namespace).toBe(tuple.namespace);
      asked.push(cacheKey);
      return cacheKey !== second;
    });
    expect(asked).toEqual([first, second, String(third)]);
    const info = await lstat(entry(state.root, second), { bigint: true });
    const { bytes, ...usage } = JSON.parse(
      await readFile(join(entry(state.root, second), "usage.json"), "utf8"),
    ) as { bytes: number };
    expect(usage).toEqual({ inodes: refilled.inodes });
    expect(entries).toEqual([
      {
        namespace: tuple.namespace,
        cacheKey: second,
        manifestSha256: refilled.manifestSha256,
        bytes,
        inodes: refilled.inodes,
        generation: `linux-v1:${String(info.dev)}:${String(info.ino)}`,
        publishedAtS: Math.ceil(Number(info.ctimeMs) / 1000),
      },
    ]);
    expect(refilled.publication?.generation).toBe(entries[0]?.generation);
  } finally {
    await clean(state);
  }
});

// Kills: listing an entry whose publish still runs, or whose helper may still run.
test("an entry that is being published or is out of use is not listed", async () => {
  const { state, owner, dependencies, hooks } = await filled();
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    let during: string[] = [];
    hooks.onPublish = async (): Promise<void> => {
      during = await found(owner);
    };
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({ ok: true });
    expect(during).toEqual(keys.slice(1));
    hooks.onPublish = (): Promise<void> => Promise.resolve();
    expect(await found(owner)).toEqual(keys);
    hooks.unconfirmed = true;
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({ ok: false });
    expect(await found(owner)).toEqual(keys.slice(1));
  } finally {
    log.mockRestore();
    await clean(state);
  }
});

// Kills: removing an entry that is out of use by a claim made before its helper was given up.
test("a claimed entry that is out of use is not removed", async () => {
  const { state, owner, dependencies, hooks } = await filled();
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const [listed] = await owner.unrecorded(none);
    if (listed === undefined) throw new Error("nothing listed");
    hooks.unconfirmed = true;
    expect(await dependencies.fill(tuple, inputs, signal)).toMatchObject({ ok: false });
    const claim = { ...listed, client: "", owner: "cache", claimId: "claim-1" };
    expect(await owner.remove(claim)).toBe("unknown");
    expect((await lstat(entry(state.root))).isDirectory()).toBe(true);
  } finally {
    log.mockRestore();
    await clean(state);
  }
});

// Kills: listing an entry that a container of any kind has mounted, whole or in part.
test("an entry mounted in a container is not listed", async () => {
  const { state, owner } = await filled();
  try {
    const [first, second] = keys;
    const root = await realpath(state.root);
    const inside = join(entry(root, first), "tree", "node_modules");
    await mounting(
      state,
      mountRows([{ Type: "bind", Source: inside }], [{ Source: entry(root, second) }]),
    );
    expect(await found(owner)).toEqual(keys.slice(2));
    await mounting(state, mountRows([{ Source: join(root, "elsewhere") }], null));
    expect(await found(owner)).toEqual(keys);
  } finally {
    await clean(state);
  }
});

// Kills: treating mounts that could not be read as no mounts.
test.each([
  ["the inspection fails", "exit 125"],
  ["a container is missing from the answer", mountRows([])],
  ["a mount has no source", mountRows([{ Type: "bind" }], [])],
  ["the answer is no list", mountRows({}, [])],
])("no entry is listed when %s", async (_name, answer) => {
  const { state, owner } = await filled();
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await mounting(state, answer);
    expect(await found(owner)).toEqual([]);
    expect(log.mock.calls).toEqual([
      ["Dependency entries without a record were left: mounts could not be listed"],
    ]);
    await rm(join(state.root, "podman-hook"));
    expect(await found(owner)).toEqual(keys);
  } finally {
    log.mockRestore();
    await clean(state);
  }
});

// Kills: listing a directory the cache did not publish, or giving up on the others because of it.
test("a directory that is no readable entry is left alone", async () => {
  const { state, owner } = await filled();
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await mkdir(entry(state.root, "e".repeat(64)));
    await mkdir(entry(state.root, "not-a-key"));
    const broken = entry(state.root, keys[0]);
    await chmod(broken, 0o755);
    await chmod(join(broken, "manifest.json"), 0o000);
    expect(await found(owner)).toEqual(keys.slice(1));
    expect(log.mock.calls).toContainEqual([
      "A dependency entry without a record was left: it could not be read",
    ]);
  } finally {
    log.mockRestore();
    await clean(state);
  }
});
