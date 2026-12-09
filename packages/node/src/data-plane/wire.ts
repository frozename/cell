import type { ReadableStreamDefaultReader } from "node:stream/web";

import { type RequestHeader, RequestHeaderSchema } from "@cell/contract";

export const maxLineBytes = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lf = 10;

class Bytes {
  private data = new Uint8Array(0);
  private length = 0;
  private readonly cap: number;

  constructor(cap: number) {
    this.cap = cap;
  }

  append(chunk: Uint8Array): boolean {
    const needed = this.length + chunk.length;
    if (needed > this.cap) return false;
    if (needed > this.data.length) {
      const grown = new Uint8Array(
        Math.min(this.cap, Math.max(4096, needed, 2 * this.data.length)),
      );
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
  private pending: Uint8Array = new Uint8Array(0);

  constructor(stdin: ReadableStream<Uint8Array>) {
    this.reader = stdin.getReader();
  }

  async header(): Promise<string | undefined> {
    const line = new Bytes(maxLineBytes);
    for (;;) {
      const chunk = await this.reader.read();
      if (chunk.done) return undefined;
      // Inspect only the allowed header and one delimiter byte, never scan into the body.
      const lfIndex = chunk.value.subarray(0, maxLineBytes - line.value().length + 1).indexOf(lf);
      if (lfIndex === -1) {
        if (!line.append(chunk.value)) return undefined;
        continue;
      }
      if (!line.append(chunk.value.subarray(0, lfIndex))) return undefined;
      this.pending = chunk.value.subarray(lfIndex + 1);
      return utf8.decode(line.value());
    }
  }

  async body(length: number): Promise<Uint8Array | undefined> {
    const body = new Bytes(length);
    if (!body.append(this.pending)) return undefined;
    this.pending = new Uint8Array(0);
    for (;;) {
      const chunk = await this.reader.read();
      if (chunk.done) {
        const bytes = body.value();
        return bytes.length === length ? bytes : undefined;
      }
      if (!body.append(chunk.value)) return undefined;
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

/** Call only after JSON.parse has checked grammar; track decoded names, not raw spellings. */
export function uniqueJsonKeys(json: string, outerOnly: boolean): boolean {
  const stack: (Set<unknown> | undefined)[] = [];
  const token = /["{}[\]]/g;
  const delimiter = /["\\]/g;
  for (let match = token.exec(json); match !== null; match = token.exec(json)) {
    switch (match[0]) {
      case "{":
        stack.push(!outerOnly || stack.length === 0 ? new Set() : undefined);
        break;
      case "[":
        stack.push(undefined);
        break;
      case "}":
      case "]":
        stack.pop();
        break;
      default: {
        const end = stringEnd(json, match.index, delimiter);
        token.lastIndex = end;
        const object = stack.at(-1);
        if (object === undefined || !isMember(json, end)) break;
        const key: unknown = JSON.parse(json.slice(match.index, end));
        if (object.has(key)) return false;
        object.add(key);
      }
    }
  }
  return true;
}

export async function readHeader(
  pipe: RequestPipe,
  command: string,
): Promise<
  | {
      readonly json: string;
      readonly header: RequestHeader;
    }
  | undefined
> {
  try {
    const json = await pipe.header();
    if (json === undefined) return undefined;
    const decoded: unknown = JSON.parse(json);
    const parsed = RequestHeaderSchema.safeParse(decoded);
    if (!parsed.success || parsed.data.verb !== command || !uniqueJsonKeys(json, true))
      return undefined;
    return { json, header: parsed.data };
  } catch {
    return undefined;
  }
}
