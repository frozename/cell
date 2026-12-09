import type { ArchiveEntry, ArchiveReader } from "./sync.js";

import { decimal, field, header, invalid, octal, pathName, pax, timestamp } from "./tar-fields.js";
import { TarStream } from "./tar-stream.js";

const limit = 536870912;
const metadataLimit = 1048576;

async function body(stream: TarStream, size: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let remaining = size;
  while (remaining > 0) {
    const chunk = await stream.take(Math.min(remaining, 65536));
    if (chunk === undefined) invalid();
    chunks.push(chunk);
    remaining -= chunk.length;
  }
  const padding = (512 - (size % 512)) % 512;
  if (padding > 0) await stream.take(padding);
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  return data;
}

function entryType(block: Uint8Array): "file" | "directory" | "symlink" {
  const kind = block[156];
  if (kind === 0 || kind === 48) return "file";
  if (kind === 53) return "directory";
  if (kind === 50) return "symlink";
  return invalid();
}

function entry(block: Uint8Array, attributes: Map<string, string>, data: Uint8Array): ArchiveEntry {
  const type = entryType(block);
  const prefix = field(block, 345, 155);
  const name = field(block, 0, 100);
  const path = pathName(
    attributes.get("path") ?? (prefix ? `${prefix}/${name}` : name),
    type === "directory",
  );
  const mode = octal(block, 100, 8);
  if (mode > 0o777 || (type !== "file" && data.length !== 0)) invalid();
  const mtime = timestamp(attributes.get("mtime") ?? String(octal(block, 136, 12)));
  const result: ArchiveEntry = { path, type, size: data.length, mtime, mode, data, sparse: false };
  if (type === "symlink") result.link = attributes.get("linkpath") ?? field(block, 157, 100);
  return result;
}

async function finish(stream: TarStream, pending: boolean): Promise<void> {
  if (pending) invalid();
  const second = await stream.take(512);
  if (second === undefined || second.some((byte) => byte !== 0)) invalid();
  await stream.finish();
}

class Parser {
  readonly entries: ArchiveEntry[] = [];
  private readonly seen = new Set<string>();
  private attributes = new Map<string, string>();
  private readonly global = new Map<string, string>();
  private pending = false;
  private expanded = 0;

  private readonly stream: TarStream;

  constructor(stream: TarStream) {
    this.stream = stream;
  }

  async read(): Promise<void> {
    for (;;) {
      const block = await this.stream.take(512);
      if (block === undefined) invalid();
      if (block.every((byte) => byte === 0)) {
        await finish(this.stream, this.pending);
        return;
      }
      await this.record(block);
    }
  }

  private async extension(global: boolean, size: number): Promise<void> {
    if (this.pending || size > metadataLimit) invalid();
    const values = pax(await body(this.stream, size));
    if (global) {
      for (const [key, value] of values) {
        if (value === "") this.global.delete(key);
        else this.global.set(key, value);
      }
    } else {
      this.attributes = values;
      this.pending = true;
    }
  }

  private async record(block: Uint8Array): Promise<void> {
    header(block);
    const rawSize = octal(block, 124, 12);
    if (block[156] === 120 || block[156] === 103) {
      await this.extension(block[156] === 103, rawSize);
      return;
    }
    entryType(block);
    const effective = new Map(this.global);
    for (const [key, value] of this.attributes) {
      if (value === "") effective.delete(key);
      else effective.set(key, value);
    }
    const size = effective.has("size") ? decimal(effective.get("size") ?? "") : rawSize;
    this.expanded += size;
    if (size > limit || this.expanded > limit) invalid();
    const parsed = entry(block, effective, await body(this.stream, size));
    if (this.seen.has(parsed.path)) invalid();
    this.seen.add(parsed.path);
    this.entries.push(parsed);
    this.attributes = new Map();
    this.pending = false;
  }
}

export class TarArchiveReader implements ArchiveReader {
  private readonly source: AsyncIterable<Uint8Array>;

  constructor(source: AsyncIterable<Uint8Array>) {
    this.source = source;
  }

  async read(signal?: AbortSignal): Promise<{ bytes: number; entries: ArchiveEntry[] }> {
    const stream = new TarStream(this.source, signal);
    const parser = new Parser(stream);
    await parser.read();
    return { bytes: stream.bytes, entries: parser.entries };
  }
}
