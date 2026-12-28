const encoder = new TextEncoder();
const markers = ["\\", "@@SANDBOX-", "sandbox-exec: "].map((marker) => encoder.encode(marker));
const escape = 92;
const lf = 10;
/** Where a line started that an earlier chunk left undecided. */
const beforeChunk = -1;
/** From this length on, a native search or copy costs less than visiting each byte. */
const longLine = 32;

function markerFrom(first: number | undefined): Uint8Array | undefined {
  for (const marker of markers) if (marker[0] === first) return marker;
  return undefined;
}

/** The index of the next line feed at or after `from`, or the length of `bytes` without one. */
function lineEnd(bytes: Uint8Array, from: number, search: boolean): number {
  let index = from;
  if (!search) {
    const limit = Math.min(from + longLine, bytes.length);
    while (index < limit && bytes[index] !== lf) index++;
    if (index < limit || index === bytes.length) return index;
  }
  const found = bytes.indexOf(lf, index);
  return found === -1 ? bytes.length : found;
}

/** Copies `from` up to `end` of `bytes`. A view of a short span would cost more than its bytes. */
function copySpan(
  target: Uint8Array,
  offset: number,
  bytes: Uint8Array,
  from: number,
  end: number,
): void {
  if (end - from >= longLine) {
    target.set(bytes.subarray(from, end), offset);
    return;
  }
  for (let index = from; index < end; index++) target[offset + index - from] = bytes[index] ?? 0;
}

/**
 * Escapes the lines of a child's stderr that start like a control line. The bytes one push makes
 * ready reach the sink together, so its calls follow the chunks it is given and not their lines.
 */
export class ChildStderr {
  private readonly write: (bytes: Uint8Array) => void;
  private atStart = true;
  /** Set while the bytes of a line so far are a proper prefix of this marker. */
  private marker: Uint8Array | undefined;
  private matched = 0;
  /** How many of the matched bytes were retained, and are held back until the line is decided. */
  private retained = 0;

  constructor(write: (bytes: Uint8Array) => void) {
    this.write = write;
  }

  push(retained: Uint8Array, discarded?: Uint8Array): void {
    this.pushRetained(retained);
    // Only a prefix that started in the retained stream can affect the wire.
    if (this.marker !== undefined && discarded !== undefined) this.classify(discarded);
  }

  private held(): Uint8Array {
    return this.marker?.subarray(0, this.retained) ?? new Uint8Array();
  }

  private settle(): void {
    this.marker = undefined;
    this.matched = 0;
    this.retained = 0;
    this.atStart = false;
  }

  /** Takes the next byte of an undecided line; true when it completes a marker. */
  private completes(byte: number | undefined): boolean {
    this.marker ??= markerFrom(byte);
    if (this.marker === undefined || this.marker[this.matched] !== byte) {
      this.settle();
      return false;
    }
    this.matched++;
    if (this.matched < this.marker.length) return false;
    this.settle();
    return true;
  }

  /** Takes the next retained byte of an undecided line, which it may end; true as `completes`. */
  private begins(byte: number | undefined): boolean {
    const completed = this.completes(byte);
    if (byte === lf) this.atStart = true;
    return completed;
  }

  private classify(discarded: Uint8Array): void {
    const held = this.held();
    for (const byte of discarded) {
      const escaped = this.completes(byte);
      if (this.marker !== undefined) continue;
      this.send(held, new Uint8Array(), escaped ? [beforeChunk] : []);
      return;
    }
  }

  /**
   * Follows the lines of `bytes`. Returns the start of the last line, and the starts of the
   * lines that need an escape.
   */
  private scan(bytes: Uint8Array): { readonly start: number; readonly escapes: number[] } {
    const escapes: number[] = [];
    let start = beforeChunk;
    let index = 0;
    // Lines of one output tend to be alike, so a long one lets the next be searched at once.
    let search = false;
    while (index < bytes.length) {
      if (this.atStart) {
        if (this.marker === undefined) start = index;
        if (this.begins(bytes[index])) escapes.push(start);
        index++;
      } else {
        const end = lineEnd(bytes, index, search);
        search = end - index >= longLine;
        this.atStart = end < bytes.length;
        index = end + 1;
      }
    }
    return { start, escapes };
  }

  private pushRetained(bytes: Uint8Array): void {
    const held = this.held();
    const { start, escapes } = this.scan(bytes);
    if (this.marker === undefined) {
      this.send(held, bytes, escapes);
    } else if (start === beforeChunk) {
      this.retained += bytes.length;
    } else {
      this.retained = bytes.length - start;
      this.send(held, bytes.subarray(0, start), escapes);
    }
  }

  /** Writes the held bytes and then `bytes`, with an escape before each line start in `escapes`. */
  private send(held: Uint8Array, bytes: Uint8Array, escapes: readonly number[]): void {
    const length = held.length + bytes.length + escapes.length;
    if (length === 0) return;
    if (length === bytes.length) {
      this.write(bytes);
      return;
    }
    const joined = new Uint8Array(length);
    let offset = 0;
    let next = 0;
    if (escapes[0] === beforeChunk) {
      joined[offset++] = escape;
      next++;
    }
    joined.set(held, offset);
    offset += held.length;
    let from = 0;
    for (; next < escapes.length; next++) {
      const start = escapes[next] ?? bytes.length;
      copySpan(joined, offset, bytes, from, start);
      offset += start - from;
      joined[offset++] = escape;
      from = start;
    }
    copySpan(joined, offset, bytes, from, bytes.length);
    this.write(joined);
  }

  finish(): void {
    if (this.marker !== undefined) {
      // A copy: the sink may keep or change what it is given.
      this.write(this.held().slice());
      this.settle();
    }
    if (!this.atStart) this.write(Uint8Array.of(lf));
  }
}
