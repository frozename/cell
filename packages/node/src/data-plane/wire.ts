import type { ReadableStreamDefaultReader } from "node:stream/web";

import { type RequestHeader, RequestHeaderSchema } from "@cell/contract";

import { maxHeaderValues, withinJsonBounds } from "./json-bounds.js";

export const maxLineBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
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
  }

  header(hold: HoldHeader): Promise<Uint8Array | undefined> {
    return this.withDeadline((end) => this.readHeader(end, hold));
  }

  private async readHeader(end: number, hold: HoldHeader): Promise<Uint8Array | undefined> {
    const line = new Bytes(maxLineBytes, hold);
    for (;;) {
      const chunk = await this.readBefore(end);
      if (chunk.done) return undefined;
      // Inspect only the allowed header and one delimiter byte, never scan into the body.
      const lfIndex = chunk.value.subarray(0, maxLineBytes - line.value().length + 1).indexOf(lf);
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

function isMember(json: string, end: number): boolean {
  let next = end;
  while (/\s/.test(json[next] ?? "")) next++;
  return json[next] === ":";
}

function stringEnd(text: string, start: number, delimiter: RegExp): number {
  delimiter.lastIndex = start + 1;
  for (let match = delimiter.exec(text); match !== null; match = delimiter.exec(text)) {
    if (match[0] === '"') return delimiter.lastIndex;
    delimiter.lastIndex++;
  }
  throw new TypeError("Invalid JSON string");
}

// Legitimate headers nest at most four levels deep; the margin is for additive schema growth.
export const maxJsonDepth = 8;

type Scan = {
  readonly json: string;
  readonly outerOnly: boolean;
  readonly scopes: (Set<unknown> | undefined)[];
  readonly token: RegExp;
  readonly delimiter: RegExp;
};

function openScope(scan: Scan, opener: string): boolean {
  const { scopes, outerOnly } = scan;
  if (scopes.length >= maxJsonDepth) return false;
  scopes.push(opener === "{" && (!outerOnly || scopes.length === 0) ? new Set() : undefined);
  return true;
}

function recordKey(scan: Scan, start: number): boolean {
  const end = stringEnd(scan.json, start, scan.delimiter);
  scan.token.lastIndex = end;
  const scope = scan.scopes.at(-1);
  if (scope === undefined || !isMember(scan.json, end)) return true;
  const key: unknown = JSON.parse(scan.json.slice(start, end));
  if (scope.has(key)) return false;
  scope.add(key);
  return true;
}

function visit(scan: Scan, match: RegExpExecArray): boolean {
  switch (match[0]) {
    case "{":
    case "[":
      return openScope(scan, match[0]);
    case "}":
    case "]":
      scan.scopes.pop();
      return true;
    default:
      return recordKey(scan, match.index);
  }
}

/**
 * Call only after JSON.parse has checked grammar; track decoded names, not raw spellings.
 * Returns false for a duplicate name or for nesting deeper than maxJsonDepth, so the
 * scope stack, and the key sets it holds, stay bounded whatever the input.
 */
export function uniqueJsonKeys(json: string, outerOnly: boolean): boolean {
  const scan: Scan = {
    json,
    outerOnly,
    scopes: [],
    token: /["{}[\]]/g,
    delimiter: /["\\]/g,
  };
  for (let match = scan.token.exec(json); match !== null; match = scan.token.exec(json)) {
    if (!visit(scan, match)) return false;
  }
  return true;
}

type ParsedLine = { readonly json: string; readonly header: RequestHeader };

/** An outer header that has been checked. Its arguments stay unparsed bytes until they are taken. */
export class RequestLine {
  readonly verb: RequestHeader["verb"];
  readonly execToken: string;
  private bytes: Uint8Array | undefined;

  constructor(bytes: Uint8Array, { verb, execToken }: RequestHeader) {
    this.bytes = bytes;
    this.verb = verb;
    this.execToken = execToken;
  }

  /** Parses the arguments once, letting go of the bytes. */
  take(): ParsedLine {
    if (this.bytes === undefined) throw new TypeError("The request line is already taken");
    const json = utf8.decode(this.bytes);
    this.bytes = undefined;
    return { json, header: RequestHeaderSchema.parse(JSON.parse(json)) };
  }
}

// Synchronous, so nothing parsed here outlives the call.
function checkLine(bytes: Uint8Array, command: string): RequestLine | undefined {
  if (!withinJsonBounds(bytes, maxHeaderValues(command), maxJsonDepth)) return undefined;
  const json = utf8.decode(bytes);
  const parsed = RequestHeaderSchema.safeParse(JSON.parse(json));
  if (!parsed.success || parsed.data.verb !== command || !uniqueJsonKeys(json, true))
    return undefined;
  return new RequestLine(bytes, parsed.data);
}

export async function readRequestLine(
  pipe: RequestPipe,
  command: string,
  hold: HoldHeader,
): Promise<RequestLine | "malformed" | "capacity"> {
  try {
    const bytes = await pipe.header(hold);
    return (bytes === undefined ? undefined : checkLine(bytes, command)) ?? "malformed";
  } catch (error) {
    return error instanceof HeaderBudgetExceeded ? "capacity" : "malformed";
  }
}
