import type { ReadableStreamDefaultReader } from "node:stream/web";

import { maxExecTokenLength, type RequestHeader, RequestHeaderSchema } from "@cell/contract";

import { entryNames, jsonReader } from "../untrusted-json.js";
import { type HeaderLimits, headerLimits } from "./header-limits.js";
import { readHeaderLine } from "./header-turns.js";

const lf = 10;
const defaultReadDeadlineMs = 60_000;
const defaultBodyMinBytesPerSecond = 1024 * 1024;
const defaultBodyRateGraceMs = 5_000;

export class ReadDeadlineExceeded extends Error {}
class HeaderBudgetExceeded extends Error {}

/** Told the bytes about to be allocated for the header line; false refuses the request. */
type HoldHeader = (allocated: number) => boolean;

class Bytes {
  private data = new Uint8Array(0);
  private length = 0;
  private readonly cap: number;
  private readonly hold: HoldHeader;

  constructor(cap: number, hold: HoldHeader) {
    this.cap = cap;
    this.hold = hold;
  }

  append(chunk: Uint8Array): boolean {
    const needed = this.length + chunk.length;
    if (needed > this.cap) return false;
    if (needed > this.data.length) {
      const allocated = Math.min(this.cap, Math.max(4096, needed, 2 * this.data.length));
      if (!this.hold(allocated)) throw new HeaderBudgetExceeded();
      const grown = new Uint8Array(allocated);
      grown.set(this.data);
      this.data = grown;
    }
    this.data.set(chunk, this.length);
    this.length = needed;
    return true;
  }

  value(): Uint8Array {
    return this.data.subarray(0, this.length);
  }
}

export class RequestPipe {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly readDeadlineMs: number;
  private readonly bodyMinBytesPerSecond: number;
  private readonly bodyRateGraceMs: number;
  private pending: Uint8Array | undefined;
  private broken = false;

  constructor(
    stdin: ReadableStream<Uint8Array>,
    readDeadlineMs = defaultReadDeadlineMs,
    bodyMinBytesPerSecond = defaultBodyMinBytesPerSecond,
    bodyRateGraceMs = defaultBodyRateGraceMs,
  ) {
    this.reader = stdin.getReader();
    this.readDeadlineMs = readDeadlineMs;
    this.bodyMinBytesPerSecond = bodyMinBytesPerSecond;
    this.bodyRateGraceMs = bodyRateGraceMs;
    this.reader.closed.catch(() => {
      this.broken = true;
    });
  }

  /** Whether the input has failed, which is known without reading it. */
  get failed(): boolean {
    return this.broken;
  }

  /** Reads a line of at most `maxBytes`, or gives undefined for a longer or unfinished one. */
  header(maxBytes: number, hold: HoldHeader): Promise<Uint8Array | undefined> {
    return this.withDeadline((end) => this.readHeader(end, maxBytes, hold));
  }

  private async readHeader(
    end: number,
    maxBytes: number,
    hold: HoldHeader,
  ): Promise<Uint8Array | undefined> {
    const line = new Bytes(maxBytes, hold);
    for (;;) {
      const chunk = await this.readBefore(end);
      if (chunk.done) return undefined;
      // Inspect only the allowed header and one delimiter byte, never scan into the body.
      const lfIndex = chunk.value.subarray(0, maxBytes - line.value().length + 1).indexOf(lf);
      if (lfIndex === -1) {
        if (!line.append(chunk.value)) return undefined;
        continue;
      }
      if (!line.append(chunk.value.subarray(0, lfIndex))) return undefined;
      // An empty view would keep the whole chunk while the end of input is awaited.
      this.pending =
        lfIndex + 1 === chunk.value.length ? undefined : chunk.value.subarray(lfIndex + 1);
      return line.value();
    }
  }

  body(length: number): Promise<Uint8Array | undefined> {
    return this.withDeadline((end) => this.readBodyWithinRate(length, end));
  }

  private async readBodyWithinRate(length: number, end: number): Promise<Uint8Array | undefined> {
    const start = performance.now();
    const progress = { received: this.pending?.length ?? 0 };
    const violation = Promise.withResolvers<never>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = (): void => {
      if (progress.received >= length) return;
      const required = Math.min(
        length,
        (this.bodyMinBytesPerSecond * (performance.now() - start - this.bodyRateGraceMs)) / 1000,
      );
      if (progress.received < required) {
        violation.reject(new ReadDeadlineExceeded());
        return;
      }
      // Next instant at which the current byte count would drop below the rate floor.
      timer = setTimeout(
        check,
        Math.max(
          0,
          start +
            this.bodyRateGraceMs +
            ((progress.received + 1) * 1000) / this.bodyMinBytesPerSecond -
            performance.now(),
        ),
      );
    };
    timer = setTimeout(check, this.bodyRateGraceMs);
    try {
      return await Promise.race([this.readBody(length, end, progress), violation.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readBody(
    length: number,
    end: number,
    progress: { received: number },
  ): Promise<Uint8Array | undefined> {
    let offset = this.pending?.length ?? 0;
    if (offset > length) return undefined;
    progress.received = offset;
    const body = new Uint8Array(length);
    if (this.pending !== undefined) body.set(this.pending);
    this.pending = undefined;
    for (;;) {
      const chunk = await this.readBefore(end);
      if (chunk.done) return offset === length ? body : undefined;
      if (chunk.value.length > length - offset) return undefined;
      body.set(chunk.value, offset);
      offset += chunk.value.length;
      progress.received = offset;
    }
  }

  private async readBefore(
    end: number,
  ): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
    const chunk = await this.reader.read();
    // A continuously readable stream can keep the timer from running.
    if (performance.now() >= end) throw new ReadDeadlineExceeded();
    return chunk;
  }

  private async withDeadline<T>(read: (end: number) => Promise<T>): Promise<T> {
    const end = performance.now() + this.readDeadlineMs;
    const timeout = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      timeout.reject(new ReadDeadlineExceeded());
    }, this.readDeadlineMs);
    try {
      return await Promise.race([read(end), timeout.promise]);
    } catch (error) {
      if (error instanceof ReadDeadlineExceeded) {
        // Transport cancellation must not extend the deadline.
        void this.reader.cancel().catch(() => undefined);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.reader.releaseLock();
  }
}

/** Every property name in the arguments of a verb the node implements. */
const argumentNames = [
  ...["execId", "argv", "cwd", "timeoutS", "outputMaxBytes", "stdin", "sig"],
  ...["manifest", ...entryNames, "planId", "bytes", "head"],
  ...["lockfileDigest", "bun", "gitContext", "dirty"],
];
/** Given to every reader of a header, which prepares the names once for the same lists. */
const headerNames = {
  names: ["verb", "execToken", "args", ...argumentNames],
  maps: ["env"],
  texts: ["verb", "execToken"],
};
// One UTF-16 unit takes at most the six bytes of an escape, so every longer token is too long.
const maxTextBytes = 6 * maxExecTokenLength;

// Turning a number into its value is one step. The exact decimal form of any number fits.
const maxNumberBytes = 1100;

/** An outer header that has been checked. Its arguments stay unparsed bytes until they are taken. */
export class RequestLine {
  readonly verb: RequestHeader["verb"];
  readonly execToken: string;
  /** Whether an object inside the arguments repeats a name. */
  readonly repeatedName: boolean;
  private bytes: Uint8Array | undefined;

  constructor(bytes: Uint8Array, { verb, execToken }: RequestHeader, repeatedName: boolean) {
    this.bytes = bytes;
    this.repeatedName = repeatedName;
    this.verb = verb;
    this.execToken = execToken;
  }

  /**
   * Builds the arguments once, letting go of the bytes. The environment is given as JsonEntries.
   * Gives undefined if `ended` answers true before a long line is read to its end.
   */
  async take(ended: () => boolean): Promise<RequestHeader | undefined> {
    const { bytes } = this;
    if (bytes === undefined) throw new TypeError("The request line is already taken");
    this.bytes = undefined;
    const reader = jsonReader(bytes, {
      mode: "build",
      // The check has counted them, and has refused long numbers.
      values: Infinity,
      ...headerNames,
    });
    const finding = await readHeaderLine(bytes.length, (most) => reader.step(most), ended);
    return finding === undefined ? undefined : RequestHeaderSchema.parse(reader.value);
  }
}

/** Only the verb and the token become text: the token has not been verified yet. */
async function checkLine(
  bytes: Uint8Array,
  command: string,
  { values }: HeaderLimits,
  ended: () => boolean,
): Promise<RequestLine | undefined> {
  const reader = jsonReader(bytes, {
    mode: "check",
    values,
    ...headerNames,
    textBytes: maxTextBytes,
    numberBytes: maxNumberBytes,
  });
  const finding = await readHeaderLine(bytes.length, (most) => reader.step(most), ended);
  if (finding === undefined || finding === "refused") return undefined;
  const parsed = RequestHeaderSchema.safeParse(reader.value);
  if (!parsed.success || parsed.data.verb !== command) return undefined;
  return new RequestLine(bytes, parsed.data, finding === "repeatedName");
}

export async function readRequestLine(
  pipe: RequestPipe,
  command: string,
  hold: HoldHeader,
): Promise<RequestLine | "malformed" | "capacity"> {
  try {
    const limits = headerLimits(command);
    const bytes = await pipe.header(limits.bytes, hold);
    if (bytes === undefined) return "malformed";
    return (await checkLine(bytes, command, limits, () => pipe.failed)) ?? "malformed";
  } catch (error) {
    return error instanceof HeaderBudgetExceeded ? "capacity" : "malformed";
  }
}
