import { Database, SQLiteError } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isHotJournalError } from "../src/lease-store-open.js";
import { LeaseStore } from "../src/lease-store.js";

const BASE_ROWS = 600;
const ROWS = 300;
const JOURNAL_MAGIC_FIRST_BYTE = 0xd9;
const FIRST_PAGE = 1;
const SPILLED_BYTE = 0xee;
const JOURNAL_HEADER_PAGE_COUNT_OFFSET = 16;
const JOURNAL_HEADER_SECTOR_OFFSET = 20;
const JOURNAL_HEADER_PAGE_SIZE_OFFSET = 24;
const BTREE_LEAF_PAGE_TYPES = new Set([0x0a, 0x0d]);

interface HotJournal {
  readonly path: string;
  readonly journal: string;
}

// A deterministic hot journal: a real rollback-journal transaction journals the original pages it
// is about to change. With synchronous = OFF the journal header carries its magic from the first
// write, so a copy taken before the rollback is hot, exactly as if the writer had been killed at
// that point. SQLite decides when to spill dirty pages into the main file, which is not
// deterministic, so the staging does what a spill does: it overwrites the journaled pages in the
// copy, and the recovery must restore them.
async function stageHotJournal(dir: string): Promise<HotJournal> {
  const source = join(dir, "source");
  const target = join(dir, "target");
  await mkdir(source);
  await mkdir(target);
  const origin = join(source, "leases.sqlite");
  const path = join(target, "leases.sqlite");
  new LeaseStore(origin, (): number => 100).close();
  const db = new Database(origin, { strict: true });
  try {
    const insert = db.query(
      `INSERT INTO leases (
         id, client, kind, class, pool, slot, memGiB, cpuPct, createdAtS, expiresAtS,
         maxTtlS, lastActivityS, state, workspaceOwned
       ) VALUES (?1, 'client', 'check', 'x', 'pool', ?2, 1, 100, 0, 1, 1, 0, 'released', 1)`,
    );
    try {
      db.transaction((): void => {
        for (let i = 0; i < BASE_ROWS; i += 1) insert.run(`base-${String(i)}`, "s".repeat(200));
      })();
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      db.run("PRAGMA journal_mode = DELETE");
      db.run("PRAGMA synchronous = OFF");
      db.run("BEGIN");
      for (let i = 0; i < ROWS; i += 1) insert.run(`seed-${String(i)}`, "s".repeat(200));
    } finally {
      insert.finalize();
    }
    await copyFile(origin, path);
    await copyFile(`${origin}-journal`, `${path}-journal`);
    db.run("ROLLBACK");
  } finally {
    db.close();
  }
  const hot = { path, journal: `${path}-journal` };
  const journal = await readFile(hot.journal);
  expect(journal[0]).toBe(JOURNAL_MAGIC_FIRST_BYTE);
  const { pageSize, journaled } = journalLayout(journal);
  const interrupted = await readFile(path);
  for (const page of journaled) {
    if (page !== FIRST_PAGE) interrupted.fill(SPILLED_BYTE, (page - 1) * pageSize, page * pageSize);
  }
  await writeFile(path, interrupted);
  return hot;
}

function journalLayout(journal: Buffer): {
  initialPages: number;
  pageSize: number;
  journaled: Set<number>;
} {
  const initialPages = journal.readUInt32BE(JOURNAL_HEADER_PAGE_COUNT_OFFSET);
  const sector = journal.readUInt32BE(JOURNAL_HEADER_SECTOR_OFFSET);
  const pageSize = journal.readUInt32BE(JOURNAL_HEADER_PAGE_SIZE_OFFSET);
  const journaled = new Set<number>();
  for (let at = sector; at + 4 + pageSize <= journal.length; at += 4 + pageSize + 4) {
    journaled.add(journal.readUInt32BE(at));
  }
  return { initialPages, pageSize, journaled };
}

function leaseCount(path: string): number | undefined {
  using reader = new Database(path, { readonly: true, strict: true });
  const query = reader.query<{ n: number }, []>("SELECT count(*) AS n FROM leases");
  try {
    return query.get()?.n;
  } finally {
    query.finalize();
  }
}

function captureOpenFailure(path: string): unknown {
  try {
    new LeaseStore(path, (): number => 100).close();
  } catch (error) {
    return error;
  }
  return undefined;
}

// Pages the journal does not hold keep whatever the interrupted writer left in the main file, so
// damage there survives the rollback. A leaf below the b-tree roots is invisible to the schema and
// root reads that migrate performs, and only quick_check sees it.
async function damageUnjournaledLeafPage(hot: HotJournal): Promise<void> {
  const journal = await readFile(hot.journal);
  const { initialPages, pageSize, journaled } = journalLayout(journal);
  const bytes = await readFile(hot.path);
  for (let page = initialPages; page >= 2; page -= 1) {
    const offset = (page - 1) * pageSize;
    const type = bytes[offset];
    if (!journaled.has(page) && type !== undefined && BTREE_LEAF_PAGE_TYPES.has(type)) {
      bytes.fill(0xff, offset, offset + 32);
      await writeFile(hot.path, bytes);
      return;
    }
  }
  throw new Error("Expected an unjournaled b-tree leaf page to damage");
}

// Kills: refusing a hot rollback journal as corruption, or opening it without rolling it back.
test("a hot rollback journal is rolled back by the writable open", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-hot-journal-"));
  try {
    const hot = await stageHotJournal(dir);
    new LeaseStore(hot.path, (): number => 100).close();
    expect(leaseCount(hot.path)).toBe(BASE_ROWS);
    expect(await readdir(join(dir, "target"))).not.toContain("leases.sqlite-journal");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: falling through to the writable open for a database that is corrupt beyond what its hot
// journal restores, so migrate would write to a damaged file.
test("a corrupt database with a hot journal is refused after recovery", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-hot-corrupt-"));
  try {
    const hot = await stageHotJournal(dir);
    await damageUnjournaledLeafPage(hot);
    const failure = captureOpenFailure(hot.path);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      code: "SQLITE_CORRUPT",
      message: "database disk image is malformed",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Kills: widening the hot-journal fall-through to every SQLITE_READONLY extended code, for example
// by comparing only the low byte of errno.
test("only the exact rollback subcode counts as a hot journal", async (): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "cell-lease-readonly-codes-"));
  try {
    const hot = await stageHotJournal(dir);
    let hotFailure: unknown;
    {
      using reader = new Database(hot.path, { readonly: true, strict: true });
      try {
        reader.query("PRAGMA quick_check(1)").get();
      } catch (error) {
        hotFailure = error;
      }
    }
    expect(hotFailure).toMatchObject({ errno: 776, code: "SQLITE_READONLY_ROLLBACK" });
    expect(isHotJournalError(hotFailure)).toBe(true);

    let plainReadonly: unknown;
    {
      using reader = new Database(join(dir, "source", "leases.sqlite"), {
        readonly: true,
        strict: true,
      });
      try {
        reader.run("CREATE TABLE t (x)");
      } catch (error) {
        plainReadonly = error;
      }
    }
    expect(plainReadonly).toBeInstanceOf(SQLiteError);
    expect(plainReadonly).toMatchObject({ errno: 8, code: "SQLITE_READONLY" });
    expect(isHotJournalError(plainReadonly)).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
