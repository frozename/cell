import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { KeyedMap } from "@cell/contract/untrusted";
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";

import type { WriteBackBudget } from "./write-back-budget.js";

import { reject } from "./write-back-rejection.js";

/**
 * Git walks a chain to its base for every object it reads, so depth multiplies the cost of a pack.
 * Git writes 50 by default. The 4095 it can be configured to write would still cost minutes.
 */
const MAX_DELTA_DEPTH = 250;
const PACK_HEADER_BYTES = 12;
const PACK_COUNT_OFFSET = 8;
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** The types whose stream is the object itself. */
const WHOLE_TYPES = { commit: 1, tree: 2, blob: 3, tag: 4 } as const;
const WHOLE_TYPE_NUMBERS = new Set<number>(Object.values(WHOLE_TYPES));

/** Reads fields in order and refuses to run past the end. */
class Reader {
  private readonly bytes: Uint8Array;
  offset: number;

  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes;
    this.offset = offset;
  }

  byte(): number {
    const value = this.bytes[this.offset] ?? reject("integrity");
    this.offset += 1;
    return value;
  }

  take(length: number): Uint8Array {
    const taken = this.bytes.subarray(this.offset, this.offset + length);
    if (taken.byteLength !== length) reject("integrity");
    this.offset += length;
    return taken;
  }

  /**
   * Reads the rest of a little-endian base-128 number whose last byte has the high bit clear. It
   * stops at the limit, well before the width at which Git's own reader would drop high bits.
   */
  size(value = 0, scale = 1): number {
    let total = value;
    for (let unit = scale; ; unit *= 128) {
      const byte = this.byte();
      total += (byte % 128) * unit;
      if (total > MAX_TRANSFER_BYTES) reject("oversized");
      if (byte < 128) return total;
      if (unit > MAX_TRANSFER_BYTES) reject("integrity");
    }
  }

  /** Reads how far back a delta's base starts. Git adds one per continued byte. */
  distance(): number {
    let byte = this.byte();
    let total = byte % 128;
    while (byte >= 128) {
      if (total > this.offset) reject("integrity");
      byte = this.byte();
      total = (total + 1) * 128 + (byte % 128);
    }
    return total;
  }

  /** Inflates the stream at the offset, which must hold exactly `size` bytes, and moves past it. */
  inflate(size: number): Uint8Array {
    const { data, consumed } = inflateExactly(this.bytes.subarray(this.offset), size);
    this.offset += consumed;
    return data;
  }
}

interface Inflated {
  readonly buffer: Uint8Array;
  readonly engine: { readonly bytesWritten: number };
}

/** The shape zlib returns under `info`, which its type declarations leave out. */
function isInflated(value: unknown): value is Inflated {
  return typeof value === "object" && value !== null && "buffer" in value && "engine" in value;
}

function inflateStream(input: Uint8Array, size: number): unknown {
  try {
    // Output stops at the declared size, so a stream that holds more fails instead of growing. One
    // spare byte lets an honest stream end within its first chunk, without a second copy.
    return inflateSync(input, {
      info: true,
      maxOutputLength: Math.max(size, 1),
      chunkSize: Math.max(size + 1, 64),
    });
  } catch {
    return reject("integrity");
  }
}

function inflateExactly(input: Uint8Array, size: number): { data: Uint8Array; consumed: number } {
  const inflated = inflateStream(input, size);
  if (!isInflated(inflated)) throw new TypeError("zlib did not report the bytes it consumed");
  if (inflated.buffer.byteLength !== size) reject("integrity");
  return { data: inflated.buffer, consumed: inflated.engine.bytesWritten };
}

interface PackEntry {
  readonly type: number;
  readonly size: number;
  /** The base of a delta, by its offset in the pack or by its object name. */
  readonly base: number | string | undefined;
}

function packEntry(reader: Reader, hashBytes: number): PackEntry {
  const start = reader.offset;
  const first = reader.byte();
  const type = (first >> 4) & 7;
  const size = first < 128 ? first % 16 : reader.size(first % 16, 16);
  if (type === REF_DELTA) {
    return { type, size, base: Buffer.from(reader.take(hashBytes)).toString("hex") };
  }
  if (type === OFS_DELTA) return { type, size, base: start - reader.distance() };
  if (!WHOLE_TYPE_NUMBERS.has(type)) reject("integrity");
  return { type, size, base: undefined };
}

class Expansion {
  readonly baseSizes = new KeyedMap<string, number>();
  private readonly budget: WriteBackBudget;
  /** Where every entry so far starts, in order, and its delta depth. */
  private readonly offsets: Uint32Array;
  private readonly depths: Uint8Array;
  private entries = 0;

  constructor(count: number, budget: WriteBackBudget) {
    this.budget = budget;
    this.offsets = new Uint32Array(count);
    this.depths = new Uint8Array(count);
  }

  add(reader: Reader, hashBytes: number): void {
    const start = reader.offset;
    const { size, base } = packEntry(reader, hashBytes);
    this.budget.spend("inflatedBytes", size);
    const data = reader.inflate(size);
    if (base === undefined) {
      this.budget.spend("expandedBytes", size);
      this.record(start, 0);
      return;
    }
    const delta = new Reader(data);
    const baseSize = delta.size();
    this.budget.spend("expandedBytes", delta.size());
    this.record(start, this.deltaDepth(base, baseSize));
  }

  private record(offset: number, depth: number): void {
    this.offsets[this.entries] = offset;
    this.depths[this.entries] = depth;
    this.entries += 1;
  }

  /** The depth of the entry that starts at the offset. */
  private depthAt(offset: number): number {
    let low = 0;
    let high = this.entries;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((this.offsets[middle] ?? 0) < offset) low = middle + 1;
      else high = middle;
    }
    if (low === this.entries || this.offsets[low] !== offset) reject("integrity");
    return this.depths[low] ?? 0;
  }

  private deltaDepth(base: number | string, baseSize: number): number {
    if (typeof base === "string") {
      if ((this.baseSizes.get(base) ?? baseSize) !== baseSize) reject("integrity");
      this.baseSizes.set(base, baseSize);
      return 1;
    }
    const depth = this.depthAt(base) + 1;
    if (depth > MAX_DELTA_DEPTH) reject("oversized");
    return depth;
  }
}

/**
 * Bounds what `git index-pack` can expand a pack to, before Git sees it. The inflated streams, and
 * the objects stored once every delta is applied, must each add up to no more than the transfer
 * limit, and no chain of deltas may be deeper than the depth limit.
 *
 * A stream is inflated here and must match its header. A delta is not applied here: its own header
 * declares the sizes of its base and its result, and Git allocates and checks exactly those, so a
 * delta that lies fails the import without growing past what was counted.
 *
 * Returns every base that a delta names by object, with the size the deltas declare for it. The
 * depth limit holds only if none of them is itself in the pack: see `PackCompletion`.
 */
export function checkPackExpansion(
  pack: Uint8Array,
  hashBytes: number,
  budget: WriteBackBudget,
): ReadonlyMap<string, number> {
  if (pack.byteLength < PACK_HEADER_BYTES + hashBytes) reject("integrity");
  const count = packCount(pack).getUint32(0);
  budget.spend("packObjects", count);
  const reader = new Reader(pack.subarray(0, -hashBytes), PACK_HEADER_BYTES);
  const expansion = new Expansion(count, budget);
  for (let index = 0; index < count; index += 1) expansion.add(reader, hashBytes);
  // Git must find the same objects at the same offsets, up to the checksum.
  if (reader.offset !== pack.byteLength - hashBytes) reject("integrity");
  return expansion.baseSizes;
}

function packCount(pack: Uint8Array): DataView {
  return new DataView(pack.buffer, pack.byteOffset + PACK_COUNT_OFFSET, 4);
}

function packChecksum(pack: Uint8Array, hashBytes: number): Buffer {
  return createHash(hashBytes === 20 ? "sha1" : "sha256")
    .update(pack.subarray(0, -hashBytes))
    .digest();
}

export function checkPackChecksum(pack: Uint8Array, hashBytes: number): void {
  if (!packChecksum(pack, hashBytes).equals(pack.subarray(-hashBytes))) reject("integrity");
}

function entryHeader(type: keyof typeof WHOLE_TYPES, size: number): Uint8Array {
  const header = [(WHOLE_TYPES[type] << 4) | (size % 16)];
  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    header.push((header.pop() ?? 0) | 0x80, rest % 128);
  }
  return Uint8Array.from(header);
}

/** More than an entry of the given size can take, even if it does not compress. */
function entryBound(size: number): number {
  return size + Math.ceil(size / 8) + 64;
}

/**
 * Appends to a thin pack the bases it lacks, in place of `index-pack --fix-thin`. That option looks
 * for a base in the pack first, so deltas that name each other's results could chain without limit.
 * With each base appended, a pack that also holds one has two copies of it, and `--strict` refuses
 * a pack that holds an object twice.
 *
 * Each base is written straight into one buffer, so no second copy of them is ever held.
 */
export class PackCompletion {
  private readonly buffer: Uint8Array;
  private readonly hashBytes: number;
  private end: number;

  constructor(pack: Uint8Array, hashBytes: number, bases: readonly { readonly size: number }[]) {
    this.hashBytes = hashBytes;
    this.end = pack.byteLength - hashBytes;
    const room = bases.reduce((total, { size }) => total + entryBound(size), 0);
    this.buffer = new Uint8Array(pack.byteLength + room);
    this.buffer.set(pack.subarray(0, this.end));
    const count = packCount(this.buffer);
    count.setUint32(0, count.getUint32(0) + bases.length);
  }

  append(type: keyof typeof WHOLE_TYPES, data: Uint8Array): void {
    this.write(entryHeader(type, data.byteLength));
    // One chunk that fits the whole stream spares zlib from joining a second copy of it.
    this.write(deflateSync(data, { level: 1, chunkSize: entryBound(data.byteLength) }));
  }

  finish(): Uint8Array {
    const completed = this.buffer.subarray(0, this.end + this.hashBytes);
    completed.set(packChecksum(completed, this.hashBytes), this.end);
    return completed;
  }

  private write(bytes: Uint8Array): void {
    this.buffer.set(bytes, this.end);
    this.end += bytes.byteLength;
  }
}
