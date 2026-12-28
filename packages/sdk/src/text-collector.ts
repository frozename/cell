const bufferUnits = 4096;
const shortRun = 256;

/**
 * Collects text made of many short runs. The runs are copied into one buffer and leave it in pieces
 * of up to 4096 characters, so the memory held follows the length of the text, not the number of runs.
 */
export class TextCollector {
  private readonly units = new Uint16Array(bufferUnits);
  private used = 0;
  private pieces: string[] = [];

  unit(code: number): void {
    if (this.used === bufferUnits) this.flush();
    this.units[this.used] = code;
    this.used += 1;
  }

  /** Add `text` from `start` up to `end`. */
  run(text: string, start: number, end: number): void {
    if (end - start < shortRun) {
      for (let index = start; index < end; index += 1) this.unit(text.charCodeAt(index));
      return;
    }
    this.flush();
    this.pieces.push(text.slice(start, end));
  }

  take(): string {
    this.flush();
    const text = this.pieces.join("");
    this.pieces = [];
    return text;
  }

  private flush(): void {
    if (this.used === 0) return;
    // Spreading the units would first copy them into an array of numbers, several times their size.
    const text: unknown = Reflect.apply(
      String.fromCharCode,
      String,
      this.units.subarray(0, this.used),
    );
    this.pieces.push(String(text));
    this.used = 0;
  }
}
