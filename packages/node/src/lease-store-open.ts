import { Database, SQLiteError } from "bun:sqlite";

import { LEASE_SCHEMA_VERSION, migrate, schemaVersion } from "./lease-schema.js";
import { LeaseStoreError } from "./lease-store-error.js";
import {
  confirmMarkerDurable,
  type DirectoryFlush,
  inspectProvisioning,
  type StoreProvisioning,
  writeProvisionedMarker,
} from "./lease-store-marker.js";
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

function isCantOpen(error: unknown): boolean {
  return error instanceof SQLiteError && (error.errno & 0xff) === SQLITE_CANTOPEN;
}

// The path was observed to exist, so a CANTOPEN is not a first start: the file was removed or
// became unreadable after the inspection, or the path is not a database file. Creating a store
// there would be the lost-database outcome the inspection exists to prevent.
function refuseUnopenable(): LeaseStoreError {
  return new LeaseStoreError(
    "LEASE_STORE_UNVERIFIABLE",
    "The lease database was present but could not be opened. The node must stay fenced until the lease state is verified.",
    undefined,
    LEASE_SCHEMA_VERSION,
  );
}

function isMemoryPath(path: string): boolean {
  return path === ":memory:" || path === "";
}

// A file SQLite can read but that holds no lease schema was not produced by a first start of this
// store: provisioning creates the file and its schema in one transaction, and the schema is
// versioned from the first migration. Migrating it in place would pass it off as a new store.
function assertLeaseSchema(db: Database): void {
  const version = schemaVersion(db);
  const present =
    version > 0 &&
    db
      .query<{ present: number }, []>(
        "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'leases'",
      )
      .get() !== null;
  if (!present) {
    throw new LeaseStoreError(
      "LEASE_STORE_NO_SCHEMA",
      "The lease database file holds no lease schema. The node must stay fenced until the lease state is verified.",
      version,
      LEASE_SCHEMA_VERSION,
    );
  }
}

// Returns true when the readonly reader could not validate the file and the writable open must.
function validateExistingDatabase(path: string, observedExisting: boolean): boolean {
  if (isMemoryPath(path)) {
    return false;
  }
  let reader: Database;
  try {
    reader = new Database(path, { readonly: true, strict: true });
  } catch (error) {
    // A readonly open cannot create a database. For an absent path (a first start) CANTOPEN is
    // expected and the create path follows; for an observed existing database it is refused.
    if (isCantOpen(error)) {
      if (observedExisting) throw refuseUnopenable();
      return false;
    }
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
    // corruption. A WAL database whose last connection closed cleanly has no -wal or -shm left,
    // and a readonly connection cannot open it (CANTOPEN on the first query); that is the state a
    // retry finds after a first start that failed past database initialization. Both are
    // validated after the writable open instead, which cannot lose WAL content that is not there.
    // Every other error propagates.
    if (isHotJournalError(error) || (observedExisting && isCantOpen(error))) return true;
    throw error;
  }
}

function validateOpenedDatabase(db: Database, path: string): void {
  refuseEmptyFile(path);
  db.run("PRAGMA busy_timeout = 100");
  retryBusy((): void => {
    assertLeaseSchema(db);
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

// An observed existing database is opened with create:false, so a file removed between the
// inspection and this open fails with CANTOPEN instead of being created again as an empty store.
function openWritable(path: string, observedExisting: boolean): Database {
  if (!observedExisting) return new Database(path, { create: true, strict: true });
  try {
    return new Database(path, { readwrite: true, create: false, strict: true });
  } catch (error) {
    if (isCantOpen(error)) throw refuseUnopenable();
    throw error;
  }
}

/**
 * Opens the lease database, creating it only on a genuine first start.
 *
 * Before SQLite opens anything, the path is checked against a durable provisioned marker
 * (`<path>.provisioned`, see `lease-store-marker.ts`). A missing database whose marker exists
 * (`LEASE_STORE_MISSING`, even when sidecars remain), a missing unmarked database with a `-wal`,
 * `-shm` or `-journal` sidecar beside it (`LEASE_STORE_ORPHAN_SIDECAR`), or an ambiguous
 * filesystem answer is refused with a typed `LeaseStoreError` and nothing is created or changed.
 * A database observed to exist is then opened with `create: false`, and a CANTOPEN on it is
 * refused as `LEASE_STORE_UNVERIFIABLE`, so one removed after the inspection is never recreated.
 * An existing nonzero file with no lease schema is refused as `LEASE_STORE_NO_SCHEMA`. A database
 * with a valid schema and no marker is a legacy store and is adopted. After the store is
 * initialized or adopted, and before this function returns, the marker is written durably. If that
 * write fails, the database is already initialized and stays in place, unmarked; the failure
 * propagates as `LEASE_STORE_UNVERIFIABLE`, the handle is closed and the node does not serve. The
 * next start finds a valid unmarked database, adopts it like a legacy store and writes the marker
 * again, so a first start whose marker write failed is never served unmarked. A start that finds
 * a marker flushes the directory again before serving, so a marker made visible by a rename whose
 * flush failed is never served without that flush either. The marker detects
 * loss of the database path only; it cannot detect loss of the whole state directory, nor
 * replacement of the database by another valid one. In-memory stores skip all of it.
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
 * Recovery from `LEASE_STORE_EMPTY` or `LEASE_STORE_NO_SCHEMA`:
 * 1. Stop the node and move the database file together with its `-wal`, `-shm` and `-journal`
 *    sidecars and its `.provisioned` marker into a quarantine directory with restricted
 *    permissions. Leave the marker behind and the restart is refused as `LEASE_STORE_MISSING`,
 *    because the database it vouches for is gone; with the marker moved too, the restart
 *    provisions a fresh store.
 * 2. Verify the lease state against the backend inventory.
 * 3. Restart the node, which provisions a fresh store.
 */
export function openLeaseDatabase(path: string): Database {
  const provisioning = isMemoryPath(path) ? undefined : inspectProvisioning(path);
  return openWithProvisioning(path, provisioning);
}

// Split out so a test can hand in an inspection that has gone stale, the window in which the
// database is removed between the filesystem check and the open.
export function openWithProvisioning(
  path: string,
  provisioning: StoreProvisioning | undefined,
  flush?: DirectoryFlush,
): Database {
  const observedExisting = provisioning?.databaseExists === true;
  const recovering = validateExistingDatabase(path, observedExisting);
  const db = openWritable(path, observedExisting);
  try {
    db.run("PRAGMA busy_timeout = 100");
    if (recovering) {
      assertQuickCheck(db);
      assertLeaseSchema(db);
    }
    db.run("PRAGMA foreign_keys = ON");
    migrate(db);
    retryBusy(() => db.run("PRAGMA journal_mode = WAL"));
    db.run("PRAGMA synchronous = FULL");
    if (provisioning !== undefined) {
      if (provisioning.marked) confirmMarkerDurable(path, flush);
      else writeProvisionedMarker(path, flush);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
