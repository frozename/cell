import type { WorkPacer } from "../workspace/work-pacer.js";

import { isConfinedPatchPath } from "./patch-path.js";
import { PrepareInputError } from "./types.js";

const oldHeader = "--- ";
const newHeader = "+++ ";
const gitHeader = "diff --git ";
const extendedHeaders = ["rename from ", "rename to ", "copy from ", "copy to "];
const nullPath = "/dev/null";
const digits = /^\d+$/u;
const printableTarget = /^[\x21-\x7e]+$/u;
/** What one line costs beside its text, in bytes of hashing. */
const lineCost = 128;
/** What checking one character costs, for a target of many short components. */
const textCost = 8;

/** The lines of a text, found one at a time so that no step depends on how many there are. */
class PatchLines {
  private readonly text: string;
  private readonly pacer: WorkPacer;
  private readonly found: string[] = [];
  private next: number | undefined = 0;

  constructor(text: string, pacer: WorkPacer) {
    this.text = text;
    this.pacer = pacer;
  }

  at(index: number): string | undefined {
    while (this.next !== undefined && this.found.length <= index) {
      const start = this.next;
      const end = this.text.indexOf("\n", start);
      this.found.push(this.text.slice(start, end === -1 ? undefined : end));
      this.next = end === -1 ? undefined : end + 1;
    }
    return this.found[index];
  }

  /** Counts the work of one line; a returned promise must settle before the caller goes on. */
  spend(line: string): Promise<void> | undefined {
    return this.pacer.spend(lineCost + line.length * textCost);
  }
}

function invalidHeader(): PrepareInputError {
  return new PrepareInputError("Invalid patch header or target");
}

function validateTarget(target: string): void {
  // Targets are relative to the patched package directory, not the workspace root.
  if (!printableTarget.test(target) || !isConfinedPatchPath(target) || target.includes('"'))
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

function validateUnifiedPair(oldLine: string, newLine: string): void {
  if (!newLine.startsWith(newHeader)) throw invalidHeader();
  const oldPath = oldLine.slice(oldHeader.length);
  const newPath = newLine.slice(newHeader.length);
  if (oldPath === nullPath && newPath === nullPath) throw invalidHeader();
  if (oldPath !== nullPath) prefixedTarget(oldPath, "a/");
  if (newPath !== nullPath) prefixedTarget(newPath, "b/");
}

function rangeCount(range: string | undefined, prefix: string): number | undefined {
  if (range?.startsWith(prefix) !== true) return undefined;
  const [start, count = "1", extra] = range.slice(1).split(",", 3);
  if (start === undefined || extra !== undefined || !digits.test(start) || !digits.test(count))
    return undefined;
  const value = Number(count);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Deleted and inserted content can begin with the same bytes as a file header. */
function validateHeaderLikePair(line: string, following: string | undefined): void {
  if (
    line.startsWith(oldHeader) &&
    following?.startsWith(newHeader) === true &&
    (line.startsWith("--- a/") ||
      line.startsWith("--- /dev/null") ||
      following.startsWith("+++ b/") ||
      following.startsWith("+++ /dev/null"))
  )
    validateUnifiedPair(line, following);
}

async function hunkBodyEnd(
  lines: PatchLines,
  start: number,
  oldCount: number,
  newCount: number,
): Promise<number> {
  let old = oldCount;
  let next = newCount;
  let at = start;
  while (old > 0 || next > 0) {
    const line = lines.at(at);
    if (line === undefined) break;
    const pause = lines.spend(line);
    if (pause !== undefined) await pause;
    if (line === "\\ No newline at end of file") {
      at += 1;
      continue;
    }
    validateHeaderLikePair(line, lines.at(at + 1));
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

async function skipHunk(lines: PatchLines, at: number, line: string): Promise<number> {
  const [, oldRange, newRange, divider] = line.split(" ", 4);
  if (divider !== "@@") return at;
  const oldCount = rangeCount(oldRange, "-");
  const newCount = rangeCount(newRange, "+");
  if (oldCount === undefined || newCount === undefined) return at;
  return (await hunkBodyEnd(lines, at + 1, oldCount, newCount)) - 1;
}

function validateExtendedHeader(line: string): void {
  const extended = extendedHeaders.find((prefix) => line.startsWith(prefix));
  if (extended !== undefined) validateTarget(line.slice(extended.length));
}

export async function validatePatchHeaders(text: string, pacer: WorkPacer): Promise<void> {
  // Patch format v1 permits LF only, including in hunk content.
  if (text.includes("\r")) throw invalidHeader();
  const lines = new PatchLines(text, pacer);
  let found = false;
  let at = 0;
  for (let line = lines.at(at); line !== undefined; line = lines.at(at)) {
    const pause = lines.spend(line);
    if (pause !== undefined) await pause;
    if (line.startsWith(gitHeader)) {
      validateGitHeader(line);
      found = true;
    } else if (line.startsWith(oldHeader)) {
      const following = lines.at(at + 1) ?? "";
      validateUnifiedPair(line, following);
      await lines.spend(following);
      found = true;
      at += 1;
    } else if (line.startsWith(newHeader)) {
      throw invalidHeader();
    } else if (found && line.startsWith("@@ ")) {
      at = await skipHunk(lines, at, line);
    } else {
      validateExtendedHeader(line);
    }
    at += 1;
  }
  if (!found) throw new PrepareInputError("Patch has no parseable header");
}
