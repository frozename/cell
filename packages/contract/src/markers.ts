const BUN_COMMANDS = new Set(
  "a add audit auth build bun c check ci cloud completions config create dedupe deploy discord exec fuzzilli getcompletes help i info init install link list login logout outdated patch patch-commit pm prune publish r remove repl rm run test uninstall unlink up update upgrade use whoami why x".split(
    " ",
  ),
);

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || (path.startsWith("/") ? "/" : "");
}

export function formatTimeoutMarker(argv: readonly [string, ...string[]], seconds: number): string {
  let token = basename(argv[0]);
  const next = argv[1];
  if (
    (token === "bun" || token === "bunx") &&
    next !== undefined &&
    next.length > 0 &&
    !next.startsWith("-") &&
    !BUN_COMMANDS.has(next)
  ) {
    token = basename(next);
  }
  return `sandbox-exec: ${encodeToken(token)} timed out after ${String(seconds)}s`;
}

function encodeToken(token: string): string {
  return JSON.stringify(token)
    .slice(1, -1)
    .replaceAll(
      /[\u007f-\u009f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
}

export function neutralizeChildLine(line: string): string {
  const prefixes = ["llamactl sandbox: ", "sandbox-exec: ", "testhost-run: ", "testhost-exec: "];
  return prefixes.some((prefix) => line.startsWith(prefix)) ? ` ${line}` : line;
}

export function formatDeferMarker(reason: string): string {
  return `llamactl sandbox: DEFER ${reason}`;
}

export type Marker = { kind: "defer"; reason: string } | { kind: "timeout" };

export function parseMarkers(stderr: string, rc: number): Marker | null {
  for (const line of stderr.split("\n")) {
    if (rc === 75) {
      const defer = /^llamactl sandbox: DEFER ([A-Za-z][A-Za-z0-9_]*)$/.exec(line);
      if (defer?.[1] !== undefined) return { kind: "defer", reason: defer[1] };
    }
    if (rc === 124 && isTimeoutLine(line)) return { kind: "timeout" };
  }
  return null;
}

function isTimeoutLine(line: string): boolean {
  const match = /^sandbox-exec: (.+) timed out after (?:0|[1-9][0-9]*)s$/.exec(line);
  const token = match?.[1];
  if (token === undefined) return false;
  try {
    const decoded: unknown = JSON.parse(`"${token}"`);
    return typeof decoded === "string" && encodeToken(decoded) === token;
  } catch {
    return false;
  }
}
