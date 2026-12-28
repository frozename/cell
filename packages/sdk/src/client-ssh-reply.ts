import {
  decodeDataPlaneError,
  type ExecRequest,
  finalLineStart,
  formatTimeoutMarker,
  parseRcTrailer,
} from "@cell/contract";

import { DeferError, type RunClientDependencies } from "./client-api.js";
import { wireText } from "./client-state.js";
import { maxLineBytes } from "./client-stream.js";
import { isNodeTimeout } from "./exit.js";
import { decodeWireJson } from "./json.js";

const outputLimit = "@@SANDBOX-OUTPUT-LIMIT@@";
// Column 0 is a position not preceded by a character other than LF; the `m` flag would add other
// line ends. The backslash is the one the node put before a child line that starts like a protocol line or with a backslash.
const childEscape = /(?<![^\n])\\(?=\\|@@SANDBOX-|sandbox-exec: )/g;
const childText = new TextDecoder("utf-8", { ignoreBOM: true });

export type SshReply = {
  readonly rc: number;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly sent: boolean;
};

/** Decode the lines before the final protocol lines; the text is empty or ends with LF. */
function childStderr(lines: string): string {
  const start = finalLineStart(lines);
  const child = lines.slice(start) === `${outputLimit}\n` ? lines.slice(0, start) : lines;
  return child.replaceAll(childEscape, "");
}

function readError(reply: SshReply, stderr: string, executing: boolean): void {
  if (reply.rc === 255 && reply.stdout.length === 0 && reply.stderr.length === 0) {
    throw new DeferError(executing ? "transport" : "ssh");
  }
  const error = decodeDataPlaneError(stderr, reply.rc);
  if (error === undefined) return;
  const lines = stderr.slice(0, finalLineStart(stderr));
  if (!executing && (reply.stdout.length !== 0 || lines.length !== 0)) {
    throw new DeferError("transport");
  }
  const reason =
    error.code === "tool_missing"
      ? "ToolchainMissing"
      : error.code === "preempted"
        ? "preempted"
        : "client_error";
  throw new DeferError(
    reason,
    executing
      ? {
          stdout: childText.decode(reply.stdout),
          stderr: childStderr(lines),
        }
      : {},
    error.code,
  );
}

export function structuredLine(reply: SshReply): string {
  readError(reply, childText.decode(reply.stderr), false);
  if (
    reply.rc !== 0 ||
    !reply.sent ||
    reply.stderr.length !== 0 ||
    reply.stdout.length > maxLineBytes + 1
  ) {
    throw new DeferError("transport");
  }
  try {
    const text = wireText.decode(reply.stdout);
    const head = text.slice(0, -1);
    if (
      !text.endsWith("\n") ||
      head.includes("\n") ||
      head.includes("\r") ||
      head !== head.trim()
    ) {
      throw new DeferError("transport");
    }
    return text;
  } catch {
    throw new DeferError("transport");
  }
}

export function structured<T>(reply: SshReply, schema: { parse(value: unknown): T }): T {
  const line = structuredLine(reply);
  try {
    return schema.parse(decodeWireJson(line));
  } catch {
    throw new DeferError("transport");
  }
}

function exactTimeout(bytes: Uint8Array, request: ExecRequest): boolean {
  const trailer = bytes.lastIndexOf(10, bytes.length - 2) + 1;
  if (trailer < 2) return false;
  const marker = bytes.lastIndexOf(10, trailer - 2) + 1;
  const expected = formatTimeoutMarker(request.args.argv, request.args.timeoutS) + "\n";
  return Buffer.from(bytes.subarray(marker, trailer)).equals(Buffer.from(expected));
}

/** Child stdout and stderr use lossy UTF-8 decoding because the reply carries strings. */
export type ExecReply = Awaited<
  ReturnType<Awaited<ReturnType<RunClientDependencies["connect"]>>["exec"]>
>;

export function execReply(reply: SshReply, request: ExecRequest): ExecReply {
  const stderr = childText.decode(reply.stderr);
  readError(reply, stderr, true);
  const trailer = finalLineStart(stderr);
  const status = parseRcTrailer(stderr.slice(trailer));
  const timing = isNodeTimeout(reply.rc, stderr, request.args.argv, request.args.timeoutS);
  if (
    !reply.sent ||
    timing.kind === "transport-error" ||
    status === undefined ||
    !Number.isFinite(status.secs) ||
    !Number.isFinite(status.cpuS)
  ) {
    throw new DeferError("transport");
  }
  const timedOut = timing.kind === "timeout";
  if (timedOut && !exactTimeout(reply.stderr, request)) throw new DeferError("transport");
  const beforeTrailer = stderr.slice(0, trailer);
  const child = timedOut ? beforeTrailer.slice(0, finalLineStart(beforeTrailer)) : beforeTrailer;
  return {
    rc: reply.rc,
    timedOut,
    stdout: childText.decode(reply.stdout),
    stderr: childStderr(child),
  };
}
