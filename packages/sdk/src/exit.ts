import {
  finalLineStart,
  formatTimeoutMarker,
  outputLines,
  parseMarkers,
  parseRcTrailer,
  protocolStart,
} from "@cell/contract";

export type CheckClass = "test" | "typecheck" | "lint" | "build";
export type Verdict =
  | { readonly ran: true; readonly timedOut: boolean }
  | { readonly ran: false; readonly reason: string };
export type RunnerCase = "disabled" | "client_missing" | "signaled" | "deadline" | "abort";

/** Interpret runner-owned outcomes before consulting the CLI exit interpreter. */
export function interpretRunner(outcome: RunnerCase): Verdict {
  switch (outcome) {
    case "disabled":
      return { ran: false, reason: "disabled" };
    case "client_missing":
      return { ran: false, reason: "spawn_failed" };
    case "signaled":
      return { ran: false, reason: "client_signaled" };
    case "deadline":
      return { ran: true, timedOut: true };
    case "abort":
      return { ran: true, timedOut: false };
  }
}

export type NodeTimeoutResult =
  | { readonly kind: "timeout" }
  | { readonly kind: "not-timeout" }
  | { readonly kind: "transport-error"; readonly reason: string };

type ProtocolScan = { readonly candidates: number; readonly last: string };

/** Undefined when a protocol line other than one output-limit line, in its place, precedes the trailer. */
function scanProtocol(text: string): ProtocolScan | undefined {
  let candidates = 0;
  let last = "";
  let afterLimit: number | undefined;
  for (const line of outputLines(text)) {
    last = line;
    if (afterLimit !== undefined) afterLimit += 1;
    if (line.startsWith("sandbox-exec: ")) candidates += 1;
    if (!line.startsWith("@@SANDBOX-")) continue;
    if (afterLimit !== undefined || line !== "@@SANDBOX-OUTPUT-LIMIT@@") return undefined;
    afterLimit = 0;
  }
  return afterLimit === undefined || afterLimit === candidates ? { candidates, last } : undefined;
}

/** Validate protocol framing and the node's timeout line. */
export function isNodeTimeout(
  rc: number,
  stderr: string,
  argv: readonly [string, ...string[]],
  seconds: number,
): NodeTimeoutResult {
  const end = finalLineStart(stderr);
  const trailer = parseRcTrailer(stderr.slice(end));
  if (trailer?.rc !== rc) {
    return { kind: "transport-error", reason: "invalid RC trailer" };
  }
  const before = stderr.slice(0, end);
  const protocol = before.slice(protocolStart(before));
  if (protocol === "") return { kind: "not-timeout" };
  const body = scanProtocol(protocol.slice(0, -1));
  if (body === undefined) {
    return { kind: "transport-error", reason: "invalid protocol line ordering" };
  }
  if (body.candidates === 0) return { kind: "not-timeout" };
  if (body.candidates !== 1 || body.last !== formatTimeoutMarker(argv, seconds) || rc !== 124) {
    return { kind: "transport-error", reason: "invalid timeout marker" };
  }
  return { kind: "timeout" };
}

function legacyFailure(stderr: string): string | undefined {
  const clean = stderr
    .split(String.fromCharCode(27))
    .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;]*m/, "")))
    .join("");
  const lines = clean.split("\n");
  const first = lines.find((line) => line !== "" && !line.startsWith("testhost-run: ")) ?? "";
  if (
    (first.includes("python") && first.includes(": can't open file ")) ||
    first.startsWith("Fatal Python error:") ||
    first.startsWith("PermissionError:")
  )
    return "spawn_failed";
  if (
    first === "Traceback (most recent call last):" &&
    clean.includes('File "<frozen ') &&
    !/File "(?!<frozen )/.test(clean)
  )
    return "spawn_failed";
  const trace = lines.lastIndexOf("Traceback (most recent call last):");
  const frame = lines[trace + 1] ?? "";
  const last = lines.filter((line) => line !== "").at(-1) ?? "";
  if (
    trace >= 0 &&
    frame.trimStart().startsWith('File "') &&
    frame.includes('/testhost-run",') &&
    ((last.split(":")[0] ?? "").endsWith("Error") ||
      (last.split(":")[0] ?? "").endsWith("Exception"))
  )
    return "client_crashed";
  return undefined;
}

/** The patterns use `[^\n]`, because `.` does not match CR, U+2028 or U+2029, which end no line. */
function firstLineMatch(text: string, pattern: RegExp): RegExpExecArray | undefined {
  for (const line of outputLines(text)) {
    const match = pattern.exec(line);
    if (match !== null) return match;
  }
  return undefined;
}

/** Interpret CLI stderr and exit code; an omitted class uses the union of documented codes. */
function interpretDefer(stderr: string): Verdict {
  const rc = 75;
  const { marker } = parseMarkers(stderr, rc);
  if (marker?.kind === "defer") return { ran: false, reason: `defer:${marker.reason}` };
  const legacy = firstLineMatch(stderr, /^testhost-run: DEFER ([^\n]*[^\r\n])\r?$/);
  if (legacy?.[1] !== undefined) return { ran: false, reason: `defer:${legacy[1].trim()}` };
  if (
    firstLineMatch(stderr, /^testhost-run: heavy-job lock [^\n]* not acquired within /) !==
    undefined
  )
    return { ran: false, reason: "lock_not_acquired" };
  return { ran: false, reason: "not_run" };
}

export function interpretExit(rc: number, stderr: string, checkClass?: CheckClass): Verdict {
  if (rc === 75) return interpretDefer(stderr);
  if (rc === 64) return { ran: false, reason: "usage" };
  if (
    rc === 124 &&
    (parseMarkers(stderr, rc).marker?.kind === "timeout" ||
      firstLineMatch(stderr, /^testhost-exec: [^\n]+ timed out after [1-9][0-9]*s\r?$/) !==
        undefined)
  )
    return { ran: true, timedOut: true };
  if (rc === 127 && stderr === "") return { ran: false, reason: "spawn_failed" };
  const failure = legacyFailure(stderr);
  if (failure !== undefined) return { ran: false, reason: failure };
  if (rc === 0 || rc === 1 || (rc === 2 && checkClass !== "test"))
    return { ran: true, timedOut: false };
  return { ran: false, reason: `unexpected_exit:${String(rc)}` };
}
