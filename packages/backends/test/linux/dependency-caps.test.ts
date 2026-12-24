import type { LinuxBackendOptions } from "@cell/backends";
import type { CacheTuple, FillOutcome } from "@cell/executor";

import { expect, test } from "bun:test";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BackendConfigError, LinuxContainerBackend } from "#linux-backend";

import {
  dependencyHarness,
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
  ["fillBytes", treeBytes - 1],
  ["fillInodes", treeInodes - 1],
  ["namespaceBytes", treeBytes - 1],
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
  ["namespaceBytes", 2 * treeBytes - 1],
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
      dependencyCaps: { namespaceBytes: 2 * treeBytes - 1 },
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
