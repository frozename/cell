import { type BytesToText, JsonString } from "./json-string.js";
import { chunkUnits, processHash, type TextHash } from "./keyed-hash.js";
import { KeyedMap, type KeyRules } from "./keyed-map.js";

/** The property that stands for every name a reader was not told of. No schema accepts it. */
export const unknownName = "\0unknown";

const initialNames = 32;
const knownGroups = 64;

/**
 * `refused` for a text that is not JSON, is past its limits or repeats a name in its outermost
 * object, and `repeatedName` for one in which only a nested object repeats a name.
 */
export type JsonFinding = "refused" | "repeatedName" | "unique";

export interface JsonReaderOptions {
  /**
   * `build` gives the whole value. `check` gives only the outermost object, with null for every
   * property but the `texts`, or null for a value of any other kind.
   */
  readonly mode: "build" | "check";
  /** The most values the text may hold, counted as one and one more for each `[`, `{` and `,`. */
  readonly values: number;
  /** The most arrays and objects that may be open at once. */
  readonly depth: number;
  /**
   * The property names that are kept; every other one becomes `unknownName`. The lists of names
   * must stay as they are, because readers that are given the same ones prepare them once.
   */
  readonly names: readonly string[];
  /** Names whose objects, in a plain object, are given as JsonEntries with all their names. */
  readonly maps?: readonly string[];
  /** Names of the outermost object whose strings are given in `check` mode. */
  readonly texts?: readonly string[];
  /**
   * The most bytes each of the `texts` may take between its quotes in `check` mode, unlimited if
   * absent. A longer one is refused in the step that passes the limit.
   */
  readonly textBytes?: number;
  /** The most bytes a number may take, unlimited if absent. It is refused as such a text is. */
  readonly numberBytes?: number;
  readonly toText: BytesToText;
}

/** The members of an object whose names are data. JSON text by itself never gives one. */
export class JsonEntries implements Iterable<[string, unknown]> {
  readonly #members: KeyedMap<string, unknown>;

  /** The members are not copied. A name that a text repeats has its first place and last value. */
  constructor(members: KeyedMap<string, unknown>) {
    this.#members = members;
  }

  get size(): number {
    return this.#members.size;
  }

  [Symbol.iterator](): Iterator<[string, unknown]> {
    return this.#members.entries();
  }
}

interface KnownName {
  readonly name: string;
  /** Its place in the lists, counted from 1. */
  readonly index: number;
  /** Whether each unit of the name is also the one byte a text spells it with. */
  readonly plain: boolean;
  readonly hash: number;
  readonly map: boolean;
  readonly text: boolean;
}

/** The names in groups, by the low bits of their hashes. */
type KnownNames = readonly (readonly KnownName[])[];

/** An open array or object. */
interface Frame {
  readonly isObject: boolean;
  /** How many names were held when it began. */
  readonly firstName: number;
  /** What its members go into, unless nothing is built. */
  readonly target: unknown[] | Record<string, unknown> | KeyedMap<string, unknown> | undefined;
  /** The name of the member being read. */
  name: string;
  /** What the reader was told of it. Unknown for every name of a map. */
  known: KnownName | undefined;
  /** The hash of the name, if the members go into a map. */
  hash: number;
}

function grown(values: Int32Array): Int32Array<ArrayBuffer> {
  const next = new Int32Array(values.length * 2);
  next.set(values);
  return next;
}

/** The names of the open objects, by their place in the bytes, so that none becomes a string. */
class OpenNames {
  count = 0;
  private hashes = new Int32Array(initialNames);
  private starts = new Int32Array(initialNames);
  // Open addressing at most half full. Names leave in the reverse of the order they came in, so
  // an emptied place never separates another name from the start of its search.
  private places = new Int32Array(initialNames);
  private table = new Int32Array(2 * initialNames);
  // The search at hand.
  private hash = 0;
  private first = 0;
  private place = 0;

  /** Begins a search for the names of the object whose names begin at `first`. */
  find(hash: number, first: number): void {
    this.hash = hash;
    this.first = first;
    this.place = hash & (this.table.length - 1);
  }

  /** Where the next name with the hash begins in the bytes, or undefined past the last one. */
  next(): number | undefined {
    for (let held = this.table[this.place] ?? 0; held !== 0; held = this.table[this.place] ?? 0) {
      const name = held - 1;
      this.place = (this.place + 1) & (this.table.length - 1);
      if (name >= this.first && this.hashes[name] === this.hash) return this.starts[name];
    }
    return undefined;
  }

  /** Adds the name that was searched for, once `next` has found no more. */
  add(start: number): void {
    this.hashes[this.count] = this.hash;
    this.starts[this.count] = start;
    this.places[this.count] = this.place;
    this.table[this.place] = ++this.count;
    if (this.count === this.places.length) this.grow();
  }

  /** Lets go of every name past the first `count`. */
  truncate(count: number): void {
    while (this.count > count) this.table[this.places[--this.count] ?? 0] = 0;
  }

  private grow(): void {
    this.hashes = grown(this.hashes);
    this.starts = grown(this.starts);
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

/** Gives the hash a name was read with, so that a long one is not hashed again as a whole. */
class ReadHash implements KeyRules {
  last = 0;
  readonly hash = (): number => this.last;
  readonly equal = (left: string, right: string): boolean => left === right;
}

type NumberState =
  "minus" | "zero" | "whole" | "point" | "fraction" | "exponent" | "sign" | "power";
type NumberByte = "zero" | "digit" | "point" | "exponent" | "sign";

/** What each byte of a number leads to. A state without a way for a byte ends before it. */
const numberSteps: Record<NumberState, Partial<Record<NumberByte, NumberState>>> = {
  minus: { zero: "zero", digit: "whole" },
  zero: { point: "point", exponent: "exponent" },
  whole: { zero: "whole", digit: "whole", point: "point", exponent: "exponent" },
  point: { zero: "fraction", digit: "fraction" },
  fraction: { zero: "fraction", digit: "fraction", exponent: "exponent" },
  exponent: { zero: "power", digit: "power", sign: "sign" },
  sign: { zero: "power", digit: "power" },
  power: { zero: "power", digit: "power" },
};

const numberEnds: ReadonlySet<NumberState> = new Set(["zero", "whole", "fraction", "power"]);

/** Whole numbers of this many digits are exact at each step of adding one digit. */
const exactDigits = 15;

function isDigit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function numberByte(byte: number): NumberByte | undefined {
  if (byte === 48) return "zero";
  if (isDigit(byte)) return "digit";
  if (byte === 46) return "point";
  if (byte === 69 || byte === 101) return "exponent";
  return byte === 43 || byte === 45 ? "sign" : undefined;
}

const literals = [
  { text: "true", value: true },
  { text: "false", value: false },
  { text: "null", value: null },
] as const;

/** ASCII without what JSON must escape. */
const plainName = /^[ !#-[\]-~]*$/;

type Token = "none" | "name" | "string" | "number" | "literal" | "comparison";
type Expected =
  "value" | "valueOrClose" | "name" | "nameOrClose" | "colon" | "commaOrClose" | "end";

/**
 * Reads JSON from outside in steps, with bounded work for each byte. It accepts what JSON.parse
 * accepts of the same bytes as UTF-8 with no byte order mark, within the limits. A name in the
 * text never becomes a property name: it selects one of the caller's constants or `unknownName`.
 */
export class JsonReader {
  private readonly options: JsonReaderOptions;
  // Out of reach of a log, because they hold hashes or text.
  readonly #json: Uint8Array;
  readonly #known: KnownNames;
  readonly #names: OpenNames;
  readonly #string: JsonString;
  readonly #readHash = new ReadHash();
  readonly #frames: Frame[] = [];
  #frame: Frame | undefined;
  /**
   * The known name that last came after each other one, and at 0 after none. The objects of a list
   * mostly have the same names in the same order, and a name that is guessed needs no decoding or
   * hashing.
   */
  readonly #followers: (KnownName | undefined)[] = [];
  /** The text of the earlier name in a comparison, once it is decoded. */
  #earlier: string | undefined;
  #root: unknown;
  private at = 0;
  /** How many bytes the step at hand may still read. */
  private budget = 0;
  private values = 1;
  private expected: Expected = "value";
  private token: Token = "none";
  /** Where the token being read began. */
  private start = 0;
  private numberState: NumberState = "zero";
  private literal: (typeof literals)[number] = literals[2];
  private repeated = false;
  private result: JsonFinding | undefined;

  /** The bytes must stay as they are until the last step. `hasher` is for the tests here. */
  constructor(json: Uint8Array, options: JsonReaderOptions, hasher?: TextHash) {
    this.#json = json;
    this.options = options;
    this.#known = hasher === undefined ? preparedNames(options) : knownNames(options, hasher);
    this.#names = new OpenNames();
    this.#string = new JsonString(options.toText, hasher ?? processHash());
  }

  /**
   * Reads at most `maxBytes`, where the bytes of names that are compared count again. Gives the
   * finding once it is known, else undefined. Turning a whole token into its value, closing an
   * object and growing a table are each done at once, with work in proportion to their size.
   * The search for a name also passes the same name in each object around its own, which is not
   * counted, so the limit on depth is meant to be small.
   */
  step(maxBytes: number): JsonFinding | undefined {
    if (!(maxBytes >= 1)) throw new RangeError("A step reads at least one byte");
    this.budget = Math.floor(maxBytes);
    while (this.result === undefined && this.budget > 0 && this.at < this.#json.length) {
      const from = this.at;
      if (!this.advance(Math.min(this.#json.length, from + this.budget))) this.result = "refused";
      this.budget -= this.at - from;
    }
    // A comparison that is still open changes nothing: a text that ends with a name is refused.
    if (this.result === undefined && this.at === this.#json.length) this.result = this.end();
    return this.result;
  }

  /** The value of a text that was read to its end and not refused. */
  get value(): unknown {
    if (this.result === undefined || this.result === "refused")
      throw new TypeError("The JSON text has no value");
    return this.#root;
  }

  private end(): JsonFinding {
    if (this.token === "number" && !this.endNumber()) return "refused";
    if (this.expected !== "end") return "refused";
    return this.repeated ? "repeatedName" : "unique";
  }

  /** Reads some of the token at hand or the next one. Returns false for a text to refuse. */
  private advance(limit: number): boolean {
    switch (this.token) {
      case "none":
        return this.between(this.#json[this.at] ?? 0, limit);
      case "name":
      case "string":
        return this.readString(limit);
      case "number":
        return this.readNumber(limit);
      case "literal":
        return this.readLiteral(limit);
      case "comparison":
        return this.compareNames();
    }
  }

  private between(byte: number, limit: number): boolean {
    switch (byte) {
      case 9:
      case 10:
      case 13:
      case 32:
        this.at++;
        return true;
      case 34:
        return this.beginString(limit);
      case 91:
        return this.open(false);
      case 123:
        return this.open(true);
      case 93:
        return this.close(false);
      case 125:
        return this.close(true);
      case 44:
        return this.comma();
      case 58:
        this.at++;
        if (this.expected !== "colon") return false;
        this.expected = "value";
        return true;
      default:
        return this.beginPlain(byte);
    }
  }

  private get takesValue(): boolean {
    return this.expected === "value" || this.expected === "valueOrClose";
  }

  private open(isObject: boolean): boolean {
    if (!this.takesValue) return false;
    this.at++;
    const frame: Frame = {
      isObject,
      firstName: this.#names.count,
      target: this.target(isObject),
      name: unknownName,
      known: undefined,
      hash: 0,
    };
    this.#frames.push(frame);
    this.#frame = frame;
    this.expected = isObject ? "nameOrClose" : "valueOrClose";
    return ++this.values <= this.options.values && this.#frames.length <= this.options.depth;
  }

  private target(isObject: boolean): Frame["target"] {
    if (this.options.mode === "check")
      return isObject && this.#frame === undefined ? {} : undefined;
    if (!isObject) return [];
    return this.#frame?.known?.map === true
      ? new KeyedMap<string, unknown>([], this.#readHash)
      : {};
  }

  private close(isObject: boolean): boolean {
    const frame = this.#frame;
    if (frame?.isObject !== isObject) return false;
    if (
      this.expected !== "commaOrClose" &&
      this.expected !== (isObject ? "nameOrClose" : "valueOrClose")
    )
      return false;
    this.at++;
    this.#names.truncate(frame.firstName);
    this.#frames.pop();
    this.#frame = this.#frames.at(-1);
    const { target } = frame;
    this.accept(target instanceof KeyedMap ? new JsonEntries(target) : (target ?? null));
    return true;
  }

  private comma(): boolean {
    this.at++;
    if (this.expected !== "commaOrClose") return false;
    this.expected = this.#frame?.isObject === true ? "name" : "value";
    return ++this.values <= this.options.values;
  }

  /** Puts a value that was read in its place. */
  private accept(value: unknown): void {
    this.token = "none";
    this.expected = this.#frame === undefined ? "end" : "commaOrClose";
    if (this.#frame === undefined) {
      this.#root = value;
      return;
    }
    const { target, name, hash } = this.#frame;
    if (target instanceof KeyedMap) {
      this.#readHash.last = hash;
      target.set(name, value);
    } else if (Array.isArray(target)) target.push(value);
    else if (target !== undefined) target[name] = value;
  }

  private beginString(limit: number): boolean {
    const isName = this.expected === "name" || this.expected === "nameOrClose";
    if (!isName && !this.takesValue) return false;
    this.start = this.at++;
    if (isName && this.readFollower(limit)) return true;
    this.token = isName ? "name" : "string";
    if (isName)
      this.#string.begin(this.at, this.#frame?.target instanceof KeyedMap ? "hashAndText" : "hash");
    else this.#string.begin(this.at, this.wantsText ? "text" : "check");
    return true;
  }

  /** Reads the name that is expected next, if it ends before the limit. Else reads nothing. */
  private readFollower(limit: number): boolean {
    const known = this.#followers[this.#frame?.known?.index ?? 0];
    if (known === undefined || this.#frame?.target instanceof KeyedMap) return false;
    const { name } = known;
    const end = this.at + name.length;
    if (end >= limit || this.#json[end] !== 34) return false;
    for (let index = 0; index < name.length; index++)
      if (this.#json[this.at + index] !== name.charCodeAt(index)) return false;
    this.at = end + 1;
    return this.endName(known, known.hash);
  }

  private get wantsText(): boolean {
    // In check mode only the outermost object gives texts.
    if (this.options.mode === "build") return true;
    return this.#frames.length === 1 && this.#frame?.known?.text === true;
  }

  private readString(limit: number): boolean {
    const ended = this.#string.read(this.#json, limit);
    this.at = this.#string.at;
    if (ended === false || this.isTooLong(ended === true)) return false;
    if (ended === undefined) return true;
    if (this.token === "name") return this.endName(this.knownName(), this.#string.hash);
    this.accept(this.wantsText ? this.#string.text(this.#json) : null);
    return true;
  }

  private isTooLong(ended: boolean): boolean {
    const { mode, textBytes = Infinity } = this.options;
    if (mode === "build" || this.token === "name" || !this.wantsText) return false;
    return this.at - this.start - (ended ? 2 : 1) > textBytes;
  }

  /** Looks up the name read last, and notes that it came after the one before it. */
  private knownName(): KnownName | undefined {
    const string = this.#string;
    if (this.#frame?.target instanceof KeyedMap) return undefined;
    const known = this.#known[string.hash & (knownGroups - 1)]?.find(
      ({ hash, name }) => hash === string.hash && string.is(name),
    );
    if (known?.plain === true) this.#followers[this.#frame?.known?.index ?? 0] = known;
    return known;
  }

  private endName(known: KnownName | undefined, hash: number): boolean {
    this.token = "none";
    this.expected = "colon";
    const frame = this.#frame;
    if (frame === undefined) return false;
    frame.known = known;
    if (frame.target instanceof KeyedMap) {
      frame.name = this.#string.text(this.#json);
      frame.hash = hash;
    } else frame.name = known?.name ?? unknownName;
    // One repeated name decides for all nested objects, so no further one of theirs is compared.
    if (this.#frames.length > 1 && this.repeated) return true;
    this.#names.find(hash, frame.firstName);
    this.addName();
    return true;
  }

  /** Adds the name, or begins to compare it with the next one of its object that has its hash. */
  private addName(): void {
    const earlier = this.#names.next();
    if (earlier === undefined) {
      this.token = "none";
      this.#names.add(this.start);
      return;
    }
    this.token = "comparison";
    this.#string.begin(earlier + 1, "text");
  }

  /** Decodes some of the earlier name or, after it, of the name read last. */
  private compareNames(): boolean {
    const string = this.#string;
    const from = string.at;
    const ended = string.read(this.#json, Math.min(this.#json.length, from + this.budget));
    this.budget -= string.at - from;
    if (ended !== true) return ended === undefined;
    const text = string.text(this.#json);
    const earlier = this.#earlier;
    if (earlier === undefined) {
      this.#earlier = text;
      string.begin(this.start + 1, "text");
      return true;
    }
    this.#earlier = undefined;
    if (text !== earlier) {
      this.addName();
      return true;
    }
    this.token = "none";
    this.repeated = true;
    return this.#frames.length > 1;
  }

  private beginPlain(byte: number): boolean {
    if (!this.takesValue) return false;
    this.start = this.at;
    if (byte === 45 || isDigit(byte)) {
      this.at++;
      this.token = "number";
      this.numberState = byte === 45 ? "minus" : byte === 48 ? "zero" : "whole";
      return true;
    }
    const literal = literals.find(({ text }) => text.charCodeAt(0) === byte);
    if (literal === undefined) return false;
    this.token = "literal";
    this.literal = literal;
    return true;
  }

  private readNumber(limit: number): boolean {
    while (this.at < limit) {
      if (numberSteps[this.numberState].digit === this.numberState) this.skipDigits(limit);
      if (this.at === limit) break;
      const byte = numberByte(this.#json[this.at] ?? 0);
      const next = byte === undefined ? undefined : numberSteps[this.numberState][byte];
      if (next === undefined) return this.endNumber();
      this.numberState = next;
      this.at++;
    }
    return !this.isLongNumber;
  }

  private get isLongNumber(): boolean {
    return this.at - this.start > (this.options.numberBytes ?? Infinity);
  }

  private skipDigits(limit: number): void {
    let { at } = this;
    while (at < limit && isDigit(this.#json[at] ?? 0)) at++;
    this.at = at;
  }

  private endNumber(): boolean {
    if (!numberEnds.has(this.numberState) || this.isLongNumber) return false;
    this.accept(this.options.mode === "build" ? this.number() : null);
    return true;
  }

  private number(): number {
    const json = this.#json;
    const { start, at } = this;
    if (this.numberState !== "whole" || json[start] === 45 || at - start > exactDigits)
      return Number(this.options.toText(json, start, at));
    let value = 0;
    for (let index = start; index < at; index++) value = value * 10 + (json[index] ?? 0) - 48;
    return value;
  }

  private readLiteral(limit: number): boolean {
    const { text, value } = this.literal;
    while (this.at < limit) {
      if (this.#json[this.at] !== text.charCodeAt(this.at - this.start)) return false;
      this.at++;
      if (this.at - this.start < text.length) continue;
      this.accept(this.options.mode === "build" ? value : null);
      return true;
    }
    return true;
  }
}

interface PreparedNames {
  readonly maps: readonly string[] | undefined;
  readonly texts: readonly string[] | undefined;
  readonly groups: KnownNames;
}

/** What the last reader with each list of `names` prepared, for a caller that reads many texts. */
const prepared = new WeakMap<readonly string[], PreparedNames>();

/** The names of a reader that uses the hash of this process. */
function preparedNames(options: JsonReaderOptions): KnownNames {
  const { names, maps, texts } = options;
  const held = prepared.get(names);
  if (held !== undefined && held.maps === maps && held.texts === texts) return held.groups;
  const groups = knownNames(options, processHash());
  prepared.set(names, { maps, texts, groups });
  return groups;
}

function knownNames(options: JsonReaderOptions, hasher: TextHash): KnownNames {
  const { names, maps = [], texts = [] } = options;
  const groups = Array.from({ length: knownGroups }, (): KnownName[] => []);
  const every = [...new Set([...names, ...maps, ...texts])];
  for (const [index, name] of every.entries()) {
    if (name === "__proto__" || name === unknownName || name.length > chunkUnits)
      throw new TypeError("The property name cannot be read");
    const known = {
      name,
      index: index + 1,
      plain: plainName.test(name),
      hash: hasher.of(name),
      map: maps.includes(name),
      text: texts.includes(name),
    };
    groups[known.hash & (knownGroups - 1)]?.push(known);
  }
  return groups;
}
