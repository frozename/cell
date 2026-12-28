import type { JsonFinding } from "@cell/contract/untrusted";

// The scan the JSON reader is compared with. It finds repeated names and counts values, and leaves
// grammar and values to JSON.parse.

const quote = 34;
const backslash = 92;
const letterU = 117;
const controlEscapes: ReadonlyMap<number, number> = new Map([
  [98, 8],
  [102, 12],
  [110, 10],
  [114, 13],
  [116, 9],
]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const hashStart = 0x2545f491;
const hashFactor = 0x9e3779b1;

function mix(hash: number, byte: number): number {
  const product = Math.imul(hash ^ byte, hashFactor);
  return product ^ (product >>> 15);
}

/** Mixes in the bytes UTF-8 has for this code point; a lone surrogate counts as three bytes. */
function mixCodePoint(hash: number, code: number): number {
  if (code < 0x80) return mix(hash, code);
  if (code < 0x800) return mix(mix(hash, 0xc0 | (code >> 6)), 0x80 | (code & 63));
  const last = 0x80 | (code & 63);
  const middle = 0x80 | ((code >> 6) & 63);
  if (code < 0x10000) return mix(mix(mix(hash, 0xe0 | (code >> 12)), middle), last);
  const second = 0x80 | ((code >> 12) & 63);
  return mix(mix(mix(mix(hash, 0xf0 | (code >> 18)), second), middle), last);
}

function hexUnit(json: Uint8Array, start: number): number {
  let unit = 0;
  for (let index = start; index < start + 4; index++) {
    const byte = json[index] ?? 0;
    unit = (unit << 4) | (byte <= 57 ? byte & 15 : (byte & 15) + 9);
  }
  return unit;
}

/** The code point of the escape at `index`, taking a surrogate pair together. */
function escaped(json: Uint8Array, index: number): number {
  const letter = json[index + 1] ?? 0;
  if (letter !== letterU) return controlEscapes.get(letter) ?? letter;
  const unit = hexUnit(json, index + 2);
  if (unit >> 10 !== 0x36 || json[index + 6] !== backslash || json[index + 7] !== letterU)
    return unit;
  const low = hexUnit(json, index + 8);
  return low >> 10 === 0x37 ? 0x10000 + ((unit & 0x3ff) << 10) + (low & 0x3ff) : unit;
}

function escapeLength(json: Uint8Array, index: number, code: number): number {
  if (json[index + 1] !== letterU) return 2;
  return code < 0x10000 ? 6 : 12;
}

const initialNames = 32;

function grown(values: Int32Array): Int32Array<ArrayBuffer> {
  const next = new Int32Array(values.length * 2);
  next.set(values);
  return next;
}

/**
 * The names of the objects that are open in a JSON text, held by their place in its bytes. Two
 * names are the same if JSON.parse gives the same string for both, however they are spelled.
 */
class JsonNames {
  /** Names held. The ones of an object are those added since it began. */
  count = 0;
  /** Whether the last name was already held for its object. */
  repeated = false;
  private readonly json: Uint8Array;
  private hash = 0;
  private hashes = new Int32Array(initialNames);
  private starts = new Int32Array(initialNames);
  private ends = new Int32Array(initialNames);
  // Open addressing at most half full. Names leave in the reverse of the order they came in, so
  // an emptied place never separates another name from the start of its search.
  private places = new Int32Array(initialNames);
  private table = new Int32Array(2 * initialNames);

  constructor(json: Uint8Array) {
    this.json = json;
  }

  /**
   * Adds the name whose contents begin at `start` to the object whose names begin at `first`,
   * unless it is there already. Returns the index of its closing quote.
   */
  add(start: number, first: number): number {
    const end = this.read(start);
    const place = this.search(start, end, first);
    this.repeated = place === undefined;
    if (place === undefined) return end;
    this.hashes[this.count] = this.hash;
    this.starts[this.count] = start;
    this.ends[this.count] = end;
    this.places[this.count] = place;
    this.table[place] = ++this.count;
    if (this.count === this.places.length) this.grow();
    return end;
  }

  /** Lets go of every name past the first `count`. */
  truncate(count: number): void {
    while (this.count > count) this.table[this.places[--this.count] ?? 0] = 0;
  }

  /** Hashes a name as JSON.parse would decode it; returns the index of its closing quote. */
  private read(start: number): number {
    const { json } = this;
    let hash = hashStart;
    let index = start;
    while (index < json.length) {
      const byte = json[index] ?? 0;
      if (byte === quote) break;
      if (byte === backslash) {
        const code = escaped(json, index);
        hash = mixCodePoint(hash, code);
        index += escapeLength(json, index, code);
      } else {
        hash = mix(hash, byte);
        index++;
      }
    }
    this.hash = hash;
    return index;
  }

  /** The free place for the hashed name, or undefined if its object already holds that name. */
  private search(start: number, end: number, first: number): number | undefined {
    const mask = this.table.length - 1;
    let place = this.hash & mask;
    for (let held = this.table[place] ?? 0; held !== 0; held = this.table[place] ?? 0) {
      const name = held - 1;
      if (name >= first && this.hashes[name] === this.hash && this.equal(name, start, end))
        return undefined;
      place = (place + 1) & mask;
    }
    return place;
  }

  /** Decodes both names, which only happens when their hashes are equal. */
  private equal(name: number, start: number, end: number): boolean {
    return this.text(this.starts[name] ?? 0, this.ends[name] ?? 0) === this.text(start, end);
  }

  private text(start: number, end: number): unknown {
    return JSON.parse(utf8.decode(this.json.subarray(start - 1, end + 1)));
  }

  private grow(): void {
    this.hashes = grown(this.hashes);
    this.starts = grown(this.starts);
    this.ends = grown(this.ends);
    this.places = grown(this.places);
    this.table = new Int32Array(2 * this.places.length);
    const mask = this.table.length - 1;
    for (let name = 0; name < this.count; name++) {
      let place = (this.hashes[name] ?? 0) & mask;
      while (this.table[place] !== 0) place = (place + 1) & mask;
      this.places[name] = place;
      this.table[place] = name + 1;
    }
  }
}

const comma = 44;
const openArray = 91;
const closeArray = 93;
const openObject = 123;
const closeObject = 125;

/** The scope of an array, which holds no names. */
const noNames = -1;

type JsonBounds = { readonly values: number; readonly depth: number };

function closingQuote(json: Uint8Array, start: number): number {
  let index = start;
  while (index < json.length && json[index] !== quote) index += json[index] === backslash ? 2 : 1;
  return index;
}

class JsonScanner {
  private readonly json: Uint8Array;
  private readonly bounds: JsonBounds;
  private readonly names: JsonNames;
  /** For each open object, how many names were held when it began. */
  private readonly scopes: number[] = [];
  private scope = noNames;
  private nameNext = false;
  private values = 1;
  private repeatedOutside = false;
  private repeatedInside = false;

  constructor(json: Uint8Array, bounds: JsonBounds) {
    this.json = json;
    this.bounds = bounds;
    this.names = new JsonNames(json);
  }

  run(): JsonFinding {
    const { json } = this;
    for (let index = 0; index < json.length; index++) {
      const byte = json[index] ?? 0;
      if (byte === quote) index = this.string(index + 1);
      else if (!this.structure(byte)) return "refused";
    }
    if (this.repeatedOutside) return "refused";
    return this.repeatedInside ? "repeatedName" : "unique";
  }

  /** Returns false once the text is past its bounds. */
  private structure(byte: number): boolean {
    switch (byte) {
      case openArray:
        return this.open(noNames);
      case openObject:
        return this.open(this.names.count);
      case closeArray:
      case closeObject:
        this.close();
        return true;
      case comma:
        this.nameNext = this.scope !== noNames;
        return ++this.values <= this.bounds.values;
      default:
        return true;
    }
  }

  private open(scope: number): boolean {
    this.scopes.push(scope);
    this.scope = scope;
    this.nameNext = scope !== noNames;
    return ++this.values <= this.bounds.values && this.scopes.length <= this.bounds.depth;
  }

  private close(): void {
    if (this.scope !== noNames) this.names.truncate(this.scope);
    this.scopes.pop();
    this.scope = this.scopes.at(-1) ?? noNames;
    this.nameNext = false;
  }

  /** Reads the string whose contents begin at `start`; returns the index of its closing quote. */
  private string(start: number): number {
    const outside = this.scopes.length === 1;
    // One repeated name decides for all nested objects, so no further one is compared.
    if (!this.nameNext || (outside ? this.repeatedOutside : this.repeatedInside))
      return closingQuote(this.json, start);
    this.nameNext = false;
    const end = this.names.add(start, this.scope);
    if (!this.names.repeated) return end;
    if (outside) this.repeatedOutside = true;
    else this.repeatedInside = true;
    return end;
  }
}

/** The finding for a text that JSON.parse accepts. It means nothing for any other text. */
export function scanJson(json: Uint8Array, bounds: JsonBounds): JsonFinding {
  return new JsonScanner(json, bounds).run();
}
