import type { LinuxBackendOptions } from "@cell/backends";
import type { CacheTuple, FillOutcome } from "@cell/executor";

import { expect, test } from "bun:test";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BackendConfigError, LinuxContainerBackend } from "#linux-backend";

import {
  dependencyHarness,
  digest,
  encoder,
  entry,
  type Fixture,
  fixtureOptions,
  inputs,
  openLease,
  relax,
  signal,
  tuple,
  writeModules,
} from "./dependency-fixtures.js";
import { cleanup } from "./harness.js";

type Caps = NonNullable<LinuxBackendOptions["dependencyCaps"]>;

// writeModules publishes node_modules, node_modules/pkg and the 7-byte node_modules/pkg/index.js.
const treeBytes = 7;
const treeInodes = 3;
const treeManifest = `${JSON.stringify([
  ["node_modules", "d", 0o555, 0, ""],
  ["node_modules/pkg", "d", 0o555, 0, ""],
  ["node_modules/pkg/index.js", "f", 0o444, treeBytes, digest(encoder.encode("content"))],
])}\n`;
// What the byte caps charge for the tree.
const cappedBytes = treeBytes + treeManifest.length;

async function capped(dependencyCaps: Caps): Promise<Fixture> {
  return await dependencyHarness({
    dependencyOptions: {
      dependencyCaps,
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
}

async function fill(state: Fixture, leaseId: string, target: CacheTuple): Promise<FillOutcome> {
  const { dependencies } = await openLease(state, leaseId);
  await dependencies.suspend();
  return await dependencies.fill(target, inputs, signal);
}

async function exists(path: string): Promise<boolean> {
  return await lstat(path).then(
    () => true,
    () => false,
  );
}

async function settle(state: Fixture): Promise<void> {
  await relax(join(state.root, "dependency-cache"));
  await cleanup(state.root);
}

const over: readonly (readonly [keyof Caps, number])[] = [
  ["fillBytes", cappedBytes - 1],
  ["fillInodes", treeInodes - 1],
  ["namespaceBytes", cappedBytes - 1],
  ["namespaceInodes", treeInodes - 1],
];

// Kills: publishing a tree over a fill or namespace cap, reporting the breach as build_failed or unavailable, or leaving the over-cap staging tree behind.
test.each(over)("a tree over %s = %i fails with quota and publishes nothing", async (key, cap) => {
  const state = await capped({ [key]: cap });
  try {
    expect(await fill(state, "over-cap", tuple)).toEqual({
      ok: false,
      reason: "quota",
      detail: "Dependency tree exceeds the dependency cache cap",
    });
    expect(await readdir(join(state.root, "dependency-cache", "staging"))).toEqual([]);
    expect(await exists(entry(state.root))).toBe(false);
  } finally {
    await settle(state);
  }
});

// Kills: an off-by-one cap that refuses a tree exactly at its limit.
test.each(over.map(([key, cap]) => [key, cap + 1] as const))(
  "a tree exactly at %s = %i is published",
  async (key, cap) => {
    const state = await capped({ [key]: cap });
    try {
      expect(await fill(state, "at-cap", tuple)).toMatchObject({
        ok: true,
        bytes: treeBytes,
        inodes: treeInodes,
      });
      expect(await exists(join(entry(state.root), "manifest.json"))).toBe(true);
    } finally {
      await settle(state);
    }
  },
);

const otherKey = { ...tuple, cacheKey: "c".repeat(64) };
const otherNamespace = { ...tuple, namespace: "d".repeat(64) };

// Kills: ignoring trees already published in the namespace, counting the entry a fill replaces, or charging one namespace for another's trees.
test.each([
  ["namespaceBytes", 2 * cappedBytes - 1],
  ["namespaceInodes", 2 * treeInodes - 1],
] as const)("%s = %i refuses a second tree in the same namespace", async (key, cap) => {
  const state = await capped({ [key]: cap });
  try {
    expect(await fill(state, "first", tuple)).toMatchObject({ ok: true });
    expect(await fill(state, "second", otherKey)).toMatchObject({ ok: false, reason: "quota" });
    expect(await exists(entry(state.root, otherKey.cacheKey))).toBe(false);
    expect(await exists(join(entry(state.root), "manifest.json"))).toBe(true);
    expect(await fill(state, "replace", tuple)).toMatchObject({ ok: true });
    expect(await fill(state, "elsewhere", otherNamespace)).toMatchObject({ ok: true });
    expect(await readdir(join(state.root, "dependency-cache", "staging"))).toEqual([]);
  } finally {
    await settle(state);
  }
});

// Kills: checking namespace usage outside the publish, so concurrent fills each see the other's tree as absent.
test("concurrent fills in one namespace cannot both pass the namespace cap", async () => {
  const fetched = Promise.withResolvers<undefined>();
  let waiting = 2;
  const state = await dependencyHarness({
    dependencyOptions: {
      dependencyCaps: { namespaceBytes: 2 * cappedBytes - 1 },
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        waiting -= 1;
        if (waiting === 0) fetched.resolve(undefined);
        await fetched.promise;
        return { ok: true };
      },
    },
  });
  try {
    const outcomes = await Promise.all([
      fill(state, "racing-a", tuple),
      fill(state, "racing-b", otherKey),
    ]);
    expect(outcomes.map(({ ok }) => ok).sort()).toEqual([false, true]);
    expect(outcomes.find(({ ok }) => !ok)).toMatchObject({ reason: "quota" });
  } finally {
    await settle(state);
  }
});

async function rewrite(root: string, name: string, contents: string | undefined): Promise<void> {
  const path = join(root, name);
  await chmod(root, 0o755);
  await rm(path);
  if (contents !== undefined) await writeFile(path, contents, { mode: 0o444 });
  await chmod(root, 0o555);
}

// Kills: reading a sibling's manifest although its usage is recorded.
test("namespace usage comes from the recorded sizes, not from sibling manifests", async () => {
  const state = await capped({ namespaceBytes: 2 * cappedBytes });
  try {
    expect(await fill(state, "first", tuple)).toMatchObject({ ok: true });
    await rewrite(entry(state.root), "manifest.json", "x".repeat(treeManifest.length));
    expect(await fill(state, "second", otherKey)).toMatchObject({ ok: true });
  } finally {
    await settle(state);
  }
});

// Kills: dropping an entry published without recorded usage from the namespace, or counting its files, manifest or inodes wrongly.
test.each([
  ["namespaceBytes", 2 * cappedBytes],
  ["namespaceInodes", 2 * treeInodes],
] as const)("%s counts an entry published without recorded usage", async (key, both) => {
  for (const [cap, ok] of [
    [both, true],
    [both - 1, false],
  ] as const) {
    const state = await capped({ [key]: cap });
    try {
      expect(await fill(state, "first", tuple)).toMatchObject({ ok: true });
      await rewrite(entry(state.root), "usage.json", undefined);
      expect(await fill(state, "second", otherKey)).toMatchObject({ ok });
    } finally {
      await settle(state);
    }
  }
});

// Kills: losing or splitting an entry, or a character, that spans two reads of a manifest longer than one read.
test("an entry without recorded usage is counted across every read of its manifest", async () => {
  const files = 1500;
  let small = false;
  const publish = async (namespaceBytes: number): Promise<boolean[]> => {
    const state = await dependencyHarness({
      dependencyOptions: {
        dependencyCaps: { namespaceBytes },
        dependencyFetcher: async ({ staging }) => {
          await writeModules(staging);
          // Names that look like the separator between two entries, and take several bytes.
          const pkg = join(staging, "tree", "node_modules", "pkg");
          for (let index = 0; !small && index < files; index += 1)
            await writeFile(join(pkg, `é],["${String(index)}`), "12345");
          return { ok: true };
        },
      },
    });
    try {
      small = false;
      const first = await fill(state, "first", tuple);
      const recorded: unknown = JSON.parse(
        await readFile(join(entry(state.root), "usage.json"), "utf8"),
      );
      expect(recorded).toEqual({ bytes: largeBytes, inodes: files + treeInodes });
      await rewrite(entry(state.root), "usage.json", undefined);
      small = true;
      const second = await fill(state, "second", otherKey);
      return [first.ok, second.ok];
    } finally {
      await settle(state);
    }
  };
  const names = Array.from({ length: files }, (_, index) =>
    JSON.stringify([
      `node_modules/pkg/é],["${String(index)}`,
      "f",
      0o444,
      5,
      digest(encoder.encode("12345")),
    ]),
  );
  const largeBytes =
    cappedBytes + names.reduce((total, line) => total + 5 + Buffer.byteLength(line) + 1, 0);
  expect(largeBytes).toBeGreaterThan(2 * 64 * 1024);
  expect(await publish(largeBytes + cappedBytes)).toEqual([true, true]);
  expect(await publish(largeBytes + cappedBytes - 1)).toEqual([true, false]);
}, 30_000);

// Kills: treating unreadable usage, recorded or in an older manifest, as no usage.
test.each([
  ["usage.json", ""],
  ["usage.json", '{"bytes":-1,"inodes":1}\n'],
  ["usage.json", '{"bytes":1}\n'],
  ["manifest.json", ""],
  ["manifest.json", treeManifest.slice(0, -2)],
  ["manifest.json", treeManifest.replace("[", "{")],
  ["manifest.json", treeManifest.replace(',7,"', ',-7,"')],
])("a sibling with an unreadable %s (%j) stops a capped fill", async (name, contents) => {
  const state = await capped({ namespaceBytes: 100 * cappedBytes });
  try {
    expect(await fill(state, "first", tuple)).toMatchObject({ ok: true });
    if (name === "manifest.json") await rewrite(entry(state.root), "usage.json", undefined);
    await rewrite(entry(state.root), name, contents);
    const outcome = await fill(state, "second", otherKey).catch(() => ({ ok: false }));
    expect(outcome.ok).toBe(false);
    expect(await exists(entry(state.root, otherKey.cacheKey))).toBe(false);
    expect(await readFile(join(entry(state.root), name), "utf8")).toBe(contents);
  } finally {
    await settle(state);
  }
});

// Kills: accepting a cap that is zero, negative, fractional or unsafe, which would refuse or admit every tree by accident.
test.each([
  ["fillBytes", 0],
  ["fillInodes", -1],
  ["namespaceBytes", 1.5],
  ["namespaceInodes", Number.MAX_SAFE_INTEGER + 1],
  ["fillBytes", Number.NaN],
] as const)("dependencyCaps.%s = %d is rejected at construction", async (key, value) => {
  const root = await mkdtemp(join(tmpdir(), "cell-dependency-caps-"));
  try {
    let caught: unknown;
    try {
      new LinuxContainerBackend({ ...fixtureOptions(root), dependencyCaps: { [key]: value } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BackendConfigError);
    expect(caught).toMatchObject({
      code: "INVALID_OPTION",
      message: "dependency cache caps must be positive safe integers",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
