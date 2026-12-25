import { MAX_TRANSFER_BYTES } from "@cell/contract";
import { inflateSync } from "node:zlib";

import { reject } from "./write-back-policy.js";

const MAX_PACK_OBJECTS = 1_000_000;
const PACK_HEADER_BYTES = 12;
const OFS_DELTA = 6;
const REF_DELTA = 7;
/** Commit, tree, blob and tag, the types whose stream is the object itself. */
const WHOLE_TYPES = new Set([1, 2, 3, 4]);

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

/** Adds up sizes and refuses as soon as they pass the limit. */
class Budget {
  private total = 0;

  spend(bytes: number): void {
    this.total += bytes;
    if (this.total > MAX_TRANSFER_BYTES) reject("oversized");
  }
}

interface PackEntry {
  readonly type: number;
  readonly size: number;
  /** The base of a delta that names it by object. */
  readonly base: string | undefined;
}

function packEntry(reader: Reader, hashBytes: number): PackEntry {
  const first = reader.byte();
  const type = (first >> 4) & 7;
  const size = first < 128 ? first % 16 : reader.size(first % 16, 16);
  if (type === REF_DELTA) {
    return { type, size, base: Buffer.from(reader.take(hashBytes)).toString("hex") };
  }
  if (type === OFS_DELTA) {
    while (reader.byte() >= 128);
  } else if (!WHOLE_TYPES.has(type)) {
    reject("integrity");
  }
  return { type, size, base: undefined };
}

class Expansion {
  private readonly inflated = new Budget();
  private readonly stored = new Budget();
  private readonly bases = new Budget();
  private readonly baseSizes = new Map<string, number>();

  add(reader: Reader, { type, size, base }: PackEntry): void {
    this.inflated.spend(size);
    const data = reader.inflate(size);
    if (WHOLE_TYPES.has(type)) {
      this.stored.spend(size);
      return;
    }
    const delta = new Reader(data);
    const baseSize = delta.size();
    this.stored.spend(delta.size());
    if (base !== undefined) this.addBase(base, baseSize);
  }

  private addBase(base: string, size: number): void {
    const known = this.baseSizes.get(base);
    if (known === undefined) {
      this.bases.spend(size);
      this.baseSizes.set(base, size);
    } else if (known !== size) {
      reject("integrity");
    }
  }
}

/**
 * Bounds what `git index-pack` can expand a pack to, before Git sees it. Three sums must each stay
 * within the transfer limit: the inflated streams, the objects stored once every delta is applied,
 * and the distinct bases that deltas name by object, which Git copies from the client's own objects
 * to complete a thin pack.
 *
 * A stream is inflated here and must match its header. A delta is not applied here: its own header
 * declares the sizes of its base and its result, and Git allocates and checks exactly those, so a
 * delta that lies fails the import without growing past what was counted.
 */
export function checkPackExpansion(pack: Uint8Array, hashBytes: number): void {
  if (pack.byteLength < PACK_HEADER_BYTES + hashBytes) reject("integrity");
  const count = new DataView(pack.buffer, pack.byteOffset, pack.byteLength).getUint32(8);
  if (count > MAX_PACK_OBJECTS) reject("oversized");
  const reader = new Reader(pack.subarray(0, -hashBytes), PACK_HEADER_BYTES);
  const expansion = new Expansion();
  for (let index = 0; index < count; index += 1) {
    expansion.add(reader, packEntry(reader, hashBytes));
  }
  // Git must find the same objects at the same offsets, up to the checksum.
  if (reader.offset !== pack.byteLength - hashBytes) reject("integrity");
}
