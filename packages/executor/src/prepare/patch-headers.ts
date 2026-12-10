import { isConfinedPatchPath } from "./patch-path.js";
import { PrepareInputError } from "./types.js";

const oldHeader = "--- ";
const newHeader = "+++ ";
const gitHeader = "diff --git ";
const extendedHeaders = ["rename from ", "rename to ", "copy from ", "copy to "];
const nullPath = "/dev/null";
const digits = /^\d+$/u;
const timestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[.\d]{0,10} [+-]\d{4}$/u;

function invalidHeader(): PrepareInputError {
  return new PrepareInputError("Invalid patch header or target");
}

function validateTarget(target: string): void {
  // Targets are relative to the patched package directory, not the workspace root.
  if (!isConfinedPatchPath(target) || target.includes('"') || target.includes("\t"))
    throw invalidHeader();
}

function prefixedTarget(path: string, prefix: string): void {
  if (!path.startsWith(prefix)) throw invalidHeader();
  validateTarget(path.slice(prefix.length));
}

function validateGitHeader(line: string): void {
  const paths = line.slice(gitHeader.length);
  const divider = paths.indexOf(" b/");
  if (divider === -1 || divider !== paths.lastIndexOf(" b/")) throw invalidHeader();
  prefixedTarget(paths.slice(0, divider), "a/");
  prefixedTarget(paths.slice(divider + 1), "b/");
}

function unifiedPath(line: string, header: string): string {
  const field = line.slice(header.length);
  const tab = field.indexOf("\t");
  if (tab < 0) return field;
  const suffix = field.slice(tab + 1);
  if (suffix !== "" && !timestamp.test(suffix)) throw invalidHeader();
  return field.slice(0, tab);
}

function validateUnifiedPair(oldLine: string, newLine: string | undefined): void {
  if (newLine?.startsWith(newHeader) !== true) throw invalidHeader();
  const oldPath = unifiedPath(oldLine, oldHeader);
  const newPath = unifiedPath(newLine, newHeader);
  if (oldPath === nullPath && newPath === nullPath) throw invalidHeader();
  if (oldPath !== nullPath) prefixedTarget(oldPath, "a/");
  if (newPath !== nullPath) prefixedTarget(newPath, "b/");
}

function rangeCount(range: string | undefined, prefix: string): number | undefined {
  if (range?.startsWith(prefix) !== true) return undefined;
  const [start, count = "1", extra] = range.slice(1).split(",");
  if (start === undefined || extra !== undefined || !digits.test(start) || !digits.test(count))
    return undefined;
  const value = Number(count);
  return Number.isSafeInteger(value) ? value : undefined;
}

function hunkBodyEnd(
  lines: readonly string[],
  start: number,
  oldCount: number,
  newCount: number,
): number {
  let old = oldCount;
  let next = newCount;
  let at = start;
  // Deleted and inserted content can begin with the same bytes as a file header.
  while (old > 0 || next > 0) {
    const line = lines[at];
    if (line === undefined) break;
    if (line === "\\ No newline at end of file") {
      at += 1;
      continue;
    }
    switch (line.charAt(0)) {
      case " ":
        old -= 1;
        next -= 1;
        break;
      case "-":
        old -= 1;
        break;
      case "+":
        next -= 1;
        break;
      default:
        return at;
    }
    if (old < 0 || next < 0) break;
    at += 1;
  }
  return at;
}

function skipHunk(lines: readonly string[], at: number, line: string): number {
  const [, oldRange, newRange, divider] = line.split(" ", 4);
  if (divider !== "@@") return at;
  const oldCount = rangeCount(oldRange, "-");
  const newCount = rangeCount(newRange, "+");
  if (oldCount === undefined || newCount === undefined) return at;
  return hunkBodyEnd(lines, at + 1, oldCount, newCount) - 1;
}

function validateExtendedHeader(line: string): void {
  const extended = extendedHeaders.find((prefix) => line.startsWith(prefix));
  if (extended !== undefined) validateTarget(line.slice(extended.length));
}

export function validatePatchHeaders(text: string): void {
  const lines = text.split(/\r?\n/u);
  let found = false;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? "";
    if (line.startsWith(gitHeader)) {
      validateGitHeader(line);
      found = true;
    } else if (line.startsWith(oldHeader)) {
      validateUnifiedPair(line, lines[at + 1]);
      found = true;
      at += 1;
    } else if (line.startsWith(newHeader)) {
      throw invalidHeader();
    } else if (found && line.startsWith("@@ ")) {
      at = skipHunk(lines, at, line);
    } else {
      validateExtendedHeader(line);
    }
  }
  if (!found) throw new PrepareInputError("Patch has no parseable header");
}
