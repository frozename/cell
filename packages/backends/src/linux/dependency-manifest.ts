import { Buffer } from "node:buffer";

import { decodeTreeUsage, type TreeUsage } from "./dependency-caps.js";

export type ManifestEntry = readonly [string, "d" | "f" | "l", number, number, string];

/** Holds the usage a publish recorded beside the manifest. */
export const usageFile = "usage.json";

export interface TreeBounds {
  /** UTF-8 bytes of all entry paths together. */
  readonly pathBytes: number;
  readonly manifestBytes: number;
}

/**
 * Bounds of every tree, whatever caps are configured, because the helper holds a tree's entries in
 * memory. Installed trees average about 100 path bytes and 175 manifest bytes an entry, so a tree
 * at the limit of 1,000,000 entries fits, and one of 300,000 uses under a quarter of either bound.
 */
export const treeBounds: TreeBounds = {
  pathBytes: 128 * 1024 * 1024,
  manifestBytes: 256 * 1024 * 1024,
};

const chunkCharacters = 64 * 1024;
/** The brackets and the newline, less the comma the first entry does not have. */
export const emptyManifestBytes = 2;

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** What a path adds to the manifest: itself, its entry's bracket and the comma before the entry. */
export function manifestPathBytes(path: string): number {
  return serializedBytes(path) + 2;
}

/** What the fields after the path add to the manifest. */
export function manifestFieldBytes([, ...fields]: ManifestEntry): number {
  return serializedBytes(fields);
}

/** Surrogates sort above every other code unit, as their code points do in UTF-8. */
function codeUnitRank(unit: number): number {
  return unit >= 0xd800 && unit <= 0xdfff ? unit + 0x10000 : unit;
}

/** UTF-8 byte order, without encoding either path. */
function comparePaths(left: string, right: string): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a !== b) return codeUnitRank(a) - codeUnitRank(b);
  }
  return left.length - right.length;
}

/** Sorts the entries in place and yields the manifest in pieces, so it is never held whole. */
export function* manifestChunks(entries: ManifestEntry[]): Generator<Buffer> {
  entries.sort(([left], [right]) => comparePaths(left, right));
  let pending = "[";
  let separator = "";
  for (const entry of entries) {
    pending += separator + JSON.stringify(entry);
    separator = ",";
    if (pending.length < chunkCharacters) continue;
    yield Buffer.from(pending);
    pending = "";
  }
  yield Buffer.from(`${pending}]\n`);
}

export function usageRecord({ bytes, inodes }: TreeUsage): Buffer {
  return Buffer.from(`${JSON.stringify({ bytes, inodes })}\n`);
}

const open = '[["';
const between = '],["';
const close = "]]\n";
/** Above the longest entry a manifest can hold for a path the kernel resolves. */
const entryCharacters = 1024 * 1024;

/**
 * Reads the usage of a tree published before usage was recorded, from its manifest, one entry at a
 * time. A quote inside a JSON string is always escaped, so `],["` only ever separates two entries.
 */
export class ManifestUsageReader {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private pending = "";
  private opened = false;
  private bytes = 0;
  private inodes = 0;

  add(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    this.pending += this.decoder.decode(chunk, { stream: true });
    if (!this.opened) {
      if (this.pending.length < open.length) return;
      if (!this.pending.startsWith(open)) throw new Error("Invalid dependency manifest");
      this.pending = this.pending.slice(open.length);
      this.opened = true;
    }
    const entries = this.pending.split(between);
    this.pending = entries.pop() ?? "";
    for (const entry of entries) this.count(entry);
    if (this.pending.length > entryCharacters) throw new Error("Invalid dependency manifest");
  }

  /** The files' and the manifest's bytes, as a publish records them. */
  usage(): TreeUsage {
    this.pending += this.decoder.decode();
    if (!this.opened || !this.pending.endsWith(close))
      throw new Error("Invalid dependency manifest");
    this.count(this.pending.slice(0, -close.length));
    return decodeTreeUsage({ bytes: this.bytes, inodes: this.inodes });
  }

  private count(fields: string): void {
    const entry: unknown = JSON.parse(`["${fields}]`);
    if (!Array.isArray(entry)) throw new Error("Invalid dependency manifest");
    const [, type, , size] = entry as unknown[];
    const { bytes } = decodeTreeUsage({ bytes: size, inodes: 1 });
    if (type === "f") this.bytes += bytes;
    this.inodes += 1;
  }
}
