import {
  EntryMetadataSchema,
  isDeniedFileBasename,
  MAX_TRANSFER_BYTES,
  SyncPlanResponseSchema,
} from "@cell/contract";
import { KeyedSet } from "@cell/contract/untrusted";
import {
  type ArchiveEntry,
  type ContentSource,
  inByteOrder,
  type IsolationLeaseOptions,
  parsePlanResponse,
  paxMilliseconds,
  type SuppliedContent,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  type WorkPacer,
} from "@cell/executor";
import { isAbsolute, normalize } from "node:path";

import { dependencyMemberPath } from "./paths.js";

export type RemainingStorage = NonNullable<IsolationLeaseOptions["workspaceStorageRemaining"]>;

/**
 * The content store's own file for a file entry. The helper may stage the entry by sharing this
 * file's extents instead of writing the bytes it is sent, once the staged file has this digest.
 */
export interface EntrySource {
  /** A normalized absolute path on the host. */
  readonly file: string;
  /** 64 lowercase hex characters. */
  readonly sha256: string;
}

export type InstallEntry = {
  readonly path: string;
  readonly mode: number;
  readonly mtime: number;
  readonly size: number;
} & (
  | { readonly type: "file"; readonly source?: EntrySource }
  | { readonly type: "directory" }
  | { readonly type: "symlink"; readonly link: string }
);

export interface WorkspaceBatch {
  readonly remove: readonly string[];
  readonly install: readonly InstallEntry[];
  readonly bytes: number;
  readonly managedViews: readonly string[];
}

export interface WorkspaceUpload {
  readonly remove: readonly string[];
  readonly install: readonly { readonly entry: InstallEntry; readonly data: Uint8Array }[];
  readonly bytes: number;
  /** Told how many sourced entries shared extents, once the helper has applied the batch. */
  readonly placed?: (reflinked: number) => void;
}

/**
 * `pending` is the revalidate and revalidate-adopt actions' exit for a publish marker that is
 * present or uncheckable. `refused` is revalidate-adopt's exit for a walk whose own rows hold a
 * taint or an unproven row, and `adoptFailed` its exit for a rename that failed after a clean
 * walk and may have landed before it reported.
 */
export const batchExit = {
  reject: 20,
  quota: 21,
  cancelled: 22,
  unavailable: 23,
  unproven: 25,
  pending: 26,
  refused: 27,
  adoptFailed: 28,
};
/** The most inspection output the node reads back; a walk past it is never trusted. */
export const inspectionOutputMaxBytes = 32 * 1024 * 1024;
export const maxBatchEntries = 100_000;
export const maxHeaderBytes = 32 * 1024 * 1024;
export const publicationPermitByte = 1;
export const stagingReadyByte = 2;
/**
 * Readiness of a batch that carried sources: this byte, then how many of them were staged by
 * sharing extents, as an unsigned 32-bit big-endian integer. A batch without sources announces
 * the one ready byte, as it always did.
 */
export const stagingPlacedByte = 3;
export const stagingPlacedBytes = 5;

export function readinessFrame(reflinked: number | undefined): Uint8Array {
  if (reflinked === undefined) return Uint8Array.of(stagingReadyByte);
  const frame = new Uint8Array(stagingPlacedBytes);
  frame[0] = stagingPlacedByte;
  new DataView(frame.buffer).setUint32(1, reflinked);
  return frame;
}

function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function validPaths(paths: readonly string[]): boolean {
  return SyncPlanResponseSchema.shape.remove.safeParse([...paths].sort(comparePaths)).success;
}

function isAllowedLinkTarget(path: string, link: string): boolean {
  if (link.includes("\0") || /[\\\uD800-\uDFFF]/u.test(link)) return false;
  let depth = path.split("/").length - 1;
  for (const part of link.split("/")) {
    if (part === "" || part.toLowerCase() === ".git" || part.toLowerCase() === "node_modules")
      return false;
    depth += part === ".." ? -1 : part === "." ? 0 : 1;
    if (depth < 0) return false;
  }
  // WorkspaceSync checks transitive links using the complete desired tree.
  return true;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const sourcePathMaxBytes = 4096;

function entrySource(value: unknown): EntrySource | undefined {
  if (!record(value) || Object.keys(value).length !== 2) return undefined;
  const { file, sha256 } = value;
  if (typeof file !== "string" || typeof sha256 !== "string") return undefined;
  if (!isAbsolute(file) || normalize(file) !== file || file.includes("\0")) return undefined;
  if (Buffer.byteLength(file) > sourcePathMaxBytes || !/^[0-9a-f]{64}$/u.test(sha256))
    return undefined;
  return { file, sha256 };
}

function fileEntry(
  value: Record<string, unknown>,
  data: Pick<InstallEntry, "path" | "mode" | "mtime" | "size">,
): InstallEntry {
  if (isDeniedFileBasename(data.path)) throw new SyncReject();
  const keys = Object.keys(value).length;
  if (keys === 5) return { ...data, type: "file" };
  // Only a file may carry a source, and a source the helper would not open is never guessed at.
  const source = keys === 6 ? entrySource(value["source"]) : undefined;
  if (source === undefined) throw new SyncReject();
  return { ...data, type: "file", source };
}

function installEntry(value: unknown): InstallEntry {
  if (!record(value)) throw new SyncReject();
  const { path, size, mtime, mode, type, link } = value;
  const parsed = EntryMetadataSchema.safeParse({ path, size, mtime, mode });
  if (!parsed.success) throw new SyncReject();
  if (type === "file") return fileEntry(value, parsed.data);
  if (size !== 0) throw new SyncReject();
  if (type === "directory" && Object.keys(value).length === 5) return { ...parsed.data, type };
  if (
    type === "symlink" &&
    Object.keys(value).length === 6 &&
    typeof link === "string" &&
    isAllowedLinkTarget(parsed.data.path, link)
  )
    return { ...parsed.data, type, link };
  throw new SyncReject();
}

function timestamp(value: string): number {
  try {
    return Number(paxMilliseconds(value));
  } catch {
    throw new SyncReject();
  }
}

// The offer is a saving: a source the helper would refuse is left out, and the entry's bytes,
// which are sent either way, are written instead.
function metadata(entry: ArchiveEntry, offered: ContentSource | undefined): InstallEntry {
  if (entry.sparse || entry.data.byteLength !== entry.size) throw new SyncReject();
  const fields = {
    path: entry.path,
    size: entry.size,
    mtime: timestamp(entry.mtime),
    mode: entry.type === "symlink" ? 0 : entry.mode,
    type: entry.type,
  };
  if (entry.type === "symlink") return installEntry({ ...fields, link: entry.link });
  const source = entry.type === "file" ? entrySource(offered) : undefined;
  return installEntry(source === undefined ? fields : { ...fields, source });
}

function sourceOf(entry: InstallEntry): EntrySource | undefined {
  return entry.type === "file" ? entry.source : undefined;
}

// What a source adds to its entry in the header: one more member of the entry's object.
function sourceBytes(source: EntrySource | undefined): number {
  return source === undefined ? 0 : Buffer.byteLength(`,"source":${JSON.stringify(source)}`);
}

const headerPieceLength = 64 * 1024;

/** UTF-8 text built from many short parts; nothing past `cap` bytes is kept, only counted. */
class HeaderText {
  private readonly pieces: Uint8Array[] = [];
  private readonly encoder = new TextEncoder();
  private readonly pacer: WorkPacer;
  private readonly cap: number;
  private text = "";
  private bytes = 0;

  constructor(pacer: WorkPacer, cap: number) {
    this.pacer = pacer;
    this.cap = cap;
  }

  add(part: string): Promise<void> | undefined {
    this.text += part;
    if (this.text.length >= headerPieceLength) this.encode();
    return this.pacer.spend(part.length);
  }

  /** Adds what JSON.stringify writes for an array of the values. */
  async addList(values: Iterable<unknown>): Promise<void> {
    let separator = "[";
    for (const value of values) {
      await this.add(separator + JSON.stringify(value));
      separator = ",";
    }
    await this.add(separator === "[" ? "[]" : "]");
  }

  size(): number {
    this.encode();
    return this.bytes;
  }

  whole(): Uint8Array {
    this.encode();
    return Buffer.concat(this.pieces, this.bytes);
  }

  // Every part is JSON of whole values, so no character is split between two pieces.
  private encode(): void {
    const piece = this.encoder.encode(this.text);
    this.text = "";
    this.bytes += piece.length;
    if (this.bytes <= this.cap) this.pieces.push(piece);
    else this.pieces.length = 0;
  }
}

/**
 * The header the helper is sent ahead of a batch's bytes, byte for byte the JSON text of the
 * whole. A source is only a saving, so it is carried only while the header stays within its cap: a
 * batch is refused for its header exactly when it would be without sources, and an entry whose
 * source is left out has its bytes written like any entry that was never offered one. The event
 * loop is yielded between entries; `pacer` ends the work early by throwing at a yield.
 */
export async function batchHeader(
  batch: WorkspaceUpload,
  managedViews: readonly string[],
  pacer: WorkPacer,
  cap = maxHeaderBytes,
): Promise<Uint8Array> {
  const encode = async (install: Iterable<object>): Promise<HeaderText> => {
    const text = new HeaderText(pacer, cap);
    await text.add('{"remove":');
    await text.addList(batch.remove);
    await text.add(',"install":');
    await text.addList(install);
    await text.add(`,"bytes":${JSON.stringify(batch.bytes)},"managedViews":`);
    await text.addList(managedViews);
    await text.add("}");
    return text;
  };
  let sources = 0;
  function* whole(): Generator<InstallEntry> {
    for (const { entry } of batch.install) {
      sources += sourceBytes(sourceOf(entry));
      yield entry;
    }
  }
  const header = await encode(whole());
  if (header.size() <= cap) return header.whole();
  let room = cap - (header.size() - sources);
  if (room < 0) throw new SyncQuota();
  function* fitting(): Generator<object> {
    for (const { entry } of batch.install) {
      const cost = sourceBytes(sourceOf(entry));
      if (cost <= room) {
        room -= cost;
        yield entry;
      } else {
        // An undefined member is not written, and the entry's other members keep their order.
        yield { ...entry, source: undefined };
      }
    }
  }
  return (await encode(fitting())).whole();
}

/** The same check as `validPaths`, for the node's own process: it yields the event loop. */
async function validPathsPaced(paths: Iterable<string>, pacer: WorkPacer): Promise<boolean> {
  const remove = await inByteOrder(paths, pacer);
  return (await parsePlanResponse({ planId: "batch", need: [], remove }, pacer)) !== undefined;
}

/**
 * What a batch uploads, once its paths, entries and sizes are checked. The event loop is yielded
 * between paths and entries; `pacer` ends the work early by throwing at a yield. The caller must
 * not change the inputs before the promise settles.
 */
export async function workspaceUpload(
  paths: readonly string[],
  entries: readonly ArchiveEntry[],
  remaining: RemainingStorage,
  pacer: WorkPacer,
  supplied?: SuppliedContent,
): Promise<WorkspaceUpload> {
  if (paths.length > maxBatchEntries || entries.length > maxBatchEntries) throw new SyncQuota();
  if (!(await validPathsPaced(paths, pacer))) throw new SyncReject();
  if (entries.length === 0) return { remove: [...paths], install: [], bytes: 0 };
  const budget = remaining();
  if (
    !Number.isSafeInteger(budget.entries) ||
    budget.entries < 0 ||
    !Number.isSafeInteger(budget.bytes) ||
    budget.bytes < 0
  )
    throw new SyncUnavailable("invalid workspace storage budget");
  const install: { readonly entry: InstallEntry; readonly data: Uint8Array }[] = [];
  let bytes = 0;
  for (const source of entries) {
    const entry = metadata(source, supplied?.sources.get(source.path));
    install.push({ entry, data: source.data });
    bytes += entry.size;
    await pacer.spend(0);
  }
  if (entries.length > budget.entries || bytes > Math.min(budget.bytes, MAX_TRANSFER_BYTES))
    throw new SyncQuota();
  if (
    !(await validPathsPaced(
      install.map(({ entry }) => entry.path),
      pacer,
    ))
  )
    throw new SyncReject();
  const upload = { remove: [...paths], install, bytes };
  if (supplied === undefined) return upload;
  return {
    ...upload,
    placed: (reflinked): void => {
      supplied.placed(reflinked);
    },
  };
}

function managedView(value: unknown): value is string {
  return typeof value === "string" && dependencyMemberPath(value) && validPaths([value]);
}

export function parseBatch(value: unknown): WorkspaceBatch {
  if (
    !record(value) ||
    Object.keys(value).length !== 4 ||
    !Array.isArray(value["remove"]) ||
    !Array.isArray(value["install"]) ||
    !Array.isArray(value["managedViews"]) ||
    value["remove"].length > maxBatchEntries ||
    value["install"].length > maxBatchEntries ||
    value["managedViews"].length > maxBatchEntries
  )
    throw new SyncReject();
  const remove: unknown[] = value["remove"];
  const raw: unknown[] = value["install"];
  const views: unknown[] = value["managedViews"];
  if (!remove.every((path): path is string => typeof path === "string") || !validPaths(remove))
    throw new SyncReject();
  // A missing or malformed view list fails closed: defaulting to empty would
  // let a requested removal rmdir a live dependency-view mount point.
  if (!views.every(managedView) || new KeyedSet(views).size !== views.length)
    throw new SyncReject();
  const install = raw.map(installEntry);
  const bytes = install.reduce((total, entry) => total + entry.size, 0);
  if (
    bytes > MAX_TRANSFER_BYTES ||
    bytes !== value["bytes"] ||
    !validPaths(install.map(({ path }) => path))
  )
    throw new SyncReject();
  return {
    remove: remove.sort((a, b) => comparePaths(b, a)),
    install,
    bytes,
    managedViews: views,
  };
}

export function frameLength(size: number): Uint8Array {
  const frame = new Uint8Array(4);
  new DataView(frame.buffer).setUint32(0, size);
  return frame;
}
