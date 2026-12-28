import { type BytesToText, decodeJsonString, KeyedMap } from "@cell/contract/untrusted";
import { Buffer, isUtf8 } from "node:buffer";

import type { WorkPacer } from "../workspace/work-pacer.js";

import { type JsonObject, PrepareInputError } from "./types.js";

const maxDepth = 64;
/**
 * The most bytes a lockfile may hold in one string, number or run of whitespace, each of which is
 * read in one step. The longest in 14 public bun.lock files of up to 4.3 MB is a string of 225
 * bytes with its quotes. A manifest needs no such limit, because its own size limit is close to it.
 */
const lockfileRunBytes = 64 * 1024;
/** What reading and storing one value costs beside its text, in bytes of hashing. */
const valueCost = 256;
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
// Unicode mode treats a valid surrogate pair as one code point outside this range.
const loneSurrogate = /[\uD800-\uDFFF]/u;

const code = (char: string): number => char.charCodeAt(0);
const quote = code('"');
const backslash = code("\\");
const openObject = code("{");
const closeObject = code("}");
const openArray = code("[");
const closeArray = code("]");
const comma = code(",");
const colon = code(":");
const minus = code("-");
const plus = code("+");
const point = code(".");
const zero = code("0");
const one = code("1");
const nine = code("9");
const exponents = new Set<number | undefined>([code("e"), code("E")]);
const unicodeEscape = code("u");
const literals = [
  { text: Buffer.from("true"), value: true },
  { text: Buffer.from("false"), value: false },
  { text: Buffer.from("null"), value: null },
] as const;

interface ParsedLockfileJson {
  readonly value: unknown;
  readonly versionToken: string | undefined;
  readonly configToken: string | undefined;
}

/** Counts every parsed JSON value, primitives included, across all inputs that share it. */
export class JsonValueBudget {
  private remaining: number;

  constructor(limit: number) {
    this.remaining = limit;
  }

  take(): void {
    if (this.remaining <= 0) throw new PrepareInputError("Dependency inputs exceed value limit");
    this.remaining -= 1;
  }
}

function isWhitespace(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
}

function isDigit(byte: number | undefined): boolean {
  return byte !== undefined && byte >= zero && byte <= nine;
}

/** Reads the UTF-8 bytes themselves, so that no step depends on the size of the whole text. */
class DependencyJsonParser {
  private at = 0;
  private charged = 0;
  private versionToken: string | undefined;
  private configToken: string | undefined;
  private readonly source: Buffer;
  private readonly lockfile: boolean;
  private readonly runBytes: number;
  private readonly budget: JsonValueBudget;
  private readonly pacer: WorkPacer;
  private readonly toText: BytesToText = (_json, start, end) =>
    this.source.toString("utf8", start, end);

  constructor(
    source: Uint8Array,
    dialect: "lockfile" | "manifest",
    budget: JsonValueBudget,
    pacer: WorkPacer,
  ) {
    this.source = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
    this.lockfile = dialect === "lockfile";
    this.runBytes = this.lockfile ? lockfileRunBytes : Infinity;
    this.budget = budget;
    this.pacer = pacer;
  }

  async parse(): Promise<ParsedLockfileJson> {
    if (!isUtf8(this.source)) throw this.invalid();
    const value = await this.value(0);
    this.skipWhitespace();
    if (this.at !== this.source.length) throw this.invalid();
    // Text outside every property and element, which may be nearly all of a manifest.
    await this.spend();
    return { value, versionToken: this.versionToken, configToken: this.configToken };
  }

  private invalid(): SyntaxError {
    return new SyntaxError("Invalid dependency input JSON");
  }

  private checkRun(start: number): void {
    if (this.at - start > this.runBytes)
      throw new PrepareInputError("Dependency input text exceeds length limit");
  }

  private spend(): Promise<void> | undefined {
    const bytes = this.at - this.charged;
    this.charged = this.at;
    return this.pacer.spend(valueCost + bytes);
  }

  private skipWhitespace(): void {
    const start = this.at;
    while (isWhitespace(this.source[this.at])) {
      this.at += 1;
      this.checkRun(start);
    }
  }

  private take(byte: number): boolean {
    this.skipWhitespace();
    if (this.source[this.at] !== byte) return false;
    this.at += 1;
    return true;
  }

  private expect(byte: number): void {
    if (!this.take(byte)) throw this.invalid();
  }

  private text(start: number): string {
    return this.source.toString("utf8", start, this.at);
  }

  /** Not a promise for a value that holds no others, so that most values need no turn of a queue. */
  private value(depth: number): unknown {
    this.budget.take();
    this.skipWhitespace();
    const start = this.source[this.at];
    if (start === openObject || start === openArray) {
      if (depth >= maxDepth) throw this.invalid();
      this.at += 1;
      return start === openObject ? this.object(depth + 1) : this.array(depth + 1);
    }
    if (start === quote) return this.string();
    for (const { text, value } of literals) {
      if (text.some((byte, index) => this.source[this.at + index] !== byte)) continue;
      this.at += text.length;
      return value;
    }
    return this.number();
  }

  private readDigits(start: number): void {
    if (!isDigit(this.source[this.at])) throw this.invalid();
    while (isDigit(this.source[this.at])) {
      this.at += 1;
      this.checkRun(start);
    }
  }

  private number(): number {
    const start = this.at;
    if (this.source[this.at] === minus) this.at += 1;
    if (this.source[this.at] === zero) this.at += 1;
    else this.readDigits(start);
    if (this.source[this.at] === point) {
      this.at += 1;
      this.readDigits(start);
    }
    if (exponents.has(this.source[this.at])) {
      this.at += 1;
      const sign = this.source[this.at];
      if (sign === plus || sign === minus) this.at += 1;
      this.readDigits(start);
    }
    return Number(this.text(start));
  }

  private async object(depth: number): Promise<JsonObject> {
    const object = new KeyedMap<string, unknown>();
    if (this.take(closeObject)) return object;
    do {
      const key = this.string();
      if ((this.lockfile && forbiddenKeys.has(key)) || object.has(key)) throw this.invalid();
      this.expect(colon);
      object.set(key, await this.propertyValue(depth, key));
      await this.spend();
      if (this.take(closeObject)) break;
      this.expect(comma);
    } while (!this.lockfile || !this.take(closeObject));
    return object;
  }

  private propertyValue(depth: number, key: string): unknown {
    this.skipWhitespace();
    const start = this.at;
    const value = this.value(depth);
    // Only a number can be a version, and one has been read to its end here.
    if (this.lockfile && depth === 1 && typeof value === "number") {
      if (key === "lockfileVersion") this.versionToken = this.text(start);
      if (key === "configVersion") this.configToken = this.text(start);
    }
    return value;
  }

  private async array(depth: number): Promise<unknown[]> {
    const array: unknown[] = [];
    if (this.take(closeArray)) return array;
    do {
      array.push(await this.value(depth));
      await this.spend();
      if (this.take(closeArray)) break;
      this.expect(comma);
    } while (!this.lockfile || !this.take(closeArray));
    return array;
  }

  private decodeString(start: number): string {
    // Decode only this token so duplicate detection sees the same key after JSON escapes.
    const token = decodeJsonString(this.source, start, this.at, this.toText);
    if (token === undefined || (this.lockfile && loneSurrogate.test(token))) {
      throw this.invalid();
    }
    return token;
  }

  /** Whether the escape whose letter is next names a C0 control character by its number. */
  private atControlEscape(): boolean {
    const { source, at } = this;
    const digit = source[at + 3];
    return (
      source[at] === unicodeEscape &&
      source[at + 1] === zero &&
      source[at + 2] === zero &&
      (digit === zero || digit === one)
    );
  }

  private string(): string {
    this.expect(quote);
    const start = this.at - 1;
    while (this.at < this.source.length) {
      const byte = this.source[this.at];
      this.at += 1;
      this.checkRun(start);
      if (byte === quote) return this.decodeString(start);
      if (byte === backslash) {
        if (this.lockfile && this.atControlEscape()) throw this.invalid();
        this.at += 1;
      }
    }
    throw this.invalid();
  }
}

export function parseLockfileJson(
  source: Uint8Array,
  budget: JsonValueBudget,
  pacer: WorkPacer,
): Promise<ParsedLockfileJson> {
  return new DependencyJsonParser(source, "lockfile", budget, pacer).parse();
}

export async function parseManifestJson(
  source: Uint8Array,
  budget: JsonValueBudget,
  pacer: WorkPacer,
): Promise<unknown> {
  const { value } = await new DependencyJsonParser(source, "manifest", budget, pacer).parse();
  return value;
}
