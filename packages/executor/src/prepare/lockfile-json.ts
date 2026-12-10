const maxDepth = 64;
const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const whitespace = /^[ \t\r\n]$/u;

class LockfileParser {
  private at = 0;
  private readonly digits = /\d+/uy;
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  parse(): unknown {
    const value = this.value(0);
    this.skipWhitespace();
    if (this.at !== this.source.length) throw this.invalid();
    return value;
  }

  private invalid(): SyntaxError {
    return new SyntaxError("Invalid lockfile JSON");
  }

  private skipWhitespace(): void {
    while (whitespace.test(this.source.charAt(this.at))) this.at += 1;
  }

  private take(token: string): boolean {
    this.skipWhitespace();
    if (!this.source.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  private expect(token: string): void {
    if (!this.take(token)) throw this.invalid();
  }

  private value(depth: number): unknown {
    this.skipWhitespace();
    const start = this.source[this.at];
    if (start === "{" || start === "[") {
      if (depth >= maxDepth) throw this.invalid();
      this.at += 1;
      return start === "{" ? this.object(depth + 1) : this.array(depth + 1);
    }
    if (start === '"') return this.string();
    if (this.take("true")) return true;
    if (this.take("false")) return false;
    if (this.take("null")) return null;
    return this.number();
  }

  private readDigits(): void {
    this.digits.lastIndex = this.at;
    if (!this.digits.test(this.source)) throw this.invalid();
    this.at = this.digits.lastIndex;
  }

  private number(): number {
    const start = this.at;
    if (this.source[this.at] === "-") this.at += 1;
    if (this.source[this.at] === "0") this.at += 1;
    else this.readDigits();
    if (this.source[this.at] === ".") {
      this.at += 1;
      this.readDigits();
    }
    const exponent = this.source[this.at];
    if (exponent === "e" || exponent === "E") {
      this.at += 1;
      const sign = this.source[this.at];
      if (sign === "+" || sign === "-") this.at += 1;
      this.readDigits();
    }
    return Number(this.source.slice(start, this.at));
  }

  private object(depth: number): Record<string, unknown> {
    const object: Record<string, unknown> = {};
    while (!this.take("}")) {
      const key = this.string();
      if (forbiddenKeys.has(key) || Object.hasOwn(object, key)) throw this.invalid();
      this.expect(":");
      object[key] = this.value(depth);
      if (!this.take(",")) {
        this.expect("}");
        break;
      }
    }
    return object;
  }

  private array(depth: number): unknown[] {
    const array: unknown[] = [];
    while (!this.take("]")) {
      array.push(this.value(depth));
      if (!this.take(",")) {
        this.expect("]");
        break;
      }
    }
    return array;
  }

  private string(): string {
    this.expect('"');
    const start = this.at - 1;
    while (this.at < this.source.length) {
      const char = this.source[this.at];
      this.at += 1;
      if (char === '"') {
        // Decode only this token so duplicate detection sees the same key after JSON escapes.
        const token: unknown = JSON.parse(this.source.slice(start, this.at));
        if (typeof token !== "string") throw this.invalid();
        return token;
      }
      if (char === "\\") this.at += 1;
    }
    throw this.invalid();
  }
}

export function parseLockfileJson(source: string): unknown {
  return new LockfileParser(source).parse();
}
