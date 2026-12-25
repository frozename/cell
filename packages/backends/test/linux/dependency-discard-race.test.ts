import { expect, test } from "bun:test";
import { chmod, lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { discardDependencyTree } from "#linux-dependency-tree";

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
import { portableDependencyFilesystem } from "./dependency-helper-fixture.js";
import { cleanup } from "./harness.js";

async function harnessed(): Promise<Fixture> {
  return await dependencyHarness({
    dependencyOptions: {
      dependencyFetcher: async ({ staging }) => {
        await writeModules(staging);
        return { ok: true };
      },
    },
  });
}

/** Publishes the entry and names it and the trash by the real paths the helper is given. */
async function published(state: Fixture): Promise<{ path: string; trash: string }> {
  const { dependencies } = await openLease(state);
  await dependencies.suspend();
  const result = await dependencies.fill(tuple, inputs, signal);
  if (!result.ok) throw new Error(result.detail);
  const root = await realpath(state.root);
  return { path: entry(root), trash: join(root, "dependency-cache", "trash") };
}

async function mode(path: string): Promise<number> {
  return (await lstat(path)).mode & 0o7777;
}

async function release(state: Fixture): Promise<void> {
  await relax(join(state.root, "dependency-cache"));
  await cleanup(state.root);
}

// Kills: failing a discard with the refusal of its first rename when a concurrent discard moved the entry before the helper fixture reopened it.
test("a discard that loses its entry to a concurrent discard after a refused rename succeeds", async () => {
  const state = await harnessed();
  try {
    const { path, trash } = await published(state);
    const loser = portableDependencyFilesystem();
    const winner = portableDependencyFilesystem();
    const open = loser.childDirectory.bind(loser);
    let reopened = 0;
    loser.childDirectory = (parent, name): number | undefined => {
      // The fixture opens the entry by name only after the kernel refused to rename it, so the
      // other collector's whole discard lands between the refusal and the reopen.
      if (name === tuple.cacheKey) {
        reopened += 1;
        discardDependencyTree(winner, path, trash);
      }
      return open(parent, name);
    };
    expect(() => {
      discardDependencyTree(loser, path, trash);
    }).not.toThrow();
    expect(reopened).toBe(1);
    expect(await readdir(dirname(path))).toEqual([]);
    const trashed = await readdir(trash);
    expect(trashed).toHaveLength(1);
    expect(await mode(join(trash, String(trashed[0])))).toBe(0o555);
  } finally {
    await release(state);
  }
});

// Kills: reporting a refused rename as a lost race while the entry is still in place.
test("a discard whose rename is refused with the entry still in place fails", async () => {
  const state = await harnessed();
  try {
    const { path, trash } = await published(state);
    await chmod(trash, 0o500);
    try {
      expect(() => {
        discardDependencyTree(portableDependencyFilesystem(), path, trash);
      }).toThrow("workspace filesystem: EACCES");
    } finally {
      await chmod(trash, 0o700);
    }
    expect(await readdir(dirname(path))).toEqual([tuple.cacheKey]);
    expect(await mode(path)).toBe(0o555);
    expect(await readdir(trash)).toEqual([]);
  } finally {
    await release(state);
  }
});
