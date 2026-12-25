import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, renameSync } from "node:fs";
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
import { portableWorkspaceFilesystem } from "./workspace-helper-fixture.js";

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

// Kills: retrying a discard that lost its entry through the bare rename, which refuses a read-only entry published at the name since and reports it as one that cannot be moved.
test("a discard that lost its entry moves a read-only entry published at the name since", async () => {
  const state = await harnessed();
  try {
    const { path, trash } = await published(state);
    const loser = portableDependencyFilesystem();
    const winner = portableDependencyFilesystem();
    const open = loser.childDirectory.bind(loser);
    let reopened = 0;
    loser.childDirectory = (parent, name): number | undefined => {
      if (name !== tuple.cacheKey) return open(parent, name);
      reopened += 1;
      if (reopened > 1) return open(parent, name);
      discardDependencyTree(winner, path, trash);
      const gone = open(parent, name);
      // Stands in for the next fill's publish: a read-only directory is back at the name after
      // the loser found it gone and before it asks again, so that rename is refused like the first.
      mkdirSync(path);
      chmodSync(path, 0o555);
      return gone;
    };
    expect(() => {
      discardDependencyTree(loser, path, trash);
    }).not.toThrow();
    expect(reopened).toBe(2);
    expect(await readdir(dirname(path))).toEqual([]);
    const trashed = await readdir(trash);
    expect(trashed).toHaveLength(2);
    expect(await Promise.all(trashed.map(async (name) => await mode(join(trash, name))))).toEqual([
      0o555, 0o555,
    ]);
  } finally {
    await release(state);
  }
});

// Kills: restoring the mode a discard read while a concurrent discard had the entry writable, which puts the write bit back on the tree in trash after that discard cleared it.
test("a discard inside another's writable window leaves the trashed tree read-only", async () => {
  const state = await harnessed();
  try {
    const { path, trash } = await published(state);
    const winnerTree = join(trash, "0".repeat(32));
    const kernel = portableWorkspaceFilesystem();
    const rename = kernel.moveEntry.bind(kernel);
    let renames = 0;
    kernel.moveEntry = (parent, name, destination, leaf): void => {
      renames += 1;
      if (renames === 2) {
        // The winner's last two steps land after the loser read the mode and before its second
        // rename: the tree goes to trash and gets back the mode the winner found on it.
        renameSync(path, winnerTree);
        chmodSync(winnerTree, 0o555);
      }
      rename(parent, name, destination, leaf);
    };
    const loser = portableDependencyFilesystem(kernel);
    const open = loser.childDirectory.bind(loser);
    loser.childDirectory = (parent, name): number | undefined => {
      // The winner, refused like the loser, has made the entry writable by the time the loser
      // reopens it, so the mode the loser reads is the winner's elevated one.
      if (name === tuple.cacheKey) chmodSync(path, 0o755);
      return open(parent, name);
    };
    expect(() => {
      discardDependencyTree(loser, path, trash);
    }).not.toThrow();
    expect(renames).toBe(2);
    expect(await readdir(dirname(path))).toEqual([]);
    expect(await readdir(trash)).toEqual(["0".repeat(32)]);
    expect(await mode(winnerTree)).toBe(0o555);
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
