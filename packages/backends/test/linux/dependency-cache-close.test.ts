import { expect, test } from "bun:test";
import { mkdtemp, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getuid } from "node:process";

import type { CommandRequest } from "#linux-backend";
import { DependencyCache, stageInputs } from "#linux-dependency-cache";

import { encoder, inputs, signal, tuple } from "./dependency-fixtures.js";
import { cleanup, rejectionReason } from "./harness.js";

const closedMessage = "Error: isolation lease is closed";

function closed(): never {
  throw new Error("isolation lease is closed");
}

interface CacheFixture {
  readonly root: string;
  readonly cache: DependencyCache;
  /** The argv of every command the cache dispatched. */
  readonly dispatched: string[][];
}

/** A cache whose helpers and commands are recorded and refused. */
async function cacheFixture(): Promise<CacheFixture> {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing test uid");
  const root = await realpath(await mkdtemp(join(tmpdir(), "cell-cache-close-")));
  const dispatched: string[][] = [];
  const cache = new DependencyCache(root, join(root, "dependency-cache"), uid, {
    base: (argv): CommandRequest => ({ argv, env: {} }),
    run: ({ argv }): Promise<never> => {
      dispatched.push([...argv]);
      return Promise.reject(new Error("must not dispatch"));
    },
    runMove: ({ argv }): Promise<never> => {
      dispatched.push([...argv]);
      return Promise.reject(new Error("must not dispatch"));
    },
    launcher: { argv: (kind, action, args): string[] => [kind, action, ...args] },
  });
  return { root, cache, dispatched };
}

// Kills: creating a staging directory for a lease that closed while the cache layout was read.
test("a stage for a closed lease creates no staging directory", async () => {
  const { root, cache } = await cacheFixture();
  try {
    expect(await rejectionReason(cache.stage(closed))).toBe(closedMessage);
    expect(await readdir(join(root, "dependency-cache", "staging"))).toEqual([]);
  } finally {
    await cleanup(root);
  }
});

// Kills: running the publish helper for a lease that closed while the cache layout was read.
test("a publish for a closed lease runs no helper", async () => {
  const { root, cache, dispatched } = await cacheFixture();
  try {
    const staging = await cache.stage();
    expect(await rejectionReason(cache.publish(tuple, staging, [], [], signal, closed))).toBe(
      closedMessage,
    );
    expect(dispatched).toEqual([]);
  } finally {
    await cleanup(root);
  }
});

// Kills: creating the fetch cache directory for a lease that closed while the tree was created.
test("staging inputs for a closed lease stops after the tree", async () => {
  const { root, cache } = await cacheFixture();
  try {
    const staging = await cache.stage();
    expect(await rejectionReason(stageInputs(staging, inputs, closed))).toBe(closedMessage);
    expect(await readdir(staging)).toEqual(["tree"]);
  } finally {
    await cleanup(root);
  }
});

// Kills: creating an input's directory without first checking that the lease is still open.
test("staging inputs checks the lease before each input directory", async () => {
  const { root, cache } = await cacheFixture();
  try {
    const staging = await cache.stage();
    const member = { path: "packages/a", manifest: encoder.encode('{"name":"a"}') };
    // The lease closes once the tree and both root files have passed their two checks each.
    let checks = 0;
    const closesAfterRootFiles = (): void => {
      checks += 1;
      if (checks > 5) closed();
    };
    expect(
      await rejectionReason(
        stageInputs(staging, { ...inputs, members: [member] }, closesAfterRootFiles),
      ),
    ).toBe(closedMessage);
    expect((await readdir(join(staging, "tree"))).sort()).toEqual(["bun.lock", "package.json"]);
  } finally {
    await cleanup(root);
  }
});
