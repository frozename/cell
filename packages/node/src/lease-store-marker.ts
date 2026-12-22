import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { LEASE_SCHEMA_VERSION } from "./lease-schema.js";
import { LeaseStoreError } from "./lease-store-error.js";

// Every path here derives from the embedder-configured database path, never from a client or a
// workspace, so there is no untrusted path to confine; the calls go through this table because the
// path is computed by suffixing.
const fs = {
  close: closeSync,
  fsync: fsyncSync,
  lstat: lstatSync,
  open: openSync,
  read: readFileSync,
  remove: rmSync,
  rename: renameSync,
  stat: statSync,
  write: writeSync,
};

const MARKER_SUFFIX = ".provisioned";
const MARKER_CONTENT = "cell lease store provisioned v1\n";
const MARKER_BYTES = new TextEncoder().encode(MARKER_CONTENT);
const MARKER_MAX_BYTES = 256;
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
// The temporary file lives in the database directory but must not extend the database basename: a
// store whose basename fits the 255-byte component limit with its sidecars and final marker would
// otherwise fail every first start after upgrade with ENAMETOOLONG. The name is fixed-length.
const TEMPORARY_PREFIX = ".lsm-";
const TEMPORARY_RANDOM_BYTES = 6;

export type DirectoryFlush = (directory: string) => void;

export interface StoreProvisioning {
  readonly databaseExists: boolean;
  readonly marked: boolean;
}

export function leaseStoreMarkerPath(databasePath: string): string {
  return `${databasePath}${MARKER_SUFFIX}`;
}

function refusal(code: LeaseStoreError["code"], message: string): LeaseStoreError {
  return new LeaseStoreError(code, message, undefined, LEASE_SCHEMA_VERSION);
}

function errnoCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function unverifiable(what: string, error: unknown): LeaseStoreError {
  const code = errnoCode(error);
  return refusal(
    "LEASE_STORE_UNVERIFIABLE",
    `Could not verify the ${what}${code === undefined ? "" : ` (${code})`}. The node must stay fenced until the lease state is verified.`,
  );
}

// Only ENOENT proves absence. Any other failure (a non-directory parent, a permission error, an
// I/O error) leaves the provisioning state unknown, so it refuses instead of assuming first start.
function entryExists(path: string, follow: boolean, what: string): boolean {
  try {
    if (follow) fs.stat(path);
    else fs.lstat(path);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return false;
    throw unverifiable(what, error);
  }
}

function readMarker(path: string): boolean {
  if (!entryExists(path, false, "provisioned marker")) return false;
  try {
    const entry = fs.lstat(path);
    if (!entry.isFile() || entry.size > MARKER_MAX_BYTES) {
      throw refusal(
        "LEASE_STORE_UNVERIFIABLE",
        "The provisioned marker is not a small regular file. The node must stay fenced until the lease state is verified.",
      );
    }
    if (fs.read(path, "utf8") !== MARKER_CONTENT) {
      throw refusal(
        "LEASE_STORE_UNVERIFIABLE",
        "The provisioned marker has unexpected content. The node must stay fenced until the lease state is verified.",
      );
    }
    return true;
  } catch (error) {
    if (error instanceof LeaseStoreError) throw error;
    throw unverifiable("provisioned marker", error);
  }
}

/**
 * Decides from the filesystem alone, before SQLite touches anything, whether the lease database
 * path may be opened. A missing database is a first start only when no provisioned marker and no
 * sidecar remain beside it: a marker means the store existed and was lost, and a sidecar may hold
 * committed state that SQLite would discard when it creates a replacement. A marker wins: with a
 * marker the refusal is always `LEASE_STORE_MISSING`, even when sidecars remain, and
 * `LEASE_STORE_ORPHAN_SIDECAR` is reported only for an unmarked path.
 */
export function inspectProvisioning(databasePath: string): StoreProvisioning {
  const marked = readMarker(leaseStoreMarkerPath(databasePath));
  const databaseExists = entryExists(databasePath, true, "lease database path");
  if (databaseExists) return { databaseExists, marked };
  if (marked) {
    throw refusal(
      "LEASE_STORE_MISSING",
      "The lease database is missing although it was provisioned. The node must stay fenced until the lease state is verified.",
    );
  }
  for (const suffix of SIDECAR_SUFFIXES) {
    if (entryExists(`${databasePath}${suffix}`, false, "lease database sidecar")) {
      throw refusal(
        "LEASE_STORE_ORPHAN_SIDECAR",
        "A lease database sidecar exists without its database. The node must stay fenced until the lease state is verified.",
      );
    }
  }
  return { databaseExists, marked };
}

export function syncDirectory(directory: string): void {
  const fd = fs.open(directory, "r");
  try {
    fs.fsync(fd);
  } finally {
    fs.close(fd);
  }
}

// A write may accept fewer bytes than offered; accepting that would persist a truncated marker,
// which the next start refuses as foreign content. A write that makes no progress would loop
// forever, so it fails instead.
export function writeAll(bytes: Uint8Array, write: (chunk: Uint8Array) => number): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = write(bytes.subarray(offset));
    if (!Number.isInteger(written) || written <= 0) {
      throw new Error("The marker write made no progress");
    }
    offset += written;
  }
}

// Cleanup runs while a typed refusal is already in flight. If removal itself failed, its error
// would replace that refusal, so it is swallowed: a leftover temporary file is harmless, since the
// next write uses a fresh name and nothing reads it.
function discardTemporary(path: string): void {
  try {
    fs.remove(path, { force: true });
  } catch {
    // The refusal thrown by the caller is the outcome; see above.
  }
}

/**
 * Persists the marker durably: content and directory entry are flushed before this returns, so a
 * node that serves has a marker that survives a crash. Call it only once the database is
 * initialized or adopted. Any failure leaves no temporary file behind where it can be removed and
 * throws `LEASE_STORE_UNVERIFIABLE`; the caller must then not serve.
 */
export function writeProvisionedMarker(
  databasePath: string,
  flush: DirectoryFlush = syncDirectory,
): void {
  const marker = leaseStoreMarkerPath(databasePath);
  const temporary = join(
    dirname(marker),
    `${TEMPORARY_PREFIX}${randomBytes(TEMPORARY_RANDOM_BYTES).toString("hex")}`,
  );
  try {
    const fd = fs.open(temporary, "wx", 0o600);
    try {
      writeAll(MARKER_BYTES, (chunk) => fs.write(fd, chunk));
      fs.fsync(fd);
    } finally {
      fs.close(fd);
    }
    fs.rename(temporary, marker);
    flush(dirname(marker));
  } catch (error) {
    discardTemporary(temporary);
    throw unverifiable("provisioned marker write", error);
  }
}

/**
 * Re-establishes the durability of a marker that is already visible. A first start whose rename
 * succeeded but whose directory flush failed rejects with the final marker in place; the retry
 * then finds a marker and would skip the write and the flush, serving without the durability the
 * first start required. Every start that finds a marker therefore flushes the directory again and
 * throws `LEASE_STORE_UNVERIFIABLE` when it cannot.
 */
export function confirmMarkerDurable(
  databasePath: string,
  flush: DirectoryFlush = syncDirectory,
): void {
  try {
    flush(dirname(leaseStoreMarkerPath(databasePath)));
  } catch (error) {
    throw unverifiable("provisioned marker flush", error);
  }
}
