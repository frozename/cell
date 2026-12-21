import { Database, SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createNodeService, type NodeService } from "../src/index.js";
import { LeaseStoreError } from "../src/lease-store-error.js";
import {
  inspectProvisioning,
  leaseStoreMarkerPath,
  type StoreProvisioning,
  writeAll,
  writeProvisionedMarker,
} from "../src/lease-store-marker.js";
import { openWithProvisioning } from "../src/lease-store-open.js";
import { LeaseStore } from "../src/lease-store.js";
import { clock, grant, limits } from "./fixtures.js";
import { configure } from "./node-service-fixture.js";

const DATABASE_FILE = "leases.sqlite";
const MARKER_FILE = `${DATABASE_FILE}.provisioned`;
const MARKER_TEXT = "cell lease store provisioned v1\n";

async function withDirectory(
  run: (dir: string, path: string) => Promise<void> | void,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-provisioned-"));
  try {
    await run(dir, join(dir, DATABASE_FILE));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function openFailure(path: string): unknown {
  try {
    new LeaseStore(path, clock).close();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectRefusal(failure: unknown, code: string): void {
  expect(failure).toBeInstanceOf(LeaseStoreError);
  expect(failure).toMatchObject({ code });
  if (!(failure instanceof Error)) throw new Error("Expected a lease store refusal");
  expect(failure.message).toContain("stay fenced until the lease state is verified");
}

async function snapshot(dir: string): Promise<{ name: string; bytes: Buffer }[]> {
  const names = (await readdir(dir)).sort();
  return await Promise.all(
    names.map(async (name) => ({ name, bytes: await readFile(join(dir, name)) })),
  );
}

function provision(path: string): void {
  new LeaseStore(path, clock).close();
}

// A snapshot of a live WAL-mode database: the main file plus an uncheckpointed -wal holding a
// committed lease, as left by a process that died without closing its handle.
async function stageWalSnapshot(dir: string, target: string): Promise<void> {
  const source = join(dir, "source.sqlite");
  const store = new LeaseStore(source, clock);
  store.close();
  const db = new Database(source, { strict: true });
  try {
    db.run("PRAGMA wal_autocheckpoint = 0");
    db.run(
      `INSERT INTO retired (pool, slot, reason, atS) VALUES ('pool', 'wal-only-slot', 'test', 0)`,
    );
    await copyFile(source, target);
    await copyFile(`${source}-wal`, `${target}-wal`);
  } finally {
    db.close();
  }
  expect((await readFile(`${target}-wal`)).length).toBeGreaterThan(32);
}

function retiredSlots(path: string): string[] {
  using reader = new Database(path, { readonly: true, strict: true });
  return reader
    .query<{ slot: string }, []>("SELECT slot FROM retired ORDER BY slot")
    .all()
    .map((row) => row.slot);
}

// Kills: persisting no marker after a genuine first start, or writing one with other content.
test("a first start persists the provisioned marker beside the database", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    expect(await readdir(dir)).toEqual([]);
    provision(path);
    expect(leaseStoreMarkerPath(path)).toBe(join(dir, MARKER_FILE));
    expect(await readFile(join(dir, MARKER_FILE), "utf8")).toBe(MARKER_TEXT);
    expect((await readdir(dir)).filter((name) => name.startsWith("."))).toEqual([]);
  });
});

// Kills: starting a fresh empty store when a provisioned database path has been lost (#200).
test("refuses a missing database whose provisioned marker remains", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    provision(path);
    await rm(path);
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    const before = await snapshot(dir);
    expect(before.map((entry) => entry.name)).toEqual([MARKER_FILE]);
    expectRefusal(openFailure(path), "LEASE_STORE_MISSING");
    expect(await snapshot(dir)).toEqual(before);
  });
});

// Kills: opening the path (and so letting SQLite delete or replace sidecars) before the marker and
// sidecar checks, or losing a committed WAL when the main file is gone.
test("refuses a missing database with its WAL and keeps the WAL bytes", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    await stageWalSnapshot(dir, path);
    await rm(path);
    const wal = await readFile(`${path}-wal`);

    expectRefusal(openFailure(path), "LEASE_STORE_ORPHAN_SIDECAR");
    expect(existsSync(path)).toBe(false);
    expect(existsSync(leaseStoreMarkerPath(path))).toBe(false);
    expect(await readFile(`${path}-wal`)).toEqual(wal);

    await writeFile(leaseStoreMarkerPath(path), MARKER_TEXT);
    expectRefusal(openFailure(path), "LEASE_STORE_MISSING");
    expect(existsSync(path)).toBe(false);
    expect(await readFile(`${path}-wal`)).toEqual(wal);
  });
});

// Kills: reporting ORPHAN_SIDECAR before the marker check, so a marked path that lost its database
// reports the weaker code whenever any sidecar remains.
test.each(["-wal", "-shm", "-journal"])(
  "a marker wins over an orphan %s sidecar: LEASE_STORE_MISSING",
  async (suffix): Promise<void> => {
    await withDirectory(async (dir, path) => {
      await writeFile(leaseStoreMarkerPath(path), MARKER_TEXT);
      await writeFile(`${path}${suffix}`, Buffer.alloc(96, 0x5a));
      const before = await snapshot(dir);
      expectRefusal(openFailure(path), "LEASE_STORE_MISSING");
      expect(await snapshot(dir)).toEqual(before);
    });
  },
);

// Kills: checking only some sidecar names, or creating a store over a stray sidecar.
test.each(["-wal", "-shm", "-journal"])(
  "refuses a missing database with an orphan %s sidecar and changes nothing",
  async (suffix): Promise<void> => {
    await withDirectory(async (dir, path) => {
      await writeFile(`${path}${suffix}`, Buffer.alloc(96, 0x5a));
      const before = await snapshot(dir);
      expectRefusal(openFailure(path), "LEASE_STORE_ORPHAN_SIDECAR");
      expect(await snapshot(dir)).toEqual(before);
    });
  },
);

async function makeSchemaless(path: string, statements: readonly string[]): Promise<void> {
  const db = new Database(path, { create: true, strict: true });
  try {
    for (const statement of statements) db.run(statement);
  } finally {
    db.close();
  }
  expect((await readFile(path)).length).toBeGreaterThan(0);
}

// Kills: migrating a nonzero SQLite file that holds no lease schema as if it were a first start,
// whether it has no tables, a foreign table or a version with no leases table.
test.each([
  ["no tables", ["CREATE TABLE scratch (x)", "DROP TABLE scratch"]],
  ["a foreign table", ["CREATE TABLE scratch (x)"]],
  ["a version without leases", ["CREATE TABLE scratch (x)", "PRAGMA user_version = 3"]],
])(
  "refuses an existing SQLite file with %s and changes nothing",
  async (_name, statements): Promise<void> => {
    await withDirectory(async (dir, path) => {
      await makeSchemaless(path, statements);
      const before = await snapshot(dir);
      expectRefusal(openFailure(path), "LEASE_STORE_NO_SCHEMA");
      expect(await snapshot(dir)).toEqual(before);
      expect(existsSync(leaseStoreMarkerPath(path))).toBe(false);
    });
  },
);

// Kills: refusing an existing database that already holds the lease schema, losing its rows on a
// later start, or replacing or rewriting the marker on restart (a replacement gets a new inode, an
// in-place rewrite a new modification time).
test("a lease database with a schema and a marker reopens and keeps its rows", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    const first = new LeaseStore(path, clock);
    try {
      expect(first.acquire(grant, limits).granted).toBe(true);
    } finally {
      first.close();
    }
    const markerBefore = await stat(join(dir, MARKER_FILE), { bigint: true });
    const second = new LeaseStore(path, clock);
    try {
      expect(second.lookupLease(grant.id)).toMatchObject({ state: "active" });
    } finally {
      second.close();
    }
    const markerAfter = await stat(join(dir, MARKER_FILE), { bigint: true });
    expect(markerAfter.ino).toBe(markerBefore.ino);
    expect(markerAfter.mtimeNs).toBe(markerBefore.mtimeNs);
    expect(await readFile(join(dir, MARKER_FILE), "utf8")).toBe(MARKER_TEXT);
  });
});

// Kills: refusing a valid pre-marker database, losing its rows, or serving it without recording
// the marker that protects it from then on.
test("adopts a valid legacy database without a marker and then protects it", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    const seed = new LeaseStore(path, clock);
    try {
      expect(seed.acquire(grant, limits).granted).toBe(true);
    } finally {
      seed.close();
    }
    await rm(join(dir, MARKER_FILE));
    const adopted = new LeaseStore(path, clock);
    try {
      expect(adopted.lookupLease(grant.id)).toMatchObject({ state: "active" });
    } finally {
      adopted.close();
    }
    expect(await readFile(join(dir, MARKER_FILE), "utf8")).toBe(MARKER_TEXT);
    await rm(path);
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    expectRefusal(openFailure(path), "LEASE_STORE_MISSING");
  });
});

// Kills: refusing or losing a crashed WAL database, with or without its marker, because of the
// new checks, or dropping the sidecar when the marker is written.
test.each([true, false])(
  "recovers a WAL database whose marker is present: %p",
  async (marked): Promise<void> => {
    await withDirectory(async (dir, path) => {
      await stageWalSnapshot(dir, path);
      if (marked) await writeFile(leaseStoreMarkerPath(path), MARKER_TEXT);
      const wal = await readFile(`${path}-wal`);
      expect(wal.length).toBeGreaterThan(32);
      expect(openFailure(path)).toBeUndefined();
      expect(retiredSlots(path)).toEqual(["wal-only-slot"]);
      expect(await readFile(join(dir, MARKER_FILE), "utf8")).toBe(MARKER_TEXT);
    });
  },
);

// Kills: treating an unreadable or foreign marker as absent, which would let a lost database
// start fresh, or deleting the marker while refusing it.
test.each([
  [
    "foreign content",
    async (marker: string): Promise<void> => {
      await writeFile(marker, "unknown\n");
    },
  ],
  [
    "empty content",
    async (marker: string): Promise<void> => {
      await writeFile(marker, "");
    },
  ],
  [
    "oversized content",
    async (marker: string): Promise<void> => {
      await writeFile(marker, "x".repeat(4096));
    },
  ],
])("refuses an existing database whose marker has %s", async (_name, damage): Promise<void> => {
  await withDirectory(async (dir, path) => {
    provision(path);
    await damage(join(dir, MARKER_FILE));
    const before = await snapshot(dir);
    expectRefusal(openFailure(path), "LEASE_STORE_UNVERIFIABLE");
    expect(await snapshot(dir)).toEqual(before);
  });
});

// Kills: reading a path whose parent is not a directory as a missing database, so an ambiguous
// filesystem error becomes a first start.
test("refuses a database path the filesystem cannot answer for", async (): Promise<void> => {
  await withDirectory(async (dir) => {
    const file = join(dir, "not-a-directory");
    await writeFile(file, "x");
    expectRefusal(openFailure(join(file, DATABASE_FILE)), "LEASE_STORE_UNVERIFIABLE");
    expect(await readdir(dir)).toEqual(["not-a-directory"]);
  });
});

// Kills: converting an ordinary open failure (a missing parent directory) into a provisioning
// refusal, which would hide SQLite's own typed error.
test("a missing parent directory still fails with the SQLite open error", async (): Promise<void> => {
  await withDirectory((dir) => {
    const failure = openFailure(join(dir, "absent", DATABASE_FILE));
    expect(failure).toBeInstanceOf(SQLiteError);
    expect(failure).not.toBeInstanceOf(LeaseStoreError);
  });
});

// Kills: applying marker and sidecar checks to in-memory stores, which have no files.
test.each([":memory:", ""])("a memory store %p writes no marker", (path): void => {
  const store = new LeaseStore(path, clock);
  try {
    expect(store.unconfirmedUnits()).toEqual([]);
  } finally {
    store.close();
  }
  expect(existsSync(`${path}.provisioned`)).toBe(false);
});

// Kills: publishing a node service after a refused provisioning check.
test("node startup refuses a lost database and a schema-less file without a handler", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    provision(path);
    await rm(path);
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    const outcomes: unknown[] = [];
    const started: NodeService[] = [];
    const start = async (): Promise<void> => {
      try {
        started.push(await createNodeService(configure(path).deps));
      } catch (error) {
        outcomes.push(error);
      }
    };
    await start();
    await rm(join(dir, MARKER_FILE));
    await makeSchemaless(path, ["CREATE TABLE scratch (x)"]);
    await start();
    await Promise.all(
      started.map(async (service) => {
        await service.close();
      }),
    );
    expect(started).toEqual([]);
    expect(outcomes).toMatchObject([
      { code: "LEASE_STORE_MISSING" },
      { code: "LEASE_STORE_NO_SCHEMA" },
    ]);
  });
});

// Kills: following a symlink to a valid marker, or accepting a directory, as a marker: a marker
// that is not a regular file at the marker path must be refused and left as it is.
test.each([
  [
    "a directory",
    async (dir: string, marker: string): Promise<void> => {
      await mkdir(marker);
      await writeFile(join(dir, "inside"), "x");
    },
  ],
  [
    "a symlink to a valid marker",
    async (dir: string, marker: string): Promise<void> => {
      await writeFile(join(dir, "real-marker"), MARKER_TEXT);
      await symlink("real-marker", marker);
    },
  ],
])("refuses an existing database whose marker is %s", async (_name, replace): Promise<void> => {
  await withDirectory(async (dir, path) => {
    provision(path);
    const marker = join(dir, MARKER_FILE);
    await rm(marker);
    await replace(dir, marker);
    const names = (await readdir(dir)).sort();
    const wasSymlink = (await lstat(marker)).isSymbolicLink();
    expectRefusal(openFailure(path), "LEASE_STORE_UNVERIFIABLE");
    expect((await readdir(dir)).sort()).toEqual(names);
    expect((await lstat(marker)).isSymbolicLink()).toBe(wasSymlink);
    expect((await lstat(marker)).isFile()).toBe(false);
  });
});

// Kills: leaving the temporary file behind, or surfacing a raw filesystem error instead of the
// typed refusal, when the marker cannot be put in place. A directory at the marker path makes the
// final rename fail on every platform without relying on permissions.
test("a failed marker write throws the typed refusal and removes its temporary file", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    await mkdir(join(dir, MARKER_FILE));
    let failure: unknown;
    try {
      writeProvisionedMarker(path);
    } catch (error) {
      failure = error;
    }
    expectRefusal(failure, "LEASE_STORE_UNVERIFIABLE");
    expect(failure instanceof Error ? failure.message : "").toContain("marker write");
    expect(await readdir(dir)).toEqual([MARKER_FILE]);
    expect((await lstat(join(dir, MARKER_FILE))).isDirectory()).toBe(true);
  });
});

// Kills: accepting a short write as a complete marker, or looping forever when a write makes no
// progress.
test("writeAll repeats short writes until every byte is written and rejects a stalled write", (): void => {
  const bytes = new TextEncoder().encode(MARKER_TEXT);
  const written: number[] = [];
  writeAll(bytes, (chunk) => {
    const first = chunk[0];
    if (first === undefined) throw new Error("Empty chunk");
    written.push(first);
    return 1;
  });
  expect(written).toEqual([...bytes]);
  expect(() => {
    writeAll(bytes, () => 0);
  }).toThrow("no progress");
});

// Kills: creating an empty store when a database observed by the inspection has been removed
// before SQLite opens it.
test("a database removed after the inspection is refused, not created again", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    let failure: unknown;
    try {
      openWithProvisioning(path, { databaseExists: true, marked: false }).close();
    } catch (error) {
      failure = error;
    }
    expectRefusal(failure, "LEASE_STORE_UNVERIFIABLE");
    expect(await readdir(dir)).toEqual([]);
  });
});

const LONG_BASENAME_BYTES = 230;

// Kills: deriving the temporary marker name from the database basename, which adds more than 50
// bytes and makes a healthy legacy store whose basename fits the 255-byte component limit fail
// first startup with ENAMETOOLONG on every retry.
test("adopts a legacy database whose basename is 230 bytes", async (): Promise<void> => {
  await withDirectory(async (dir) => {
    const suffix = ".sqlite";
    const basename = "l".repeat(LONG_BASENAME_BYTES - suffix.length) + suffix;
    expect(new TextEncoder().encode(basename).length).toBe(LONG_BASENAME_BYTES);
    const path = join(dir, basename);
    const seed = new LeaseStore(path, clock);
    try {
      expect(seed.acquire(grant, limits).granted).toBe(true);
    } finally {
      seed.close();
    }
    await rm(`${path}.provisioned`);
    expect(openFailure(path)).toBeUndefined();
    expect(await readFile(`${path}.provisioned`, "utf8")).toBe(MARKER_TEXT);
    const adopted = new LeaseStore(path, clock);
    try {
      expect(adopted.lookupLease(grant.id)).toMatchObject({ state: "active" });
    } finally {
      adopted.close();
    }
    expect((await readdir(dir)).filter((name) => name.startsWith("."))).toEqual([]);
  });
});

function flushFailure(): never {
  throw Object.assign(new Error("flush failed"), { code: "EIO" });
}

function openWith(
  path: string,
  provisioning: StoreProvisioning,
  flush: (directory: string) => void,
): unknown {
  try {
    openWithProvisioning(path, provisioning, flush).close();
  } catch (error) {
    return error;
  }
  return undefined;
}

// Kills: skipping the directory flush when the marker is already visible, so a first start whose
// rename landed but whose flush failed serves on the retry without the durability it required.
test("a retry after a failed directory flush still requires a successful flush", async (): Promise<void> => {
  await withDirectory(async (dir, path) => {
    const first = openWith(path, { databaseExists: false, marked: false }, flushFailure);
    expectRefusal(first, "LEASE_STORE_UNVERIFIABLE");
    expect(await readFile(join(dir, MARKER_FILE), "utf8")).toBe(MARKER_TEXT);
    expect(existsSync(path)).toBe(true);

    const retry = inspectProvisioning(path);
    expect(retry.marked).toBe(true);
    const stillFailing = openWith(path, retry, flushFailure);
    expectRefusal(stillFailing, "LEASE_STORE_UNVERIFIABLE");
    expect(stillFailing instanceof Error ? stillFailing.message : "").toContain("flush");

    const flushed: string[] = [];
    const recovered = openWith(path, inspectProvisioning(path), (directory) => {
      flushed.push(directory);
    });
    expect(recovered).toBeUndefined();
    expect(flushed).toEqual([dir]);
    expect(openFailure(path)).toBeUndefined();
  });
});
