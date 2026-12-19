import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LeaseStore } from "../src/lease-store.js";

async function crashWithLease(path: string): Promise<void> {
  const child = Bun.spawn(
    [Bun.argv[0] ?? "bun", join(import.meta.dir, "lease-store-crash-child.ts"), path],
    { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  try {
    const { value } = await child.stdout.getReader().read();
    expect(value).toEqual(Uint8Array.of(1));
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expect(child.signalCode).toBe("SIGKILL");
  expect((await readFile(`${path}-wal`)).length).toBeGreaterThan(32);
}

async function damageLeaseRoot(path: string): Promise<void> {
  const bytes = await readFile(path);
  const encodedSize = bytes.readUInt16BE(16);
  const pageSize = encodedSize === 1 ? 65536 : encodedSize;
  expect(bytes[pageSize]).toBe(0x05);
  bytes.fill(0xff, pageSize, pageSize + 32);
  await writeFile(path, bytes);
}

const MANY_ROWS = 600;

// Leaves a main file whose last page belongs to a non-root b-tree page of the leases table or its
// indexes, plus a valid uncheckpointed WAL that only touches the small `retired` table.
async function stageWalDatabase(source: string, target: string): Promise<void> {
  new LeaseStore(source, (): number => 100).close();
  const db = new Database(source, { strict: true });
  try {
    db.run("PRAGMA wal_autocheckpoint = 0");
    const insert = db.query(
      `INSERT INTO leases (
         id, client, kind, class, pool, slot, memGiB, cpuPct, createdAtS, expiresAtS,
         maxTtlS, lastActivityS, state, workspaceOwned
       ) VALUES (?1, 'client', 'check', 'x', 'pool', ?2, 1, 100, 0, 1, 1, 0, 'released', 1)`,
    );
    try {
      db.transaction((): void => {
        for (let i = 0; i < MANY_ROWS; i += 1) insert.run(`seed-${String(i)}`, "s".repeat(200));
      })();
    } finally {
      insert.finalize();
    }
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.run("INSERT INTO retired (pool, slot, reason, atS) VALUES ('pool', 'retired', 'test', 0)");
    await copyFile(source, target);
    await copyFile(`${source}-wal`, `${target}-wal`);
  } finally {
    db.close();
  }
  expect((await readFile(`${target}-wal`)).length).toBeGreaterThan(32);
}

async function damageLastPage(path: string): Promise<void> {
  const bytes = await readFile(path);
  const encodedSize = bytes.readUInt16BE(16);
  const pageSize = encodedSize === 1 ? 65536 : encodedSize;
  const pages = bytes.length / pageSize;
  expect(pages).toBeGreaterThan(20);
  bytes.fill(0xff, (pages - 1) * pageSize, pages * pageSize);
  await writeFile(path, bytes);
}

async function snapshot(dir: string): Promise<{ name: string; bytes: Buffer }[]> {
  // Even a readonly WAL reader can update or recreate SQLite's shared-memory index.
  const names = (await readdir(dir)).filter((name): boolean => !name.endsWith("-shm")).sort();
  return await Promise.all(
    names.map(async (name): Promise<{ name: string; bytes: Buffer }> => ({
      name,
      bytes: await readFile(join(dir, name)),
    })),
  );
}

// Kills: opening writable or checkpointing the crashed WAL before rejecting a damaged database.
test("a failed lease database open preserves the crash files", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-failed-open-"));
  try {
    const path = join(dir, "leases.sqlite");
    await crashWithLease(path);
    await damageLeaseRoot(path);
    const before = await snapshot(dir);

    let failure: unknown;
    try {
      new LeaseStore(
        path,
        (): number => 100,
        (): ReadonlySet<string> => new Set(["crashed-lease"]),
      ).close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      code: "SQLITE_CORRUPT",
      message: "database disk image is malformed",
    });
    expect(await snapshot(dir)).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: refusing an intact crashed WAL database or dropping its committed lease frames.
test("a healthy crashed lease database recovers the lease from its WAL", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-crash-recovery-"));
  try {
    const path = join(dir, "leases.sqlite");
    await crashWithLease(path);
    const store = new LeaseStore(path, (): number => 100);
    try {
      expect(store.lookupLease("crashed-lease")).toMatchObject({
        state: "active",
        expiresAtS: 160,
      });
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: validating only that the root pages and a trivial query work, so damage in a non-root
// b-tree page slips past to a writable open that checkpoints the WAL.
test("a lease database damaged below its b-tree roots is refused without changing its files", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-leaf-damage-"));
  try {
    const source = join(dir, "source");
    const target = join(dir, "target");
    await mkdir(source);
    await mkdir(target);
    const path = join(target, "leases.sqlite");
    await stageWalDatabase(join(source, "leases.sqlite"), path);
    await damageLastPage(path);
    {
      using reader = new Database(path, { readonly: true, strict: true });
      const probe = reader.query("SELECT * FROM leases LIMIT 0");
      try {
        expect(probe.all()).toEqual([]);
      } finally {
        probe.finalize();
      }
    }
    const before = await snapshot(target);

    let failure: unknown;
    try {
      new LeaseStore(path, (): number => 100).close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ code: "SQLITE_CORRUPT" });
    expect(await snapshot(target)).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: leaking the writable handle when a failure after validation, here the live lease listing,
// aborts the LeaseStore constructor, or losing the committed WAL frames on that path. The close
// checkpoints the crashed WAL into the main file (a drained -wal is the proof that the last
// connection closed), so the files are not byte-identical: only refused databases are.
test("a failure after validation closes the handle and keeps the committed lease state", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-post-validation-"));
  try {
    const path = join(dir, "leases.sqlite");
    await crashWithLease(path);

    let failure: unknown;
    try {
      new LeaseStore(
        path,
        (): number => 100,
        (): ReadonlySet<string> => {
          throw new Error("backend listing failed");
        },
      ).close();
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ message: "backend listing failed" });
    const walSize = (await readdir(dir)).includes("leases.sqlite-wal")
      ? (await readFile(`${path}-wal`)).length
      : 0;
    expect(walSize).toBe(0);

    {
      using reader = new Database(path, { readonly: true, strict: true });
      const query = reader.query<{ state: string }, [string]>(
        "SELECT state FROM leases WHERE id = ?",
      );
      try {
        expect(query.get("crashed-lease")).toEqual({ state: "active" });
      } finally {
        query.finalize();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
