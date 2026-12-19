import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNodeService, type NodeService } from "../src/index.js";
import { LeaseStore } from "../src/lease-store.js";
import { configure } from "./node-service-fixture.js";

const DATABASE_FILE = "leases.sqlite";

// Kills: treating an existing empty lease database as a new store, or modifying it before refusing it.
test("refuses an empty lease database without changing its files", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-empty-"));
  try {
    const path = join(dir, DATABASE_FILE);
    await writeFile(path, "");
    let failure: unknown;
    try {
      const store = new LeaseStore(path, () => 100);
      store.close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "LEASE_STORE_EMPTY" });
    if (!(failure instanceof Error)) {
      throw new Error("Expected an empty lease database error");
    }
    expect(failure.message).toContain("lease database file is empty");
    expect(failure.message).toContain("stay fenced until the lease state is verified");
    expect((await stat(path)).size).toBe(0);
    expect(await readdir(dir)).toEqual([DATABASE_FILE]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: letting a stale WAL sidecar make a zero-byte lease database look provisioned, or
// deleting or rewriting that sidecar while refusing it.
test("refuses an empty lease database with a stale WAL without changing either file", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-empty-wal-"));
  try {
    const path = join(dir, DATABASE_FILE);
    const wal = `${path}-wal`;
    const staleWal = Buffer.alloc(96, 0x5a);
    await writeFile(path, "");
    await writeFile(wal, staleWal);
    let failure: unknown;
    try {
      new LeaseStore(path, () => 100).close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "LEASE_STORE_EMPTY" });
    expect((await readFile(path)).length).toBe(0);
    expect(await readFile(wal)).toEqual(staleWal);
    expect((await readdir(dir)).filter((name) => !name.endsWith("-shm")).sort()).toEqual([
      DATABASE_FILE,
      `${DATABASE_FILE}-wal`,
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: refusing first provisioning when the lease database path does not exist.
test("initializes a lease database at a missing path", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-empty-"));
  try {
    const path = join(dir, DATABASE_FILE);
    expect(await readdir(dir)).toEqual([]);
    const store = new LeaseStore(path, () => 100);
    try {
      expect(store.unconfirmedUnitIds()).toEqual([]);
    } finally {
      store.close();
    }
    expect((await stat(path)).size).toBeGreaterThan(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: publishing a node service despite failure to open its lease database.
test("node startup refuses an empty lease database without a handler", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-empty-"));
  let service: NodeService | undefined;
  try {
    const path = join(dir, DATABASE_FILE);
    await writeFile(path, "");
    const { deps } = configure(path);
    let failure: unknown;
    try {
      service = await createNodeService(deps);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ code: "LEASE_STORE_EMPTY" });
    expect(service).toBeUndefined();
  } finally {
    try {
      await service?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
