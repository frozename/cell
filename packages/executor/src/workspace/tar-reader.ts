import { KeyedMap, KeyedSet } from "@cell/contract/untrusted";

import type { ArchiveEntry, ArchiveReader } from "./sync-types.js";

import { SyncCapacity, SyncLeaseInvalid, SyncQuota, SyncReject } from "./sync-errors.js";
import {
  decimal,
  field,
  octal,
  pathName,
  pax,
  rejectMalformedTar,
  validateHeader,
  validateTimestamp,
} from "./tar-fields.js";
import { tarBlockBytes, TarStream } from "./tar-stream.js";
import {
  archiveHeaderMemoryBytes,
  maxArchiveEntries,
  maxEntryPayloadBytes,
  maxGlobalPaxHeaders,
  maxPaxMetadataBytes,
  maxTotalPaxMetadataBytes,
  paxMemoryPerByte,
} from "./transfer-limits.js";
import { WorkPacer } from "./work-pacer.js";

type ArchiveContents = { readonly bytes: number; readonly entries: ArchiveEntry[] };

type OwnedArchiveState = {
  readonly bodyBytes: number;
  source: AsyncIterable<Uint8Array> | undefined;
  retained: ArchiveContents | undefined;
  exposed: boolean;
};

const ownedArchives = new WeakMap<ArchiveReader, OwnedArchiveState>();

export interface OwnedTarArchiveInspection {
  readonly bytes: number;
  readonly expandedBytes: number;
}

async function readBlockAlignedPayload(stream: TarStream, size: number): Promise<Uint8Array> {
  const padding = (tarBlockBytes - (size % tarBlockBytes)) % tarBlockBytes;
  stream.requireRemaining(size + padding);
  const data = await stream.take(size);
  if (padding !== 0) await stream.take(padding);
  return data;
}

function entryType(block: Uint8Array): "file" | "directory" | "symlink" {
  const kind = block[156];
  if (kind === 0 || kind === 48) return "file";
  if (kind === 53) return "directory";
  if (kind === 50) return "symlink";
  return rejectMalformedTar();
}

function entry(
  block: Uint8Array,
  attributes: ReadonlyMap<string, string>,
  type: "file" | "directory" | "symlink",
  data: Uint8Array,
): ArchiveEntry {
  const prefix = field(block, 345, 155);
  const name = field(block, 0, 100);
  const path = pathName(
    attributes.get("path") ?? (prefix ? `${prefix}/${name}` : name),
    type === "directory",
  );
  const mode = octal(block, 100, 8);
  if (mode > 0o777) rejectMalformedTar();
  const mtime = validateTimestamp(attributes.get("mtime") ?? String(octal(block, 136, 12)));
  const result: ArchiveEntry = { path, type, size: data.length, mtime, mode, data, sparse: false };
  if (type === "symlink") result.link = attributes.get("linkpath") ?? field(block, 157, 100);
  return result;
}

/** Counts memory the parse is about to take; false when there is no room for it. */
type HoldMemory = (bytes: number) => boolean;

class Parser {
  private readonly entries: ArchiveEntry[] = [];
  private readonly seen = new KeyedSet<string>();
  private localPaxAttributes: ReadonlyMap<string, string> | undefined;
  private readonly globalPaxAttributes = new KeyedMap<string, string>();
  private expanded = 0;
  private paxBytes = 0;
  private globalPaxHeaders = 0;

  private readonly stream: TarStream;
  private readonly pacer: WorkPacer;
  private readonly holdMemory: HoldMemory;

  constructor(stream: TarStream, pacer: WorkPacer, holdMemory: HoldMemory) {
    this.stream = stream;
    this.pacer = pacer;
    this.holdMemory = holdMemory;
  }

  private hold(bytes: number): void {
    if (!this.holdMemory(bytes)) throw new SyncCapacity();
  }

  async read(): Promise<ArchiveEntry[]> {
    for (;;) {
      const block = await this.stream.take(tarBlockBytes);
      if (block.every((byte) => byte === 0)) {
        await this.readArchiveEnd();
        return this.entries;
      }
      await this.processHeaderBlock(block);
      await this.pacer.spend(tarBlockBytes);
    }
  }

  private async readArchiveEnd(): Promise<void> {
    if (this.localPaxAttributes !== undefined) rejectMalformedTar();
    const second = await this.stream.take(tarBlockBytes);
    if (second.some((byte) => byte !== 0)) rejectMalformedTar();
    await this.stream.readTrailingZeroBlocks(this.pacer);
  }

  private async readPaxAttributes(global: boolean, size: number): Promise<void> {
    if (this.localPaxAttributes !== undefined) rejectMalformedTar();
    this.paxBytes += size;
    if (global) this.globalPaxHeaders += 1;
    if (
      size > maxPaxMetadataBytes ||
      this.paxBytes > maxTotalPaxMetadataBytes ||
      this.globalPaxHeaders > maxGlobalPaxHeaders
    )
      throw new SyncQuota();
    this.hold(archiveHeaderMemoryBytes + paxMemoryPerByte * size);
    const values = await pax(await readBlockAlignedPayload(this.stream, size), this.pacer);
    if (global) {
      for (const [key, value] of values) {
        if (value === "") this.globalPaxAttributes.delete(key);
        else this.globalPaxAttributes.set(key, value);
      }
    } else {
      this.localPaxAttributes = values;
    }
  }

  private async processHeaderBlock(block: Uint8Array): Promise<void> {
    validateHeader(block);
    const rawSize = octal(block, 124, 12);
    if (block[156] === 120 || block[156] === 103) {
      await this.readPaxAttributes(block[156] === 103, rawSize);
      return;
    }
    const type = entryType(block);
    if (this.entries.length >= maxArchiveEntries) throw new SyncQuota();
    this.hold(archiveHeaderMemoryBytes);
    const effective = new KeyedMap(this.globalPaxAttributes);
    for (const [key, value] of this.localPaxAttributes ?? []) {
      if (value === "") effective.delete(key);
      else effective.set(key, value);
    }
    const sizeOverride = effective.get("size");
    const size = sizeOverride === undefined ? rawSize : decimal(sizeOverride);
    this.expanded += size;
    if (this.expanded > maxEntryPayloadBytes) throw new SyncQuota();
    if (type !== "file" && size !== 0) rejectMalformedTar();
    const parsed = entry(block, effective, type, await readBlockAlignedPayload(this.stream, size));
    if (this.seen.has(parsed.path)) rejectMalformedTar();
    this.seen.add(parsed.path);
    this.entries.push(parsed);
    this.localPaxAttributes = undefined;
  }
}

async function* ownedBodySource(body: Uint8Array): AsyncGenerator<Uint8Array> {
  await Promise.resolve();
  yield body;
}

async function parseSource(
  source: AsyncIterable<Uint8Array> | undefined,
  signal: AbortSignal | undefined,
  ownedBytes?: number,
  check?: () => void,
  holdMemory: HoldMemory = () => true,
): Promise<ArchiveContents> {
  let stream: TarStream | undefined;
  try {
    if (source === undefined) rejectMalformedTar();
    stream = new TarStream(source, signal, ownedBytes);
    // An owned body has already arrived, so no read of it gives other work a turn.
    const pacer = new WorkPacer(() => {
      signal?.throwIfAborted();
      check?.();
    });
    const entries = await new Parser(stream, pacer, holdMemory).read();
    signal?.throwIfAborted();
    return { bytes: stream.bytes, entries };
  } catch (error) {
    if (signal?.aborted === true) throw new SyncLeaseInvalid();
    if (
      error instanceof SyncCapacity ||
      error instanceof SyncQuota ||
      error instanceof SyncReject ||
      error instanceof SyncLeaseInvalid
    )
      throw error;
    return rejectMalformedTar();
  } finally {
    stream?.close();
  }
}

function parseOwned(
  state: OwnedArchiveState,
  signal: AbortSignal | undefined,
  check?: () => void,
  holdMemory?: HoldMemory,
): Promise<ArchiveContents> {
  const source = state.source;
  state.source = undefined;
  return parseSource(source, signal, state.bodyBytes, check, holdMemory);
}

/**
 * Transfers an owned archive without exposing its entries first. Membership in the
 * module-private registry is the ownership decision; object methods and properties are not.
 */
export function transferOwnedArchive(
  reader: ArchiveReader,
  signal?: AbortSignal,
): Promise<ArchiveContents> | undefined {
  const owned = ownedArchives.get(reader);
  if (owned === undefined || owned.exposed) return undefined;
  const retained = owned.retained;
  if (retained !== undefined) {
    owned.retained = undefined;
    return Promise.resolve(retained);
  }
  return parseOwned(owned, signal);
}

/**
 * A reader over entries the node built itself and never changes again. WorkspaceSync takes them
 * as they are instead of copying an archive of any size in one synchronous step.
 */
export function ownedEntriesReader(contents: ArchiveContents): ArchiveReader {
  const reader: ArchiveReader = { read: () => Promise.resolve(contents) };
  ownedArchives.set(reader, {
    bodyBytes: contents.bytes,
    source: undefined,
    retained: contents,
    exposed: false,
  });
  return reader;
}

/** Reads one archive once, buffering the decoded entries for WorkspaceSync. */
export class TarArchiveReader implements ArchiveReader {
  private source: AsyncIterable<Uint8Array> | undefined;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.source = source;
  }

  /** Ownership of the complete body moves to the reader; mutating it afterwards is outside the trusted path. */
  static takingOwnershipOf(body: Uint8Array): TarArchiveReader {
    const source = ownedBodySource(body);
    const reader = new TarArchiveReader(source);
    reader.source = undefined;
    ownedArchives.set(reader, {
      bodyBytes: body.length,
      source,
      retained: undefined,
      exposed: false,
    });
    return reader;
  }

  #parse(
    signal?: AbortSignal,
    check?: () => void,
    holdMemory?: HoldMemory,
  ): Promise<ArchiveContents> {
    const owned = ownedArchives.get(this);
    if (owned !== undefined) return parseOwned(owned, signal, check, holdMemory);
    const source = this.source;
    this.source = undefined;
    return parseSource(source, signal, undefined, check, holdMemory);
  }

  async read(signal?: AbortSignal): Promise<{ bytes: number; entries: ArchiveEntry[] }> {
    const owned = ownedArchives.get(this);
    if (owned !== undefined) owned.exposed = true;
    return await this.#parse(signal);
  }

  /**
   * Parses without exposing entries, allowing WorkspaceSync to take their sole owned references.
   * The parse yields the event loop. An aborted signal ends it at the next yield, and so does
   * `check`, which runs after every yield, by throwing SyncLeaseInvalid.
   * `holdMemory` is asked for the memory of each header before it is decoded, and its first false
   * ends the parse with SyncCapacity. Whoever answers gives the memory back.
   */
  async inspectOwned(
    signal?: AbortSignal,
    check?: () => void,
    holdMemory?: HoldMemory,
  ): Promise<OwnedTarArchiveInspection> {
    const archive = await this.#parse(signal, check, holdMemory);
    const owned = ownedArchives.get(this);
    if (owned !== undefined) owned.retained = archive;
    return {
      bytes: archive.bytes,
      expandedBytes: archive.entries.reduce((total, { size }) => total + size, 0),
    };
  }
}
