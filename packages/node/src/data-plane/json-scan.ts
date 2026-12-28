import { JsonNames } from "./json-names.js";

const quote = 34;
const comma = 44;
const backslash = 92;
const openArray = 91;
const closeArray = 93;
const openObject = 123;
const closeObject = 125;

/** The scope of an array, which holds no names. */
const noNames = -1;

type JsonBounds = { readonly values: number; readonly depth: number };

/**
 * `refused` for a text past the bounds or whose outermost object repeats a name, and
 * `repeatedName` for one in which only a nested object repeats a name.
 */
export type JsonFinding = "refused" | "repeatedName" | "unique";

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

/**
 * Bounds what JSON.parse could build from these bytes, and finds repeated names, in one pass and
 * without building any of it. The work follows the number of bytes, whatever they hold.
 *
 * Each value past the first follows a comma or an opening bracket, so counting those outside
 * strings never counts fewer values than the text holds. Grammar is left to JSON.parse: the
 * finding means nothing for a text that JSON.parse refuses.
 */
export function scanJson(json: Uint8Array, bounds: JsonBounds): JsonFinding {
  return new JsonScanner(json, bounds).run();
}
