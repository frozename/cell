import { TextCollector } from "./text-collector.js";

/**
 * Streaming filter for text that sandboxed code wrote and the embedder will print to a terminal.
 *
 * Policy. Plain text, including newlines and every other C0 control except ESC, passes through
 * unchanged. Of the escape sequences only SGR (`CSI <digits ; :> m`, colours and text attributes) is
 * kept, re-emitted in its 7-bit form. Everything else is dropped: every other CSI sequence, every
 * OSC (so OSC 52 clipboard writes and OSC 8 hyperlinks can never appear, whatever their terminator),
 * DCS, SOS, PM and APC strings, two-byte and charset escapes, and the C1 control characters
 * U+0080 to U+009F, which a terminal may read as 8-bit forms of the same introducers.
 *
 * The output is safe by construction: a sequence is only ever emitted after it is complete and
 * recognised, so a terminal reading the output is never left inside a dropped sequence. An
 * unterminated sequence at the end of the stream is dropped. A string sequence ends at BEL, ST
 * (ESC \ or U+009C), CAN or SUB; an ESC followed by anything else inside one starts a new sequence.
 * A control character or an out-of-grammar byte inside a CSI sequence abandons it and is then read
 * as ordinary input, so a newline is never swallowed. State is a function of the characters seen, so
 * the output does not depend on how the input is split into chunks.
 */
export interface TerminalSanitizer {
  write(chunk: string): string;
}

type State =
  "ground" | "esc" | "esc-intermediate" | "csi" | "csi-discard" | "string" | "string-esc";

const ESC = 0x1b;
const MAX_SGR_PARAMETERS = 128;
const STRING_INTRODUCERS = new Set([0x5d, 0x50, 0x58, 0x5e, 0x5f]);
const C1_STRING_INTRODUCERS = new Set([0x9d, 0x90, 0x98, 0x9e, 0x9f]);

function between(code: number, low: number, high: number): boolean {
  return code >= low && code <= high;
}

function isPlain(code: number): boolean {
  return code !== ESC && !between(code, 0x80, 0x9f);
}

class SequenceFilter implements TerminalSanitizer {
  private state: State = "ground";
  private readonly parameters = new Uint8Array(MAX_SGR_PARAMETERS);
  private parameterCount = 0;
  private readonly output = new TextCollector();

  write(chunk: string): string {
    let index = 0;
    while (index < chunk.length) {
      if (this.state === "ground") {
        const start = index;
        while (index < chunk.length && isPlain(chunk.charCodeAt(index))) index += 1;
        this.output.run(chunk, start, index);
        if (index === chunk.length) break;
      }
      const code = chunk.charCodeAt(index);
      while (!this.step(code)) {
        // The character ended a sequence and is read again from the new state.
      }
      index += 1;
    }
    return this.output.take();
  }

  /** False means the character ended the sequence and must be read again from the new state. */
  private step(code: number): boolean {
    switch (this.state) {
      case "ground":
        this.ground(code);
        return true;
      case "esc":
        return this.escape(code);
      case "esc-intermediate":
        return this.escapeIntermediate(code);
      case "csi":
        return this.csi(code);
      case "csi-discard":
        return this.csiDiscard(code);
      case "string":
        this.string(code);
        return true;
      case "string-esc":
        return this.stringEscape(code);
    }
  }

  private ground(code: number): void {
    if (code === ESC) this.state = "esc";
    else if (code === 0x9b) this.enterCsi();
    else if (C1_STRING_INTRODUCERS.has(code)) this.state = "string";
    else if (!between(code, 0x80, 0x9f)) this.output.unit(code);
  }

  private enterCsi(): void {
    this.state = "csi";
    this.parameterCount = 0;
  }

  private escape(code: number): boolean {
    if (code === 0x5b) this.enterCsi();
    else if (STRING_INTRODUCERS.has(code)) this.state = "string";
    else if (between(code, 0x20, 0x2f)) this.state = "esc-intermediate";
    else if (code !== ESC) {
      this.state = "ground";
      return between(code, 0x30, 0x7e);
    }
    return true;
  }

  private escapeIntermediate(code: number): boolean {
    if (between(code, 0x20, 0x2f)) return true;
    this.state = "ground";
    return between(code, 0x30, 0x7e);
  }

  private csi(code: number): boolean {
    if (between(code, 0x30, 0x3b) && this.parameterCount < MAX_SGR_PARAMETERS) {
      this.parameters[this.parameterCount] = code;
      this.parameterCount += 1;
      return true;
    }
    if (between(code, 0x20, 0x3f)) {
      this.state = "csi-discard";
      return true;
    }
    this.state = "ground";
    if (!between(code, 0x40, 0x7e)) return false;
    if (code === 0x6d) this.emitSgr();
    return true;
  }

  private emitSgr(): void {
    this.output.unit(ESC);
    this.output.unit(0x5b);
    for (let index = 0; index < this.parameterCount; index += 1)
      this.output.unit(this.parameters[index] ?? 0);
    this.output.unit(0x6d);
  }

  private csiDiscard(code: number): boolean {
    if (between(code, 0x20, 0x3f)) return true;
    this.state = "ground";
    return between(code, 0x40, 0x7e);
  }

  private string(code: number): void {
    if (code === ESC) {
      this.state = "string-esc";
    } else if (code === 0x07 || code === 0x9c || code === 0x18 || code === 0x1a) {
      this.state = "ground";
    }
  }

  private stringEscape(code: number): boolean {
    if (code === 0x5c) {
      this.state = "ground";
      return true;
    }
    this.state = "esc";
    return false;
  }
}

/** One sanitizer per output stream: it carries the parse state from one chunk to the next. */
export function createTerminalSanitizer(): TerminalSanitizer {
  return new SequenceFilter();
}
