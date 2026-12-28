/** UTF-16 units handed to the hash at once. Even, because the hash takes two at a time. */
export const chunkUnits = 256;

const noUnits = new Uint16Array(6);

/** HalfSipHash-1-3 over the UTF-16 units of a text, each taken as two bytes, low byte first. */
export class TextHash {
  private readonly key0: number;
  private readonly key1: number;
  private readonly chunk = new Uint16Array(chunkUnits);
  private readonly tail = new Uint16Array(2);
  private v0 = 0;
  private v1 = 0;
  private v2 = 0;
  private v3 = 0;
  private units = 0;

  constructor(key0: number, key1: number) {
    this.key0 = key0;
    this.key1 = key1;
  }

  begin(): void {
    this.v0 = this.key0;
    this.v1 = this.key1;
    this.v2 = this.key0 ^ 0x6c796765;
    this.v3 = this.key1 ^ 0x74656462;
    this.units = 0;
  }

  /** Takes the first `count` units, an even number unless `end` follows with none. */
  add(units: Uint16Array, count: number): void {
    this.units += count;
    this.mix(units, count >> 1);
  }

  /** Takes the last units of the text and gives its hash as a signed 32-bit number. */
  end(units: Uint16Array, count: number): number {
    this.add(units, count);
    this.tail[0] = count % 2 === 0 ? 0 : (units[count - 1] ?? 0);
    // The last word carries the length in bytes, modulo 256, in its highest byte.
    this.tail[1] = (this.units * 2) << 8;
    this.mix(this.tail, 1);
    this.v2 ^= 0xff;
    this.mix(noUnits, 3);
    return this.v1 ^ this.v3;
  }

  of(text: string): number {
    const { chunk } = this;
    this.begin();
    let filled = 0;
    for (let index = 0; index < text.length; index++) {
      if (filled === chunkUnits) {
        this.add(chunk, filled);
        filled = 0;
      }
      chunk[filled++] = text.charCodeAt(index);
    }
    return this.end(chunk, filled);
  }

  /** One round for each word of two units. */
  private mix(units: Uint16Array, words: number): void {
    let { v0, v1, v2, v3 } = this;
    for (let index = 0; index < 2 * words; index += 2) {
      const word = (units[index] ?? 0) | ((units[index + 1] ?? 0) << 16);
      v3 ^= word;
      v0 = (v0 + v1) | 0;
      v1 = ((v1 << 5) | (v1 >>> 27)) ^ v0;
      v0 = (v0 << 16) | (v0 >>> 16);
      v2 = (v2 + v3) | 0;
      v3 = ((v3 << 8) | (v3 >>> 24)) ^ v2;
      v0 = (v0 + v3) | 0;
      v3 = ((v3 << 7) | (v3 >>> 25)) ^ v0;
      v2 = (v2 + v1) | 0;
      v1 = ((v1 << 13) | (v1 >>> 19)) ^ v2;
      v2 = (v2 << 16) | (v2 >>> 16);
      v0 ^= word;
    }
    this.v0 = v0;
    this.v1 = v1;
    this.v2 = v2;
    this.v3 = v3;
  }
}

// One secret for each process. It stays in this module, and no hash leaves the package.
const [secret0 = 0, secret1 = 0] = crypto.getRandomValues(new Uint32Array(2));

/** A hash that can be fed in parts, under the secret of this process. */
export function processHash(): TextHash {
  return new TextHash(secret0, secret1);
}

const shared = processHash();

/** The hash of a text under the secret of this process. */
export function keyedHash(text: string): number {
  return shared.of(text);
}
