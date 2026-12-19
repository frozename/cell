import { Database, SQLiteError } from "bun:sqlite";

import { LEASE_SCHEMA_VERSION, migrate, schemaVersion } from "./lease-schema.js";
import { LeaseStoreError } from "./lease-store-error.js";
import { retryBusy } from "./lease-transactions.js";

const SQLITE_CORRUPT = 11;
const SQLITE_CANTOPEN = 14;

// A file that exists but holds no pages is a truncated or stray store, not a first provisioning:
// an absent path is the only case that may create one.
function refuseEmptyFile(db: Database): void {
  const pages = retryBusy(() => db.query<{ page_count: number }, []>("PRAGMA page_count").get());
  if (pages?.page_count === 0) {
    throw new LeaseStoreError(
      "LEASE_STORE_EMPTY",
      "The lease database file is empty. The node must stay fenced until the lease state is verified.",
      undefined,
      LEASE_SCHEMA_VERSION,
    );
  }
}

function validateExistingDatabase(path: string): void {
  if (path === ":memory:" || path === "") {
    return;
  }
  let reader: Database;
  try {
    reader = new Database(path, { readonly: true, strict: true });
  } catch (error) {
    // A readonly open cannot create a database. Let the normal create path
    // handle CANTOPEN, including its usual error on inaccessible paths.
    if (error instanceof SQLiteError && (error.errno & 0xff) === SQLITE_CANTOPEN) return;
    throw error;
  }
  // A writable close can checkpoint the WAL even after initialization fails.
  // SQLite's readonly WAL reader may create or update the shared-memory index
  // (-shm), but cannot checkpoint or change the database, WAL, or journal.
  using db = reader;
  db.run("PRAGMA busy_timeout = 100");
  refuseEmptyFile(db);
  retryBusy((): void => {
    if (schemaVersion(db) === LEASE_SCHEMA_VERSION) {
      db.query("SELECT * FROM leases LIMIT 0").all();
    }
  });
  const check = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)");
  const result = retryBusy(() => check.get());
  if (result?.quick_check !== "ok") {
    // quick_check can report corruption in a result row instead of raising it.
    // bun:sqlite does not let callers construct its own error class, so mirror its shape.
    throw Object.assign(new Error("database disk image is malformed"), {
      code: "SQLITE_CORRUPT",
      errno: SQLITE_CORRUPT,
    });
  }
}

export function openLeaseDatabase(path: string): Database {
  validateExistingDatabase(path);
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 100");
    db.run("PRAGMA foreign_keys = ON");
    migrate(db);
    retryBusy(() => db.run("PRAGMA journal_mode = WAL"));
    db.run("PRAGMA synchronous = FULL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
