import { chunkUnits, TextHash } from "./keyed-hash.js";

/** Turns the bytes from `start` to `end`, which are valid UTF-8, into the text they stand for. */
export type BytesToText = (json: Uint8Array, start: number, end: number) => string;

/** What a string is read for: nothing, the hash of its text, its text, or both. */
type Use = "check" | "hash" | "text" | "hashAndText";

const quote = 34;
const backslash = 92;
const letterU = 117;
const noUnits = new Uint16Array(0);

/** The unit that a backslash and this letter stand for. */
function escapedUnit(letter: number): number | undefined {
  switch (letter) {
    case quote:
    case backslash:
    case 47:
      return letter;
    case 98:
      return 8;
    case 102:
      return 12;
    case 110:
      return 10;
    case 114:
      return 13;
    case 116:
      return 9;
    default:
      return undefined;
  }
}

function hexDigit(byte: number): number | undefined {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const letter = byte | 32;
  return letter >= 97 && letter <= 102 ? letter - 87 : undefined;
}

function isPlain(byte: number): boolean {
  return byte >= 32 && byte < 128 && byte !== quote && byte !== backslash;
}

/**
 * Reads one JSON string, stopping and going on at any byte. It accepts what JSON.parse accepts of
 * bytes that are valid UTF-8, and works on UTF-16 units, as the escapes of JSON do.
 */
export class JsonString {
  /** The next byte to read. */
  at = 0;
  /** The hash of the string read last, if it was read for its hash. */
  hash = 0;
  private use: Use = "check";
  private start = 0;
  private readonly hasher: TextHash;
  private readonly toText: BytesToText;
  // Units not yet hashed or turned into text. A text without escapes needs none.
  private units = noUnits;
  private filled = 0;
  private total = 0;
  private keeping = false;
  private pieces: string[] = [];
  private escape: "none" | "letter" | "digits" = "none";
  private digits = 0;
  // What is left of a character of several bytes, and the range its next byte must be in.
  private following = 0;
  private lowest = 0;
  private highest = 0;
  private code = 0;

  constructor(toText: BytesToText, hasher: TextHash) {
    this.toText = toText;
    this.hasher = hasher;
  }

  /** Begins the string whose contents begin at `start`, once the one before it has ended. */
  begin(start: number, use: Use): void {
    this.at = start;
    this.start = start;
    this.use = use;
    this.filled = 0;
    this.total = 0;
    this.keeping = false;
    if (!this.hashes) return;
    this.keep();
    this.hasher.begin();
  }

  private get hashes(): boolean {
    return this.use === "hash" || this.use === "hashAndText";
  }

  /** Reads up to `limit`: true past the closing quote, undefined before it, false if invalid. */
  read(json: Uint8Array, limit: number): boolean | undefined {
    while (this.at < limit) {
      const within = this.escape !== "none" || this.following > 0;
      if (!within) this.plain(json, limit);
      if (this.at === limit) return undefined;
      const byte = json[this.at++] ?? 0;
      if (byte === quote && !within) return this.end();
      if (!this.special(json, byte)) return false;
    }
    return undefined;
  }

  private end(): true {
    if (this.hashes) this.hash = this.hasher.end(this.units, this.filled);
    return true;
  }

  /** The text of the string, which must have been read to its end for its text. */
  text(json: Uint8Array): string {
    if (!this.keeping) return this.toText(json, this.start, this.at - 1);
    this.pieces.push(String.fromCharCode(...this.units.subarray(0, this.filled)));
    const text = this.pieces.join("");
    this.pieces = [];
    return text;
  }

  /** Whether the string read last for its hash is this text, of at most `chunkUnits` units. */
  is(text: string): boolean {
    if (this.total !== text.length) return false;
    for (let index = 0; index < this.total; index++)
      if (this.units[index] !== text.charCodeAt(index)) return false;
    return true;
  }

  private keep(): void {
    this.keeping = true;
    if (this.units.length === 0) this.units = new Uint16Array(chunkUnits);
  }

  /** Reads the plain characters that come next. */
  private plain(json: Uint8Array, limit: number): void {
    let { at } = this;
    if (this.keeping) for (; at < limit && isPlain(json[at] ?? 0); at++) this.unit(json[at] ?? 0);
    else while (at < limit && isPlain(json[at] ?? 0)) at++;
    this.at = at;
  }

  private unit(unit: number): void {
    if (this.filled === chunkUnits) {
      if (this.hashes) this.hasher.add(this.units, chunkUnits);
      if (this.use !== "hash") this.pieces.push(String.fromCharCode(...this.units));
      this.filled = 0;
    }
    this.units[this.filled++] = unit;
    this.total++;
  }

  private special(json: Uint8Array, byte: number): boolean {
    if (this.following > 0) return this.follow(byte);
    if (this.escape === "letter") return this.letter(byte);
    if (this.escape === "digits") return this.digit(byte);
    if (byte !== backslash) return this.lead(byte);
    this.escape = "letter";
    if (this.use === "text" && !this.keeping) {
      this.pieces.push(this.toText(json, this.start, this.at - 1));
      this.keep();
    }
    return true;
  }

  private letter(byte: number): boolean {
    if (byte === letterU) {
      this.escape = "digits";
      this.digits = 4;
      this.code = 0;
      return true;
    }
    const unit = escapedUnit(byte);
    if (unit === undefined) return false;
    this.escape = "none";
    if (this.keeping) this.unit(unit);
    return true;
  }

  private digit(byte: number): boolean {
    const digit = hexDigit(byte);
    if (digit === undefined) return false;
    this.code = this.code * 16 + digit;
    if (--this.digits > 0) return true;
    this.escape = "none";
    if (this.keeping) this.unit(this.code);
    return true;
  }

  /** Takes the first byte of a character of several bytes; no other byte is valid here. */
  private lead(byte: number): boolean {
    if (byte < 0xc2 || byte > 0xf4) return false;
    this.lowest = 0x80;
    this.highest = 0xbf;
    if (byte < 0xe0) {
      this.following = 1;
      this.code = byte & 31;
    } else if (byte < 0xf0) {
      this.following = 2;
      this.code = byte & 15;
      if (byte === 0xe0) this.lowest = 0xa0;
      if (byte === 0xed) this.highest = 0x9f;
    } else {
      this.following = 3;
      this.code = byte & 7;
      if (byte === 0xf0) this.lowest = 0x90;
      if (byte === 0xf4) this.highest = 0x8f;
    }
    return true;
  }

  private follow(byte: number): boolean {
    if (byte < this.lowest || byte > this.highest) return false;
    this.lowest = 0x80;
    this.highest = 0xbf;
    this.code = this.code * 64 + (byte & 63);
    if (--this.following > 0 || !this.keeping) return true;
    if (this.code < 0x10000) this.unit(this.code);
    else {
      this.unit(0xd800 + ((this.code - 0x10000) >> 10));
      this.unit(0xdc00 + (this.code & 1023));
    }
    return true;
  }
}

const unusedHash = new TextHash(0, 0);

/**
 * The text of the JSON string that fills the bytes from `start` to `end`, its quotes included, or
 * undefined if they hold anything else. A lone surrogate is kept, as JSON.parse keeps it.
 */
export function decodeJsonString(
  json: Uint8Array,
  start: number,
  end: number,
  toText: BytesToText,
): string | undefined {
  if (json[start] !== quote || end > json.length) return undefined;
  const string = new JsonString(toText, unusedHash);
  string.begin(start + 1, "text");
  return string.read(json, end) === true && string.at === end ? string.text(json) : undefined;
}
