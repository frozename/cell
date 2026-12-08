import { formatTimeoutMarker, parseMarkers } from "@cell/contract";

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

/** Validate the node's timeout line against the exact command and effective timeout. */
export function isNodeTimeout(
  rc: number,
  stderr: string,
  argv: readonly [string, ...string[]],
  seconds: number,
): boolean {
  return rc === 124 && stderr.split("\n").slice(0, -1).includes(formatTimeoutMarker(argv, seconds));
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

/** Interpret CLI stderr and exit code; an omitted class uses the union of documented codes. */
function interpretDefer(stderr: string): Verdict {
  const rc = 75;
  const marker = parseMarkers(stderr, rc);
  if (marker?.kind === "defer") return { ran: false, reason: `defer:${marker.reason}` };
  const legacy = /^testhost-run: DEFER (.+)$/m.exec(stderr);
  if (legacy?.[1] !== undefined) return { ran: false, reason: `defer:${legacy[1].trim()}` };
  if (/^testhost-run: heavy-job lock .* not acquired within /m.test(stderr))
    return { ran: false, reason: "lock_not_acquired" };
  return { ran: false, reason: "not_run" };
}

export function interpretExit(rc: number, stderr: string, checkClass?: CheckClass): Verdict {
  if (rc === 75) return interpretDefer(stderr);
  if (rc === 64) return { ran: false, reason: "usage" };
  if (
    rc === 124 &&
    (parseMarkers(stderr, rc)?.kind === "timeout" ||
      /^testhost-exec: .+ timed out after [1-9][0-9]*s$/m.test(stderr))
  )
    return { ran: true, timedOut: true };
  if (rc === 127 && stderr === "") return { ran: false, reason: "spawn_failed" };
  const failure = legacyFailure(stderr);
  if (failure !== undefined) return { ran: false, reason: failure };
  if (rc === 0 || rc === 1 || (rc === 2 && checkClass !== "test"))
    return { ran: true, timedOut: false };
  return { ran: false, reason: `unexpected_exit:${String(rc)}` };
}
