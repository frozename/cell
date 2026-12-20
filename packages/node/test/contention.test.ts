import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { LeaseStore } from "../src/lease-store.js";
import { retryBusy } from "../src/lease-transactions.js";
import { clock, grant, limits, temporaryDatabase } from "./fixtures.js";

type Reader = { read: () => Promise<{ value?: Uint8Array | undefined }> };

async function readReady(stdout: Reader): Promise<void> {
  const { value } = await stdout.read();
  if (new TextDecoder().decode(value) !== "ready\n") {
    throw new Error("Contender failed to become ready");
  }
}

async function readResult(stdout: Reader): Promise<string> {
  const { value } = await stdout.read();
  return new TextDecoder().decode(value).trim();
}

// Kills: replacing BEGIN IMMEDIATE with deferred/no locking or skipping any atomic pool dimension under two writers.
test.each(["slots", "memory", "cpu"])(
  "competing processes cannot over-admit %s",
  async (dimension) => {
    using database = temporaryDatabase();
    const initial = new LeaseStore(database.path, clock);
    initial.close();
    const executable = Bun.which("bun");
    expect(executable).not.toBeNull();
    if (executable === null) {
      throw new Error("Bun executable unavailable");
    }
    const contenders = ["first", "second"].map((id) => {
      const child = Bun.spawn(
        [executable, join(import.meta.dir, "contend.ts"), database.path, id, dimension],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return { child, stdout: child.stdout.getReader() };
    });
    await Promise.all(contenders.map(({ stdout }) => readReady(stdout)));
    await Promise.all(
      contenders.map(async ({ child }) => {
        await child.stdin.write("go\n");
        await child.stdin.end();
      }),
    );
    const results = await Promise.all(
      contenders.map(async ({ child, stdout }) => ({
        granted: await readResult(stdout),
        code: await child.exited,
        stderr: await new Response(child.stderr).text(),
      })),
    );
    expect(results.map(({ code, stderr }) => [code, stderr])).toEqual([
      [0, ""],
      [0, ""],
    ]);
    expect(results.map(({ granted }) => granted).sort()).toEqual(["false", "true"]);
    const reopened = new LeaseStore(database.path, clock);
    expect(reopened.list("c").leases).toHaveLength(1);
    expect(reopened.readEvents("c", 0, 10)).toHaveLength(1);
    reopened.close();
  },
);

const REFUSALS = [
  ["slots", "ConcurrencyCap"],
  ["memory", "PoolMemoryExhausted"],
  ["cpu", "CpuQuotaExhausted"],
] as const;

// Kills: skipping an atomic pool dimension, or admitting a second lease past it, when the writers do not overlap.
test.each(REFUSALS)("sequential acquires cannot over-admit %s", (dimension, reason) => {
  using database = temporaryDatabase();
  const caps = {
    ...limits,
    ...(dimension === "slots" && { slots: 1 }),
    ...(dimension === "memory" && { memGiB: grant.memGiB }),
    ...(dimension === "cpu" && { cpuQuotaPct: grant.cpuPct }),
  };
  const first = new LeaseStore(database.path, clock);
  const second = new LeaseStore(database.path, clock);
  expect(first.acquire({ ...grant, id: "first", slot: "first" }, caps).granted).toBe(true);
  const refused = second.acquire({ ...grant, id: "second", slot: "second" }, caps);
  expect(refused.granted).toBe(false);
  expect(refused).toMatchObject({ reason });
  first.close();
  second.close();
  const reopened = new LeaseStore(database.path, clock);
  expect(reopened.list("c").leases.map(({ id }) => id)).toEqual(["first"]);
  expect(reopened.readEvents("c", 0, 10)).toHaveLength(1);
  reopened.close();
});

// Kills: running write-body reads before taking the immediate lock or retrying SQLITE_BUSY indefinitely.
test("a busy writer is bounded and never enters the write body without a lock", () => {
  using database = temporaryDatabase();
  let clocks = 0;
  const store = new LeaseStore(database.path, () => {
    clocks += 1;
    return 100;
  });
  const before = clocks;
  using lock = new Database(database.path);
  lock.run("BEGIN IMMEDIATE");
  expect(() => store.acquire(grant, limits)).toThrow(
    expect.objectContaining({ code: "SQLITE_BUSY" }),
  );
  expect(clocks).toBe(before);
  expect(store.readEvents("c", 0, 10)).toEqual([]);
  lock.run("ROLLBACK");
  expect(store.acquire(grant, limits).granted).toBe(true);
  store.close();
});

// Kills: silently ignoring a busy begin, never retrying one, or waiting without a fixed bound.
test("SQLITE_BUSY retries are bounded and recover once the writer releases", () => {
  using database = temporaryDatabase();
  using holder = new Database(database.path, { create: true });
  using writer = new Database(database.path);
  writer.run("PRAGMA busy_timeout = 0");
  holder.run("BEGIN IMMEDIATE");
  let attempts = 0;
  expect(() => {
    retryBusy(() => {
      attempts += 1;
      writer.run("BEGIN IMMEDIATE");
    });
  }).toThrow(expect.objectContaining({ code: "SQLITE_BUSY" }));
  expect(attempts).toBe(3);
  attempts = 0;
  retryBusy(() => {
    attempts += 1;
    if (attempts === 2) {
      holder.run("ROLLBACK");
    }
    writer.run("BEGIN IMMEDIATE");
  });
  expect(attempts).toBe(2);
  expect(writer.inTransaction).toBe(true);
  writer.run("ROLLBACK");
});
