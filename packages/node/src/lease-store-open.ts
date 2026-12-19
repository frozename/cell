import { Database, SQLiteError } from "bun:sqlite";

import { LEASE_SCHEMA_VERSION, migrate, schemaVersion } from "./lease-schema.js";
import { LeaseStoreError } from "./lease-store-error.js";
import { retryBusy } from "./lease-transactions.js";

const SQLITE_CORRUPT = 11;
const SQLITE_CANTOPEN = 14;
// SQLITE_READONLY extended with the ROLLBACK subcode (8 | 3 << 8): a readonly connection met a hot
// rollback journal. Every other READONLY code (a read-only file system, a lost lock, a moved
// database) is not recoverable by a writable open and must fail closed.
const SQLITE_READONLY_ROLLBACK = 776;
const SQLITE_READONLY_ROLLBACK_CODE = "SQLITE_READONLY_ROLLBACK";

export function isHotJournalError(error: unknown): boolean {
  return (
    error instanceof SQLiteError &&
    error.errno === SQLITE_READONLY_ROLLBACK &&
    error.code === SQLITE_READONLY_ROLLBACK_CODE
  );
}

// A file that exists but holds no bytes is a truncated or stray store, not a first provisioning:
// an absent path is the only case that may create one. The size is read from the filesystem
// because SQLite deletes a stale -wal sidecar the first time it reads a zero-length database.
function refuseEmptyFile(path: string): void {
  if (Bun.file(path).size === 0) {
    throw new LeaseStoreError(
      "LEASE_STORE_EMPTY",
      "The lease database file is empty. The node must stay fenced until the lease state is verified.",
      undefined,
      LEASE_SCHEMA_VERSION,
    );
  }
}

// Returns true when a hot rollback journal kept the readonly reader from validating the file.
function validateExistingDatabase(path: string): boolean {
  if (path === ":memory:" || path === "") {
    return false;
  }
  let reader: Database;
  try {
    reader = new Database(path, { readonly: true, strict: true });
  } catch (error) {
    // A readonly open cannot create a database. Let the normal create path
    // handle CANTOPEN, including its usual error on inaccessible paths.
    if (error instanceof SQLiteError && (error.errno & 0xff) === SQLITE_CANTOPEN) return false;
    throw error;
  }
  // A writable close can checkpoint the WAL even after initialization fails.
  // SQLite's readonly WAL reader may create or update the shared-memory index
  // (-shm), but cannot checkpoint or change the database, WAL, or journal.
  using db = reader;
  try {
    validateOpenedDatabase(db, path);
    return false;
  } catch (error) {
    // A hot rollback journal makes the readonly reader fail with SQLITE_READONLY_ROLLBACK:
    // it cannot validate until a writable open rolls the journal back, which is recovery, not
    // corruption. Every other error propagates.
    if (isHotJournalError(error)) return true;
    throw error;
  }
}

function validateOpenedDatabase(db: Database, path: string): void {
  refuseEmptyFile(path);
  db.run("PRAGMA busy_timeout = 100");
  retryBusy((): void => {
    if (schemaVersion(db) === LEASE_SCHEMA_VERSION) {
      db.query("SELECT * FROM leases LIMIT 0").all();
    }
  });
  assertQuickCheck(db);
}

function assertQuickCheck(db: Database): void {
  const check = db.query<{ quick_check: string }, []>("PRAGMA quick_check(1)");
  try {
    const result = retryBusy(() => check.get());
    if (result?.quick_check !== "ok") {
      // quick_check can report corruption in a result row instead of raising it.
      // bun:sqlite does not let callers construct its own error class, so mirror its shape.
      throw Object.assign(new Error("database disk image is malformed"), {
        code: "SQLITE_CORRUPT",
        errno: SQLITE_CORRUPT,
      });
    }
  } finally {
    check.finalize();
  }
}

/**
 * Opens the lease database, creating it only when the path does not exist.
 *
 * Structural corruption and a zero-byte file are refused before any writable open, so a refused
 * file and its `-wal` sidecar are left byte-identical. A failure after validation, such as a
 * migration error, closes a writable handle and may checkpoint the WAL. So does a failure in the
 * `LeaseStore` constructor after this function returns (for example `restart()` throwing): the
 * constructor closes the writable handle, which may checkpoint the WAL.
 *
 * A hot rollback journal cannot be validated read-only (SQLite reports exactly
 * `SQLITE_READONLY_ROLLBACK`, errno 776). That is crash recovery, not corruption, so the open
 * falls through to the writable open, which rolls the journal back. The rolled-back file is then
 * re-validated with `quick_check` before `migrate` writes to it; a file that is corrupt beyond
 * what the journal restores is refused with `SQLITE_CORRUPT`, but the rollback itself has already
 * happened. Every other validation error, including every other `SQLITE_READONLY` extended code,
 * propagates.
 *
 * Concurrent first starts are unsupported. The writable open creates the zero-byte file before
 * `migrate` writes page 1, so a second process that starts in that window sees an empty file and
 * throws `LEASE_STORE_EMPTY` although the store is being provisioned. The refusal is kept, since
 * it is the safe outcome. A supervisor must serialize first starts of the same store.
 *
 * Recovery from `LEASE_STORE_EMPTY`:
 * 1. Stop the node and move the database file together with its `-wal`, `-shm` and `-journal`
 *    sidecars into a quarantine directory with restricted permissions.
 * 2. Verify the lease state against the backend inventory.
 * 3. Restart the node, which provisions a fresh store.
 */
export function openLeaseDatabase(path: string): Database {
  const recovering = validateExistingDatabase(path);
  const db = new Database(path, { create: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 100");
    if (recovering) assertQuickCheck(db);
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
