import { DeferError } from "./client-api.js";

/** One dispatched Server-Sent Events frame. `data` lines are joined with LF. */
export type SseFrame = {
  readonly event: string | undefined;
  readonly id: string | undefined;
  readonly data: string | undefined;
};

const LF = 0x0a;
const CR = 0x0d;
const BOM = "\uFEFF";

type Lines = {
  readonly pending: Uint8Array[];
  pendingBytes: number;
  skipLf: boolean;
  started: boolean;
  frameBytes: number;
  readonly max: number;
};
type Building = { event?: string; id?: string; data?: string[]; fields: number };

// Parts of an unfinished line are kept apart and joined once, so a long line costs linear time.
function takeLine(lines: Lines, tail: Uint8Array): Uint8Array {
  const joined = new Uint8Array(lines.pendingBytes + tail.length);
  let offset = 0;
  for (const part of [...lines.pending, tail]) {
    joined.set(part, offset);
    offset += part.length;
  }
  lines.pending.length = 0;
  lines.pendingBytes = 0;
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
    const line = takeLine(lines, chunk.subarray(start, index));
    lines.skipLf = byte === CR;
    start = index + 1;
    charge(lines, line.length + 1);
    yield line;
  }
  const rest = chunk.slice(start);
  lines.pending.push(rest);
  lines.pendingBytes += rest.length;
  if (lines.frameBytes + lines.pendingBytes > lines.max) throw new DeferError("transport");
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

function decodeLine(decoder: TextDecoder, lines: Lines, bytes: Uint8Array): string {
  let line: string;
  try {
    line = decoder.decode(bytes);
  } catch {
    throw new DeferError("transport");
  }
  // The SSE grammar strips one byte order mark at the start of the stream, and only there.
  const first = !lines.started;
  lines.started = true;
  return first && line.startsWith(BOM) ? line.slice(BOM.length) : line;
}

function dispatched(frame: Building): SseFrame {
  // An empty event value means the default type, which this profile reads as no event field.
  const event = frame.event === "" ? undefined : frame.event;
  return { event, id: frame.id, data: frame.data?.join("\n") };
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
  const lines: Lines = {
    pending: [],
    pendingBytes: 0,
    skipLf: false,
    started: false,
    frameBytes: 0,
    max: maxFrameBytes,
  };
  let frame: Building = { fields: 0 };
  for await (const chunk of chunks) {
    for (const bytes of splitLines(lines, chunk)) {
      const line = decodeLine(decoder, lines, bytes);
      if (line !== "") {
        applyField(frame, line);
        continue;
      }
      lines.frameBytes = 0;
      if (frame.fields === 0) continue;
      yield dispatched(frame);
      frame = { fields: 0 };
    }
  }
}
