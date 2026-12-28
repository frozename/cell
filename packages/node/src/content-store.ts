import type { SandboxKind } from "@cell/contract";
import type { ContentBlob, ContentPlacements } from "@cell/executor";

import { KeyedSet } from "@cell/contract/untrusted";
import { deriveContentNamespace } from "@cell/executor";
import { Database, SQLiteError } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, normalize } from "node:path";
import { setImmediate } from "node:timers/promises";

import {
  contentBlobLimit,
  resolveContentMaxBytes,
  resolveContentReflink,
} from "./content-config.js";
import {
  cannotClone,
  type ContentFiles,
  nodeContentFiles,
  occupiedDirectory,
  swappedEntry,
} from "./content-files.js";
import {
  checkBlob,
  ContentStoreRefusal,
  DIGEST,
  sha256Hex,
  uniqueBlobs,
} from "./content-refusal.js";
import { frees, UNBOUNDED, walkUnreferenced } from "./content-walk.js";
import { immediate } from "./lease-transactions.js";

/** Who holds a blob. Every holder lives as long as its open store: the next open releases them all. */
export interface ContentHolder {
  readonly holder: string;
  /** Groups holders so that one call releases every hold a lease took. */
  readonly scope: string;
}

export interface ContentCollection {
  readonly removed: number;
  readonly bytes: number;
}

export type Materialization = "reflink" | "copy";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS content_blobs (
  namespace TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  file TEXT NOT NULL,
  PRIMARY KEY (namespace, sha256)
) STRICT;
CREATE TABLE IF NOT EXISTS content_refs (
  namespace TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  holder TEXT NOT NULL,
  scope TEXT NOT NULL,
  PRIMARY KEY (namespace, sha256, holder)
) STRICT;
CREATE INDEX IF NOT EXISTS content_refs_holder ON content_refs (namespace, holder);
CREATE INDEX IF NOT EXISTS content_refs_scope ON content_refs (namespace, scope);
CREATE TABLE IF NOT EXISTS content_unlinks (
  namespace TEXT NOT NULL,
  file TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('write', 'drop')),
  PRIMARY KEY (namespace, file)
) STRICT;
`;

// The root's owner holds an exclusive SQLite lock on a file of its own for as long as the store is
// open. The operating system drops the lock when the owner dies, so a crash never strands the root.
function claimRoot(root: string): Database {
  const lock = new Database(join(root, "content.lock"), { create: true, strict: true });
  try {
    lock.run("PRAGMA locking_mode = EXCLUSIVE");
    lock.run("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    if (error instanceof SQLiteError && (error.errno & 0xff) === 5) {
      throw new ContentStoreRefusal("store-in-use");
    }
    throw error;
  }
}

/**
 * An upload that does not fit under the cap examines at most this many indexed blobs, plus one for
 * each ROOM_SCAN_BYTES of its own size, so the work it adds stays in proportion to the upload.
 */
const ROOM_SCAN = 1024;
const ROOM_SCAN_BYTES = 1024;

/**
 * After the files of the blobs it evicted, an upload making room tries at most this many files
 * recorded earlier, so files whose removal keeps failing cost each upload a bounded retry.
 */
const ROOM_BACKLOG = 16;

/**
 * The references one transaction adds or removes when a holder has many: more would keep the event
 * loop from every other lease for the whole of a large workspace.
 */
export const HOLD_BATCH = 1024;

/** The most files a deferred unlink pass takes in one step before it yields to the event loop. */
const DEFERRED_UNLINK_STEP = 64;

/** A file recorded for unlinking, by its primary key. */
interface Recorded {
  readonly namespace: string;
  readonly file: string;
}

/** Before every recorded file in key order. */
const FIRST: Recorded = { namespace: "", file: "" };

function transient(kind: string): ContentHolder {
  return { holder: `${kind}:${randomBytes(12).toString("hex")}`, scope: "" };
}

interface SweepBounds {
  /** At most this many blobs are unindexed; UNBOUNDED for no limit. */
  readonly limit: number;
  /** Stop at the first blob that brings the bytes freed to at least this many. */
  readonly bytes: number;
  /** Do not stop for the bytes before this many blobs are chosen; none when absent. */
  readonly blobs?: number;
  /**
   * Examine at most this many indexed blobs, starting after the last one such a sweep examined.
   * Without it the sweep examines the whole index from the oldest blob.
   */
  readonly scan?: number | undefined;
  /** Unindex nothing unless the blobs chosen free `bytes` and `blobs`, decided in one transaction. */
  readonly enough?: boolean;
  /** Leave the unlinks recorded while a sync apply is in its busy window. */
  readonly idle?: boolean;
  /**
   * After its own files, the sweep tries at most this many files recorded earlier. Without it, a
   * sweep with a limit tries what its own files left of the limit, and one without tries them all.
   */
  readonly backlog?: number;
}

function collectionBound(bound: number | undefined): void {
  if (bound !== undefined && (!Number.isSafeInteger(bound) || bound <= 0)) {
    throw new RangeError("Content collection limit and scan must be positive safe integers");
  }
}

function sizeOf(rows: readonly { readonly size: number }[]): number {
  return rows.reduce((total, { size }) => total + size, 0);
}

interface BlobRow {
  readonly size: number;
  readonly file: string;
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * A per-client content-addressed store. Every key carries the namespace derived from the client
 * and kind, so one client's blobs are invisible to another: no query ever reads across
 * namespaces, nothing is deduplicated across them, and an absent digest and another client's
 * digest are refused alike. Blobs are reference counted by holder rows; collect() deletes only
 * blobs no holder references, deciding and unlinking in a crash-safe order. One process owns a
 * store root at a time: open() refuses a root that another open store, in this process or any other,
 * still owns, so startup recovery never releases a live owner's holds.
 */
export class ClientContentStore {
  private readonly db: Database;
  private readonly lock: Database;
  private readonly root: string;
  private readonly files: ContentFiles;
  private readonly maxBytes: number | undefined;
  private readonly maxBlobs: number;
  // Whether sync is offered the store's own files to clone. Off, the store names none.
  private readonly reflink: boolean;
  private placedByReflink = 0;
  private placedByCopy = 0;
  private busyWindows = 0;
  // An unlink that stopped for a busy window left files recorded: a deferred pass takes them once
  // no window is open. Only one pass runs at a time.
  private deferred = false;
  private finishing = false;
  // The row key of the last blob a scan-bounded sweep examined. The next one starts after it, so
  // blobs that are held are passed over once a turn of the index, not once a sweep.
  private examined = 0;
  // The last earlier recorded file a bounded sweep tried. The next one starts after it, so files
  // whose removal keeps failing cannot take every attempt from the ones recorded behind them.
  private tried = FIRST;
  // The bytes and blobs content_blobs indexes. The open store is the root's only writer, so the
  // totals are read once at open and kept in step with every committed insert and delete.
  private indexedBytes: number;
  private indexedBlobs: number;

  private constructor(
    db: Database,
    lock: Database,
    root: string,
    files: ContentFiles,
    settings: { readonly maxBytes: number | undefined; readonly reflink: boolean },
  ) {
    this.db = db;
    this.lock = lock;
    this.root = root;
    this.files = files;
    this.maxBytes = settings.maxBytes;
    this.maxBlobs = contentBlobLimit(settings.maxBytes) ?? UNBOUNDED;
    this.reflink = settings.reflink;
    const indexed = db
      .query<{ bytes: number; blobs: number }, []>(
        "SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS blobs FROM content_blobs",
      )
      .get();
    this.indexedBytes = indexed?.bytes ?? 0;
    this.indexedBlobs = indexed?.blobs ?? 0;
  }

  /**
   * Refuses with `store-in-use` while another open store owns the root. `maxBytes` caps the bytes
   * the root indexes, falling back to CELL_CONTENT_MAX_BYTES; unset, the root is unbounded. A cap
   * also limits the blobs to one for each 4 KiB of it, and never below 4096 of them. `reflink`
   * lets sync install a supplied file by cloning the store's own file, falling back to
   * CELL_CONTENT_REFLINK; unset, the store names no file. `files` replaces filesystem steps; only
   * tests pass it.
   */
  static async open(
    options: { readonly root: string; readonly maxBytes?: number; readonly reflink?: boolean },
    files: Partial<ContentFiles> = {},
  ): Promise<ClientContentStore> {
    const { root } = options;
    if (!isAbsolute(root) || normalize(root) !== root) {
      throw new ContentStoreRefusal("invalid-target");
    }
    const settings = {
      maxBytes: resolveContentMaxBytes(options.maxBytes),
      reflink: resolveContentReflink(options.reflink),
    };
    const steps = { ...nodeContentFiles, ...files };
    await steps.makeDirectory(join(root, "blobs"));
    const lock = claimRoot(root);
    let db: Database | undefined;
    try {
      db = new Database(join(root, "content.sqlite"), { create: true, strict: true });
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA busy_timeout = 5000");
      db.run(SCHEMA);
      const store = new ClientContentStore(db, lock, root, steps, settings);
      await store.recover();
      return store;
    } catch (error) {
      db?.close();
      lock.close();
      throw error;
    }
  }

  /** Closes the database and hands the root over to the next open. */
  close(): void {
    try {
      this.db.close();
    } finally {
      this.lock.close();
    }
  }

  private namespace(client: string, kind: SandboxKind): string {
    if (typeof client !== "string" || client.length === 0) {
      throw new ContentStoreRefusal("not-found");
    }
    return deriveContentNamespace(client, kind);
  }

  private path(namespace: string, file: string): string {
    return join(this.root, "blobs", namespace, file);
  }

  // Holders do not outlive their store, and the root lock proves no other store is open, so every
  // remaining hold is dead. An unfinished write or unlink left by a crash is finished here, before
  // any caller can pin, so nothing is in flight.
  private async recover(): Promise<void> {
    const pending = immediate(this.db, () => {
      this.db.run("DELETE FROM content_refs");
      return this.db.query<Recorded, []>("SELECT namespace, file FROM content_unlinks").all();
    });
    await this.unlink(pending);
  }

  // An idle unlink stops at the first file it meets while a sync apply is in its busy window and
  // resolves false; the rest stay recorded and leave once the last window has closed. A file whose
  // removal fails stays recorded for the next collection or open.
  private async unlink(pending: readonly Recorded[], idle = false): Promise<boolean> {
    for (const { namespace, file } of pending) {
      if (idle && this.busyWindows > 0) {
        this.deferred = true;
        return false;
      }
      try {
        await this.files.remove(this.path(namespace, file));
      } catch {
        continue;
      }
      this.db.run("DELETE FROM content_unlinks WHERE namespace = ? AND file = ?", [
        namespace,
        file,
      ]);
    }
    return true;
  }

  // Starts the pass that finishes deferred unlinks, unless one is running or a window is open. The
  // pass yields before its first step, so the closer of a busy window pays for none of it.
  private resume(): void {
    if (!this.deferred || this.finishing || this.busyWindows > 0) return;
    this.deferred = false;
    this.finishing = true;
    void this.finishDeferred().then(
      (): void => {
        this.finishing = false;
        // A window that opened and closed while the pass was ending found it still running.
        this.resume();
      },
      (): void => {
        // The store closed under the pass, or its index failed. The files stay recorded for the
        // next open or collection, and the next window to close tries again. A fixed line: the
        // error's message can carry store-root paths.
        this.finishing = false;
        this.deferred = true;
        console.error("Content store unlink pass failed");
      },
    );
  }

  // One walk over the recorded drop files in key order, a bounded step per turn of the event loop,
  // so a file whose removal fails is passed over instead of tried again in the same walk.
  private async finishDeferred(): Promise<void> {
    let after: Recorded | undefined = FIRST;
    while (after !== undefined) {
      await setImmediate();
      after = await this.deferredStep(after);
    }
  }

  // The last file of a step that ran to its end; undefined once nothing is left or a window opened.
  private async deferredStep(after: Recorded): Promise<Recorded | undefined> {
    if (this.busyWindows > 0) {
      this.deferred = true;
      return undefined;
    }
    const step = this.recorded(after, DEFERRED_UNLINK_STEP);
    return (await this.unlink(step, true)) ? step.at(-1) : undefined;
  }

  // At most `count` files recorded for dropping, in key order after the given one.
  private recorded(after: Recorded, count: number): Recorded[] {
    return this.db
      .query<Recorded, [string, string, number]>(
        `SELECT namespace, file FROM content_unlinks
         WHERE reason = 'drop' AND (namespace, file) > (?, ?)
         ORDER BY namespace, file LIMIT ?`,
      )
      .all(after.namespace, after.file, count);
  }

  // The earlier recorded files a sweep tries after its own. A bounded read continues after the
  // last file the previous one tried and starts over once it has reached the end.
  private earlier(count: number): Recorded[] {
    if (count === UNBOUNDED) return this.recorded(FIRST, UNBOUNDED);
    if (count <= 0) return [];
    const rows = this.recorded(this.tried, count);
    this.tried = rows.length < count ? FIRST : (rows.at(-1) ?? FIRST);
    return rows;
  }

  private blob(namespace: string, blob: ContentBlob): BlobRow | undefined {
    const row = this.db
      .query<BlobRow, [string, string]>(
        "SELECT size, file FROM content_blobs WHERE namespace = ? AND sha256 = ?",
      )
      .get(namespace, blob.sha256);
    return row !== null && row.size === blob.size ? row : undefined;
  }

  private hold(namespace: string, sha256: string, { holder, scope }: ContentHolder): void {
    this.db.run(
      "INSERT OR IGNORE INTO content_refs (namespace, sha256, holder, scope) VALUES (?, ?, ?, ?)",
      [namespace, sha256, holder, scope],
    );
  }

  /** The blobs this client's store cannot supply, deduplicated, in first-seen order. */
  findMissing(client: string, kind: SandboxKind, blobs: readonly ContentBlob[]): ContentBlob[] {
    const namespace = this.namespace(client, kind);
    return uniqueBlobs(blobs).filter((blob) => this.blob(namespace, blob) === undefined);
  }

  /** Atomically find the held blobs and reference them for the holder; returns their digests. */
  pin(
    client: string,
    kind: SandboxKind,
    blobs: readonly ContentBlob[],
    holder: ContentHolder,
  ): ReadonlySet<string> {
    const namespace = this.namespace(client, kind);
    const wanted = uniqueBlobs(blobs);
    return immediate(this.db, () => {
      const held = new KeyedSet<string>();
      for (const blob of wanted) {
        if (this.blob(namespace, blob) === undefined) continue;
        this.hold(namespace, blob.sha256, holder);
        held.add(blob.sha256);
      }
      return held;
    });
  }

  /** Idempotent. */
  release(client: string, kind: SandboxKind, holder: string): void {
    const namespace = this.namespace(client, kind);
    immediate(this.db, () => {
      this.db.run("DELETE FROM content_refs WHERE namespace = ? AND holder = ?", [
        namespace,
        holder,
      ]);
    });
  }

  /** Does what release() does for a holder of many blobs, yielding the event loop. Idempotent. */
  async releaseHolder(client: string, kind: SandboxKind, holder: string): Promise<void> {
    await this.drain(this.namespace(client, kind), "holder", holder);
  }

  /** Releases every hold taken under the scope, yielding the event loop. Idempotent. */
  async releaseScope(client: string, kind: SandboxKind, scope: string): Promise<void> {
    await this.drain(this.namespace(client, kind), "scope", scope);
  }

  // A crash between two batches needs no repair: the next open releases every hold there is.
  private async drain(namespace: string, column: "holder" | "scope", value: string): Promise<void> {
    const batch = `DELETE FROM content_refs WHERE rowid IN (
      SELECT rowid FROM content_refs WHERE namespace = ? AND ${column} = ? LIMIT ${String(HOLD_BATCH)}
    )`;
    while (
      immediate(this.db, () => this.db.run(batch, [namespace, value]).changes) === HOLD_BATCH
    ) {
      await setImmediate();
    }
  }

  /**
   * Store verified bytes. The digest, size and bytes are checked before anything touches disk,
   * so a mismatching blob is never stored. The file is written under a fresh name and fsynced,
   * and only then indexed, so a crash leaves either nothing visible or a complete blob. With a
   * holder, the blob is referenced in the same transaction that indexes it.
   */
  async upload(
    client: string,
    kind: SandboxKind,
    blob: ContentBlob,
    data: Uint8Array,
    holder?: ContentHolder,
  ): Promise<"stored" | "present"> {
    checkBlob(blob);
    if (!(data instanceof Uint8Array) || data.byteLength !== blob.size) {
      throw new ContentStoreRefusal("size-mismatch");
    }
    if ((await sha256Hex(data)) !== blob.sha256) throw new ContentStoreRefusal("digest-mismatch");
    const namespace = this.namespace(client, kind);
    const present = immediate(this.db, () => {
      if (this.blob(namespace, blob) === undefined) return false;
      if (holder !== undefined) this.hold(namespace, blob.sha256, holder);
      return true;
    });
    if (present) return "present";
    await this.makeRoom(blob.size);
    const file = `${blob.sha256}.${randomBytes(8).toString("hex")}`;
    this.recordWrite(namespace, file);
    const directory = join(this.root, "blobs", namespace);
    try {
      await this.files.makeDirectory(directory);
      await this.files.write(this.path(namespace, file), data);
      await this.files.syncDirectory(directory);
      // Only a regular file is ever indexed, so no later read or clone can meet another entry.
      if (!(await this.files.regular(this.path(namespace, file)))) {
        throw new ContentStoreRefusal("not-regular");
      }
    } catch (error) {
      // A partial file is never indexed; the recorded unlink removes it now or at the next open.
      await this.unlink([{ namespace, file }]);
      throw error;
    }
    return await this.index(namespace, blob, file, holder);
  }

  private fits(size: number): boolean {
    if (this.maxBytes === undefined) return true;
    return this.indexedBytes + size <= this.maxBytes && this.indexedBlobs < this.maxBlobs;
  }

  // Only unreferenced blobs make room: a blob any holder references is never evicted to fit
  // another, so an upload that still does not fit is refused instead. Only as many bytes as the
  // upload lacks are collected, and the upload examines a bounded run of the index to find them,
  // so an upload during another lease's busy window adds work in proportion to its own size, never
  // a read of the whole index. When the unreferenced blobs in that run would still leave it short,
  // nothing is collected: an upload the cap cannot fit must not empty every client's cache on each
  // attempt. The next upload examines the blobs after that run. The files are unlinked before the
  // upload is written, unless a busy window is open: then they wait for the last window to close.
  private async makeRoom(size: number): Promise<void> {
    if (this.maxBytes === undefined || this.fits(size)) return;
    // A refused upload awaits no I/O, so without this an ingest of refused files would run, and
    // examine the index for every one of them that could fit, in a single turn of the event loop.
    await setImmediate();
    // An upload larger than the cap can never fit, so it examines nothing.
    if (size <= this.maxBytes) {
      await this.dropExcess();
      await this.sweep({
        limit: UNBOUNDED,
        bytes: this.indexedBytes + size - this.maxBytes,
        blobs: this.indexedBlobs + 1 - this.maxBlobs,
        scan: ROOM_SCAN + Math.ceil(size / ROOM_SCAN_BYTES),
        enough: true,
        idle: true,
        backlog: ROOM_BACKLOG,
      });
    }
    if (!this.fits(size)) throw new ContentStoreRefusal("store-full");
  }

  // A root filled under a larger cap, or before there was a limit, can index more blobs than it may.
  // One examination rarely finds room for all of that, and with nothing collected every upload
  // would be refused for good, so each takes a bounded part of the excess whether or not it fits.
  private async dropExcess(): Promise<void> {
    const excess = this.indexedBlobs - this.maxBlobs;
    if (excess <= 0) return;
    const limit = Math.min(excess, ROOM_SCAN);
    await this.sweep({
      limit,
      bytes: UNBOUNDED,
      scan: ROOM_SCAN,
      idle: true,
      backlog: ROOM_BACKLOG,
    });
  }

  private async index(
    namespace: string,
    blob: ContentBlob,
    file: string,
    holder: ContentHolder | undefined,
  ): Promise<"stored" | "present"> {
    const outcome = immediate(this.db, () => {
      // The cap is decided again where the blob is indexed, since a concurrent upload may have
      // taken the room the earlier check saw.
      const verdict =
        this.blob(namespace, blob) !== undefined
          ? "present"
          : this.fits(blob.size)
            ? "stored"
            : "full";
      if (verdict === "stored") {
        this.db.run(
          "INSERT INTO content_blobs (namespace, sha256, size, file) VALUES (?, ?, ?, ?)",
          [namespace, blob.sha256, blob.size, file],
        );
        this.db.run("DELETE FROM content_unlinks WHERE namespace = ? AND file = ?", [
          namespace,
          file,
        ]);
      } else {
        // A concurrent upload indexed the same digest first, or took the room; this copy is garbage.
        this.db.run("UPDATE content_unlinks SET reason = 'drop' WHERE namespace = ? AND file = ?", [
          namespace,
          file,
        ]);
      }
      if (verdict !== "full" && holder !== undefined) this.hold(namespace, blob.sha256, holder);
      return verdict;
    });
    if (outcome === "stored") {
      this.indexedBytes += blob.size;
      this.indexedBlobs += 1;
      return outcome;
    }
    await this.unlink([{ namespace, file }]);
    if (outcome === "full") throw new ContentStoreRefusal("store-full");
    return outcome;
  }

  private holdBlob(namespace: string, sha256: string, holder: ContentHolder): BlobRow {
    return immediate(this.db, () => {
      const row = this.db
        .query<BlobRow, [string, string]>(
          "SELECT size, file FROM content_blobs WHERE namespace = ? AND sha256 = ?",
        )
        .get(namespace, sha256);
      if (row === null) throw new ContentStoreRefusal("not-found");
      this.hold(namespace, sha256, holder);
      return row;
    });
  }

  // A blob that cannot be read back, or whose bytes no longer match its digest, is unindexed at
  // once, so the next plan asks the client for it. Its file is unlinked by a later collection
  // whether or not a holder remains: such a holder can only ever fail verification on it.
  private drop(namespace: string, sha256: string, file: string): ContentStoreRefusal {
    const dropped = immediate(this.db, () => {
      const removed = this.db
        .query<{ size: number }, [string, string, string]>(
          "DELETE FROM content_blobs WHERE namespace = ? AND sha256 = ? AND file = ? RETURNING size",
        )
        .all(namespace, sha256, file);
      if (removed.length > 0) {
        this.db.run(
          "INSERT OR IGNORE INTO content_unlinks (namespace, file, reason) VALUES (?, ?, 'drop')",
          [namespace, file],
        );
      }
      return removed;
    });
    this.unindexed(dropped);
    return new ContentStoreRefusal("corrupt");
  }

  private unindexed(rows: readonly { readonly size: number }[]): void {
    this.indexedBytes -= sizeOf(rows);
    this.indexedBlobs -= rows.length;
  }

  /** The verified bytes of one of this client's blobs. Another client's digest reads as absent. */
  async read(client: string, kind: SandboxKind, sha256: string): Promise<Uint8Array> {
    if (typeof sha256 !== "string" || !DIGEST.test(sha256)) {
      throw new ContentStoreRefusal("invalid-digest");
    }
    const namespace = this.namespace(client, kind);
    const holder = transient("read");
    const row = this.holdBlob(namespace, sha256, holder);
    try {
      return await this.verified(namespace, row, sha256);
    } finally {
      this.release(client, kind, holder.holder);
    }
  }

  /**
   * The store's own file for one of this client's blobs, for an installer that clones it instead
   * of writing the bytes. Undefined unless the store was opened with `reflink`, and for a digest
   * this client's store does not index. The caller holds the blob for as long as it uses the path.
   */
  source(client: string, kind: SandboxKind, sha256: string): string | undefined {
    if (!this.reflink || typeof client !== "string" || client.length === 0) return undefined;
    if (typeof sha256 !== "string" || !DIGEST.test(sha256)) return undefined;
    const namespace = deriveContentNamespace(client, kind);
    const row = this.db
      .query<{ file: string }, [string, string]>(
        "SELECT file FROM content_blobs WHERE namespace = ? AND sha256 = ?",
      )
      .get(namespace, sha256);
    return row === null ? undefined : this.path(namespace, row.file);
  }

  /** Counts how the files one apply offered for a clone were placed. */
  placed({ reflink, copy }: ContentPlacements): void {
    if (!this.reflink || !isCount(reflink) || !isCount(copy)) return;
    this.placedByReflink += reflink;
    this.placedByCopy += copy;
  }

  /** How offered files were placed since the store was opened; undefined without `reflink`. */
  placements(): ContentPlacements | undefined {
    if (!this.reflink) return undefined;
    return { reflink: this.placedByReflink, copy: this.placedByCopy };
  }

  /**
   * Materialize one of this client's blobs as a new file at target: a reflink where the
   * filesystem shares extents, a byte copy otherwise, and never a hard link, so writing to the
   * workspace file can never change the stored blob. The target must not exist and is never
   * followed; the caller confines its directory. The written file is verified against the digest.
   */
  async materialize(
    client: string,
    kind: SandboxKind,
    sha256: string,
    target: string,
  ): Promise<Materialization> {
    if (typeof sha256 !== "string" || !DIGEST.test(sha256)) {
      throw new ContentStoreRefusal("invalid-digest");
    }
    if (typeof target !== "string" || !isAbsolute(target) || normalize(target) !== target) {
      throw new ContentStoreRefusal("invalid-target");
    }
    const namespace = this.namespace(client, kind);
    const holder = transient("materialize");
    const row = this.holdBlob(namespace, sha256, holder);
    try {
      const how = await this.place(namespace, row, sha256, target);
      if (!(await this.placedIntact(target, row.size, sha256))) {
        await this.removeChanged(target);
        // Only a stored blob that itself fails verification is dropped: a target rewritten in its
        // directory after placement must not evict an intact blob.
        await this.verified(namespace, row, sha256);
        throw new ContentStoreRefusal("target-changed");
      }
      return how;
    } finally {
      this.release(client, kind, holder.holder);
    }
  }

  // A target the workspace swapped for a directory is removed only while empty: removing one with
  // entries would walk a tree the workspace controls, so it is left in place and still refused.
  private async removeChanged(target: string): Promise<void> {
    try {
      await this.files.remove(target);
    } catch (error) {
      if (!occupiedDirectory(error)) throw error;
    }
  }

  // The workspace may swap the target for a symlink, a FIFO, a socket or nothing after placement;
  // the read neither follows nor blocks on it and refuses anything but a regular file. Only those
  // refusals mean the target changed. Any other read error is real and surfaces as itself, after
  // the target it left unverified is removed.
  private async placedIntact(target: string, size: number, sha256: string): Promise<boolean> {
    let written: Uint8Array;
    try {
      written = await this.files.read(target);
    } catch (error) {
      if (swappedEntry(error)) return false;
      await this.files.remove(target);
      throw error;
    }
    return written.byteLength === size && (await sha256Hex(written)) === sha256;
  }

  // The clone lands under a fresh name in the store's own directory, and only then is the target
  // claimed by exclusive creation and replaced by rename, neither of which follows a symlink. The
  // stage is recorded first so that a crash mid-clone leaves nothing the next open keeps.
  private async place(
    namespace: string,
    row: BlobRow,
    sha256: string,
    target: string,
  ): Promise<Materialization> {
    const stage = `.stage-${randomBytes(12).toString("hex")}`;
    this.recordWrite(namespace, stage);
    try {
      return await this.placeStaged(namespace, row, sha256, target, this.path(namespace, stage));
    } finally {
      await this.unlink([{ namespace, file: stage }]);
    }
  }

  private async placeStaged(
    namespace: string,
    row: BlobRow,
    sha256: string,
    target: string,
    stage: string,
  ): Promise<Materialization> {
    const source = this.path(namespace, row.file);
    // A clone opens its source by path, so a stored entry already swapped for a FIFO or a symlink
    // is dropped here rather than blocking the clone or redirecting it. A swap between this check
    // and the clone is not caught; the store root is private to the node, so only the node itself
    // could make one. Only an entry that is gone or not a regular file is dropped; an I/O or
    // permission error leaves the intact blob indexed and surfaces as itself.
    if (!(await this.sourceRegular(source))) throw this.drop(namespace, sha256, row.file);
    try {
      await this.files.clone(source, stage);
    } catch (error) {
      if (!cannotClone(error)) throw error;
      await this.files.write(target, await this.verified(namespace, row, sha256));
      return "copy";
    }
    await this.files.write(target, new Uint8Array());
    try {
      await this.files.rename(stage, target);
    } catch (error) {
      // The target is on another filesystem than the store, where no reflink can reach.
      if (!cannotClone(error)) throw error;
      await this.files.remove(target);
      await this.files.write(target, await this.verified(namespace, row, sha256));
      return "copy";
    }
    return "reflink";
  }

  private async sourceRegular(source: string): Promise<boolean> {
    try {
      return await this.files.regular(source);
    } catch (error) {
      if (swappedEntry(error)) return false;
      throw error;
    }
  }

  private recordWrite(namespace: string, file: string): void {
    immediate(this.db, () => {
      this.db.run("INSERT INTO content_unlinks (namespace, file, reason) VALUES (?, ?, 'write')", [
        namespace,
        file,
      ]);
    });
  }

  private async verified(namespace: string, row: BlobRow, sha256: string): Promise<Uint8Array> {
    let data: Uint8Array;
    try {
      data = await this.files.read(this.path(namespace, row.file));
    } catch {
      // A missing or unreadable file would otherwise stay indexed as held and never be supplied.
      throw this.drop(namespace, sha256, row.file);
    }
    if (data.byteLength !== row.size || (await sha256Hex(data)) !== sha256) {
      throw this.drop(namespace, sha256, row.file);
    }
    return data;
  }

  /**
   * Open a sync apply's busy window; the returned call closes it and is idempotent. Neither
   * collectWhenIdle() nor an upload making room under the cap unlinks a file while a window is
   * open. When the last window closes, the files they left recorded are removed in the background,
   * a bounded step at a time, until none is left or a window opens again.
   */
  busyWindow(): () => void {
    this.busyWindows += 1;
    let open = true;
    return (): void => {
      if (!open) return;
      open = false;
      this.busyWindows -= 1;
      this.resume();
    };
  }

  /**
   * Collect as collect() does, unless a sync apply is in its busy window, in which case nothing is
   * decided and undefined is returned. The decision is synchronous, so no window opens before it;
   * a window that opens while the files are unlinked stops the unlinks, and the rest are finished
   * once the last window has closed. With `scan`, at most that many indexed blobs are examined,
   * held ones included, starting after the last blob such a collection or an upload making room
   * examined; without it, the whole index is examined from the oldest blob.
   */
  async collectWhenIdle(
    options: { readonly limit?: number; readonly scan?: number } = {},
  ): Promise<ContentCollection | undefined> {
    collectionBound(options.limit);
    collectionBound(options.scan);
    if (this.busyWindows > 0) return undefined;
    return await this.sweep({
      limit: options.limit ?? UNBOUNDED,
      bytes: UNBOUNDED,
      scan: options.scan,
      idle: true,
    });
  }

  /**
   * Delete every blob no holder references, or at most `limit` of them. The decision is one
   * transaction that unindexes the blobs and records their files for unlinking, so a concurrent pin
   * sees each blob either held or absent, a concurrent upload of the same digest indexes a new file
   * that is never unlinked, and a crash before the unlinks finish is completed by the next open.
   * Files an earlier collection or a dropped corrupt blob left recorded are unlinked too; with a
   * `limit`, at most that many files are unlinked in all and the rest stay recorded.
   */
  async collect(options: { readonly limit?: number } = {}): Promise<ContentCollection> {
    collectionBound(options.limit);
    return await this.sweep({ limit: options.limit ?? UNBOUNDED, bytes: UNBOUNDED });
  }

  // Unindex unreferenced blobs within the bounds and unlink their files, then files recorded for
  // dropping earlier. A sweep with a limit unlinks at most that many files in all, its own first,
  // so a backlog of recorded files never makes one bounded pass larger than its limit. An upload
  // making room has no limit on its own files, which its size bounds, and a fixed one on the rest.
  private async sweep(bounds: SweepBounds): Promise<ContentCollection> {
    const { limit, bytes, blobs, scan, enough, idle } = bounds;
    const doomed = immediate(this.db, () => {
      const walk = walkUnreferenced(this.db, scan === undefined ? 0 : this.examined, {
        limit,
        bytes,
        blobs,
        scan: scan ?? UNBOUNDED,
      });
      if (scan !== undefined) this.examined = walk.last;
      const rows = enough === true && !frees(walk, bounds) ? [] : walk.chosen;
      for (const { id, namespace, file } of rows) {
        // By row key: no index covers `file`, so a delete by file would scan the namespace.
        this.db.run("DELETE FROM content_blobs WHERE rowid = ?", [id]);
        this.db.run(
          "INSERT OR IGNORE INTO content_unlinks (namespace, file, reason) VALUES (?, ?, 'drop')",
          [namespace, file],
        );
      }
      return rows;
    });
    this.unindexed(doomed);
    const collected = { removed: doomed.length, bytes: sizeOf(doomed) };
    if (!(await this.unlink(doomed, idle))) return collected;
    const left = limit === UNBOUNDED ? UNBOUNDED : limit - doomed.length;
    await this.unlink(this.earlier(bounds.backlog ?? left), idle);
    return collected;
  }
}
