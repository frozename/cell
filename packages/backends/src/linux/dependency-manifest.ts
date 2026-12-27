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

const quote = 0x22;
const backslash = 0x5c;
const comma = 0x2c;
const openBracket = 0x5b;
const closeBracket = 0x5d;
const openBrace = 0x7b;
const closeBrace = 0x7d;

function isSpace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

function invalidManifest(): Error {
  return new Error("Invalid dependency manifest");
}

/**
 * Reads the usage of a tree published before usage was recorded, from its manifest, holding one
 * entry at a time. It accepts what JSON.parse of the whole manifest accepts: a comma ends an entry
 * only outside every string and nested value, so a path or link target may hold any text, and
 * JSON.parse checks each entry.
 */
export class ManifestUsageReader {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  /** The start of the current entry, from earlier chunks. */
  private pending = "";
  /** Open arrays and objects, the manifest's own array included. */
  private depth = 0;
  private opened = false;
  private quoted = false;
  private escaped = false;
  private bytes = 0;
  private inodes = 0;

  add(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    const text = this.decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const entry = this.opened;
      if (!this.delimits(text.charCodeAt(index))) continue;
      if (entry) this.count(this.pending + text.slice(start, index));
      this.pending = "";
      start = index + 1;
    }
    this.pending += text.slice(start);
  }

  /** The files' and the manifest's bytes, as a publish records them. */
  usage(): TreeUsage {
    this.decoder.decode();
    if (!this.opened || this.depth !== 0) throw invalidManifest();
    return decodeTreeUsage({ bytes: this.bytes, inodes: this.inodes });
  }

  /** Whether the character is a comma or a bracket of the manifest's own array. */
  private delimits(code: number): boolean {
    if (this.quoted) return this.readQuoted(code);
    return this.depth === 0 ? this.readOutside(code) : this.readValue(code);
  }

  private readQuoted(code: number): false {
    if (this.escaped) this.escaped = false;
    else if (code === backslash) this.escaped = true;
    else if (code === quote) this.quoted = false;
    return false;
  }

  /** Only space surrounds the manifest's array. */
  private readOutside(code: number): boolean {
    if (isSpace(code)) return false;
    if (code !== openBracket || this.opened) throw invalidManifest();
    this.opened = true;
    this.depth = 1;
    return true;
  }

  private readValue(code: number): boolean {
    switch (code) {
      case quote:
        this.quoted = true;
        return false;
      case comma:
        return this.depth === 1;
      case openBracket:
      case openBrace:
        this.depth += 1;
        return false;
      case closeBracket:
      case closeBrace:
        this.depth -= 1;
        if (this.depth === 0 && code === closeBrace) throw invalidManifest();
        return this.depth === 0;
      default:
        return false;
    }
  }

  private count(text: string): void {
    // An array without entries ends once, with nothing but space before the bracket.
    if (this.depth === 0 && this.inodes === 0 && /^[ \t\n\r]*$/u.test(text)) return;
    const entry: unknown = JSON.parse(text);
    if (!Array.isArray(entry)) throw invalidManifest();
    const [, type, , size] = entry as unknown[];
    if (typeof type !== "string") throw invalidManifest();
    const { bytes } = decodeTreeUsage({ bytes: size, inodes: 1 });
    if (type === "f") this.bytes += bytes;
    this.inodes += 1;
  }
}
