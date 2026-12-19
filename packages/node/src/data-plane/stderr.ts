const encoder = new TextEncoder();
const markers = ["\\", "@@SANDBOX-", "sandbox-exec: "].map((marker) => encoder.encode(marker));
const lf = 10;

export class ChildStderr {
  private readonly write: (bytes: Uint8Array) => void;
  private atStart = true;
  private marker: Uint8Array | undefined;
  private matched = 0;
  private retained = 0;

  constructor(write: (bytes: Uint8Array) => void) {
    this.write = write;
  }

  private match(marker: Uint8Array, bytes: Uint8Array, start: number, end: number): number {
    let offset = start;
    while (offset < end && this.matched < marker.length && bytes[offset] === marker[this.matched]) {
      this.matched++;
      offset++;
    }
    return offset;
  }

  private prefix(bytes: Uint8Array, start: number, end: number, retain: boolean): number {
    this.marker ??= markers.find((marker) => marker[0] === bytes[start]);
    const marker = this.marker;
    const offset = marker === undefined ? start : this.match(marker, bytes, start, end);
    if (retain) this.retained += offset - start;
    if (marker !== undefined) {
      if (this.matched === marker.length) this.write(Uint8Array.of(92));
      else if (offset === end) return offset;
    }
    this.flushPrefix();
    return offset;
  }

  private flushPrefix(): void {
    if (this.marker !== undefined && this.retained !== 0) {
      this.write(this.marker.slice(0, this.retained));
    }
    this.retained = 0;
    this.matched = 0;
    this.marker = undefined;
    this.atStart = false;
  }

  push(retained: Uint8Array, discarded?: Uint8Array): void {
    this.pushRetained(retained);
    // Only a prefix that started in the retained stream can affect the wire.
    if (this.marker !== undefined && discarded !== undefined) {
      this.prefix(discarded, 0, discarded.length, false);
    }
  }

  private pushRetained(bytes: Uint8Array): void {
    for (let start = 0; start < bytes.length;) {
      const next = bytes.indexOf(lf, start);
      const end = next === -1 ? bytes.length : next + 1;
      const offset = this.atStart ? this.prefix(bytes, start, end, true) : start;
      if (offset < end) this.write(bytes.subarray(offset, end));
      if (next !== -1) this.atStart = true;
      start = end;
    }
  }

  finish(): void {
    if (this.matched !== 0) this.flushPrefix();
    if (!this.atStart) this.write(Uint8Array.of(lf));
  }
}
