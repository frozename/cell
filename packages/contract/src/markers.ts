import { outputLines } from "./output-lines.js";
import { type DeferReason, DeferReasonSchema } from "./schemas/index.js";
import { cliPrefixes, hasCliPrefix } from "./schemas/text.js";

const BUN_COMMANDS = new Set(
  "a add audit auth build bun c check ci cloud completions config create dedupe deploy discord exec fuzzilli getcompletes help i info init install link list login logout outdated patch patch-commit pm prune publish r remove repl rm run test uninstall unlink up update upgrade use whoami why x".split(
    " ",
  ),
);

// The longest name Linux filesystems store is 255 bytes, and no name has more UTF-16 units than
// bytes, so the bound never shortens the name of a program that ran.
const maxTokenLength = 255;

// A scan from the end, because an end-anchored pattern retries at every separator before it.
function basename(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  if (end === 0) return path.slice(0, 1);
  return path.slice(path.lastIndexOf("/", end - 1) + 1, end);
}

export function formatTimeoutMarker(argv: readonly [string, ...string[]], seconds: number): string {
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new RangeError("Timeout seconds must be a positive safe integer");
  }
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
  return `sandbox-exec: ${encodeToken(token.slice(0, maxTokenLength))} timed out after ${String(seconds)}s`;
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
  return hasCliPrefix(line) ? ` ${line}` : line;
}

const blockUnits = 64 * 1024;

/**
 * The text with `neutralizeChildLine` applied to each line, without a list of the lines. A
 * replacement holds a record of each match until its end, so it runs over one block at a time.
 */
export function neutralizeChildText(text: string): string {
  const blocks: string[] = [];
  let changed = false;
  let start = 0;
  // Every block but the first starts with the LF before its first line, so no match spans two.
  for (let end = 0; end !== text.length; start = end) {
    const next = text.indexOf("\n", start + blockUnits);
    end = next === -1 ? text.length : next;
    const block = text.slice(start, end);
    const neutral = neutralizeLaterLines(block);
    changed ||= neutral !== block;
    blocks.push(neutral);
  }
  return neutralizeChildLine(changed ? blocks.join("") : text);
}

/** Neutralizes every line of the block that follows an LF in it. */
function neutralizeLaterLines(block: string): string {
  return cliPrefixes.reduce(
    (result, prefix) => result.replaceAll(`\n${prefix}`, `\n ${prefix}`),
    block,
  );
}

export function formatDeferMarker(reason: DeferReason): string {
  return `llamactl sandbox: DEFER ${DeferReasonSchema.parse(reason)}`;
}

export type Marker = { kind: "defer"; reason: DeferReason } | { kind: "timeout" };

export function parseMarkers(
  stderr: string,
  rc: number,
): { marker: Marker | null; cacheHit: boolean | undefined } {
  let marker: Marker | null = null;
  let cacheHit: boolean | undefined;
  for (const line of outputLines(stderr)) {
    marker ??= parseResultMarker(line, rc);
    if (cacheHit === undefined) {
      const value = /^llamactl sandbox: CACHE_HIT ([01])\r?$/.exec(line)?.[1];
      if (value !== undefined) cacheHit = value === "1";
    }
    if (marker !== null && cacheHit !== undefined) break;
  }
  return { marker, cacheHit };
}

function parseResultMarker(line: string, rc: number): Marker | null {
  if (rc === 75) {
    const defer = /^llamactl sandbox: DEFER ([A-Za-z][A-Za-z0-9_]*)$/.exec(line);
    const reason = DeferReasonSchema.safeParse(defer?.[1]);
    if (reason.success) return { kind: "defer", reason: reason.data };
  }
  if (rc === 124 && isTimeoutLine(line)) return { kind: "timeout" };
  return null;
}

function isTimeoutLine(line: string): boolean {
  // `.` would not match CR, U+2028 or U+2029, which end no line and may stand in the token.
  const match = /^sandbox-exec: ([^\n]+) timed out after ([1-9][0-9]*)s$/.exec(line);
  const token = match?.[1];
  if (token === undefined || !Number.isSafeInteger(Number(match?.[2]))) return false;
  try {
    const decoded: unknown = JSON.parse(`"${token}"`);
    return typeof decoded === "string" && encodeToken(decoded) === token;
  } catch {
    return false;
  }
}
