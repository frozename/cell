import { DeferError } from "./client-api.js";

/** One dispatched Server-Sent Events frame. `data` lines are joined with LF. */
export type SseFrame = {
  readonly event: string | undefined;
  readonly id: string | undefined;
  readonly data: string | undefined;
};

const LF = 0x0a;
const CR = 0x0d;
const empty = new Uint8Array(0);

type Lines = { pending: Uint8Array; skipLf: boolean; frameBytes: number; readonly max: number };
type Building = { event?: string; id?: string; data?: string[]; fields: number };

function concat(head: Uint8Array, tail: Uint8Array): Uint8Array {
  if (head.length === 0) return tail.slice();
  const joined = new Uint8Array(head.length + tail.length);
  joined.set(head);
  joined.set(tail, head.length);
  return joined;
}

function charge(lines: Lines, bytes: number): void {
  lines.frameBytes += bytes;
  if (lines.frameBytes > lines.max) throw new DeferError("transport");
}

// SSE lines end in CRLF, LF or CR, and a CRLF pair may straddle two chunks.
function* splitLines(lines: Lines, chunk: Uint8Array): Generator<Uint8Array> {
  let start = 0;
  for (const [index, byte] of chunk.entries()) {
    if (lines.skipLf) {
      lines.skipLf = false;
      if (byte === LF) {
        start = index + 1;
        continue;
      }
    }
    if (byte !== LF && byte !== CR) continue;
    const line = concat(lines.pending, chunk.subarray(start, index));
    lines.pending = empty;
    lines.skipLf = byte === CR;
    start = index + 1;
    charge(lines, line.length + 1);
    yield line;
  }
  lines.pending = concat(lines.pending, chunk.subarray(start));
  if (lines.frameBytes + lines.pending.length > lines.max) throw new DeferError("transport");
}

function setOnce(frame: Building, name: "event" | "id", value: string): void {
  if (frame[name] !== undefined) throw new DeferError("transport");
  frame[name] = value;
}

function applyField(frame: Building, line: string): void {
  if (line.startsWith(":")) return;
  const colon = line.indexOf(":");
  const name = colon < 0 ? line : line.slice(0, colon);
  const raw = colon < 0 ? "" : line.slice(colon + 1);
  const value = raw.startsWith(" ") ? raw.slice(1) : raw;
  switch (name) {
    case "event":
    case "id":
      setOnce(frame, name, value);
      break;
    case "data":
      (frame.data ??= []).push(value);
      break;
    case "retry":
      // The client owns its reconnect policy; a server retry hint carries no protocol meaning.
      return;
    default:
      throw new DeferError("transport");
  }
  frame.fields++;
}

/**
 * Decode an SSE byte stream into frames. Each frame, including its unfinished line, is capped at
 * `maxFrameBytes`. A trailing frame without its blank line is discarded, as the SSE grammar says.
 */
export async function* sseFrames(
  chunks: AsyncIterable<Uint8Array>,
  maxFrameBytes: number,
): AsyncGenerator<SseFrame, void, undefined> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const lines: Lines = { pending: empty, skipLf: false, frameBytes: 0, max: maxFrameBytes };
  let frame: Building = { fields: 0 };
  for await (const chunk of chunks) {
    for (const bytes of splitLines(lines, chunk)) {
      let line: string;
      try {
        line = decoder.decode(bytes);
      } catch {
        throw new DeferError("transport");
      }
      if (line !== "") {
        applyField(frame, line);
        continue;
      }
      lines.frameBytes = 0;
      if (frame.fields === 0) continue;
      yield { event: frame.event, id: frame.id, data: frame.data?.join("\n") };
      frame = { fields: 0 };
    }
  }
}
