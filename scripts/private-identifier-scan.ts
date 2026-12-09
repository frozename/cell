#!/usr/bin/env bun
// Private-identifier gate for the public repository. Scans tracked text files
// (working tree) or staged content (--staged) for shapes that could name a
// host, a person or an operator: absolute home and volume paths, private and
// link-local IPv4, mDNS hostnames and email addresses outside a small
// allowlist. Findings print the file, the line and the matched category,
// never the matched text. An optional git-ignored `.private-identifiers`
// file (one literal per line) lets an operator add their own names without
// ever committing them.
import { join } from "node:path";

import { gitLines, run } from "./run.js";
import { MAX_SCAN_BYTES, planScan, repoRoot, scanPlan } from "./scan-plumbing.js";

export interface IdentifierFinding {
  readonly file: string;
  readonly line: number;
  readonly category: string;
}

export interface IdentifierRule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly allow?: (match: string, text: string, index: number) => boolean;
}

export const DENY_LIST_CATEGORY = "operator-literal";

/** The sandbox home is part of the public design, never a private path. */
const SANDBOX_HOME = "/home/sandbox";

/** Reserved documentation domains: they can never be a real inbox. */
const DOCUMENTATION_DOMAINS = new Set(["example.com", "example.net", "example.org"]);

function isAllowlistedEmail(match: string): boolean {
  const at = match.indexOf("@");
  if (at < 0) {
    return false;
  }
  const domain = match.slice(at + 1).toLowerCase();
  return (
    domain === "users.noreply.github.com" ||
    domain === "noreply.github.com" ||
    DOCUMENTATION_DOMAINS.has(domain) ||
    /\.(?:example|test|invalid|localhost)$/.test(domain)
  );
}

// The `[o]` class keeps this source free of the literal mDNS suffix the rule
// itself matches, so the gate never flags its own scanner.
const MDNS_SUFFIX = /\.l[o]cal\b/gi;

/**
 * A bare suffix hit is not enough: the text before it must be a hostname, not
 * a file name like ".env.local" or a dotted path fragment. The walk-back runs
 * in code because a quantifier spanning labels is a risky backtracking shape.
 */
function isMdnsHost(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && /[A-Za-z0-9._-]/.test(text[start - 1] ?? "")) start -= 1;
  const name = text.slice(start, index);
  return name.length > 0 && !name.startsWith(".") && !name.endsWith(".");
}

export const RULES: readonly IdentifierRule[] = [
  // The trailing slash is part of the shape: a bare volume token in an error
  // fixture is a placeholder, a volume path with a name and a trailing slash
  // is a real one.
  {
    id: "home-or-volume-path",
    pattern:
      /(?:\/(?:Users|home|Volumes)\/[A-Za-z0-9._@-]+\/|\/root\/|\/Users\/[A-Za-z0-9._@-]+$|C:\\Users\\[A-Za-z0-9._@-]+)/gi,
    allow: (match) => match.startsWith(`${SANDBOX_HOME}/`),
  },
  // Every IPv4 branch spells out all four octets to keep range boundaries clear.
  {
    id: "private-network-address",
    pattern:
      /\b(?:10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|169\.254\.[0-9]{1,3}\.[0-9]{1,3}|100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}|(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]+|fe[89ab][0-9a-f]:[0-9a-f:]+)\b/gi,
  },
  {
    id: "mdns-host",
    pattern: MDNS_SUFFIX,
    // allow() skips a hit: a suffix hit is only flagged when the text before
    // it is a hostname, so everything else is allowed.
    allow: (_match, text, index) => !isMdnsHost(text, index),
  },
  {
    id: "email",
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    allow: isAllowlistedEmail,
  },
];

/** Findings never carry the matched text: the report must not re-leak what it found. */
export function scanText(
  text: string,
  file: string,
  denyLiterals: readonly string[] = [],
): IdentifierFinding[] {
  const lineStarts = [0];
  let offset = 0;
  for (const char of text) {
    if (char === "\n") lineStarts.push(offset + 1);
    offset += char.length;
  }
  return [...scanRules(text, file, lineStarts), ...scanDenyLiterals(text, file, denyLiterals)];
}

function scanRules(text: string, file: string, lineStarts: readonly number[]): IdentifierFinding[] {
  const findings: IdentifierFinding[] = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.allow?.(match[0], text, match.index) !== true) {
        findings.push({ file, line: lineAt(lineStarts, match.index), category: rule.id });
      }
    }
  }
  return findings;
}

function scanDenyLiterals(
  text: string,
  file: string,
  denyLiterals: readonly string[],
): IdentifierFinding[] {
  const findings: IdentifierFinding[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    for (const literal of denyLiterals) {
      if (line.includes(literal))
        findings.push({ file, line: index + 1, category: DENY_LIST_CATEGORY });
    }
  }
  return findings;
}

function lineAt(lineStarts: readonly number[], index: number): number {
  let low = 0;
  let high = lineStarts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((lineStarts[mid] ?? 0) <= index) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function scanBytes(
  bytes: Uint8Array,
  file: string,
  denyLiterals: readonly string[] = [],
): IdentifierFinding[] {
  if (bytes.byteLength > MAX_SCAN_BYTES) {
    return [];
  }
  return scanText(new TextDecoder().decode(bytes), file, denyLiterals);
}

/** The optional operator deny-list: one literal per line, `#` comments and blanks ignored. */
export function parseDenyLiterals(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

async function readDenyLiterals(root: string): Promise<string[]> {
  const file = Bun.file(join(root, ".private-identifiers"));
  return (await file.exists()) ? parseDenyLiterals(await file.text()) : [];
}

async function scanHistory(root: string): Promise<number> {
  const commits = await gitLines(["rev-list", "--all"], root);
  let total = 0;
  let skipped = 0;
  for (const commit of commits) {
    const parentsResult = await run(["git", "rev-list", "--parents", "-n", "1", commit], root);
    const [, parent] = parentsResult.stdout.trim().split(" ");
    const paths = await gitLines(
      ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", commit],
      root,
    );
    for (const path of paths) {
      const result = await scanHistoryPath(root, commit, parent, path);
      if (result === null) {
        skipped += 1;
        console.error(`private-identifier-scan: skipped history ${commit} ${path}`);
        continue;
      }
      total += reportAddedLines(result, path, commit);
      for (const finding of scanText(path, path)) {
        total += 1;
        console.error(`${commit} ${path}:${String(finding.line)} ${finding.category}`);
      }
    }
  }
  if (total > 0 || skipped > 0) {
    console.error(
      `private-identifier-scan: ${String(total)} finding(s), ${String(skipped)} skipped file(s)`,
    );
    return 1;
  }
  console.error(`private-identifier-scan: history clean (${String(commits.length)} commit(s))`);
  return 0;
}

async function scanHistoryPath(
  root: string,
  commit: string,
  parent: string | undefined,
  path: string,
): Promise<string | null> {
  const size = await objectSize(root, `${commit}:${path}`);
  const previousSize = parent === undefined ? null : await objectSize(root, `${parent}:${path}`);
  if (
    (size === null && previousSize === null) ||
    (size !== null && size > MAX_SCAN_BYTES) ||
    (previousSize !== null && previousSize > MAX_SCAN_BYTES)
  ) {
    return null;
  }
  const args =
    parent === undefined
      ? ["show", "--format=", "--text", "--no-ext-diff", "--unified=0", commit, "--", path]
      : ["diff", "--text", "--no-ext-diff", "--unified=0", parent, commit, "--", path];
  const diff = await run(["git", ...args], root);
  return diff.code === 0 ? diff.stdout : null;
}

function reportAddedLines(diff: string, path: string, commit: string): number {
  let count = 0;
  let line = 1;
  for (const content of diff.split("\n")) {
    const hunk = /^@@ .* \+(\d+)/.exec(content);
    if (hunk?.[1] !== undefined) line = Number(hunk[1]);
    else if (content.startsWith("+") && !content.startsWith("+++")) {
      for (const finding of scanText(content.slice(1), path)) {
        count += 1;
        console.error(`${commit} ${path}:${String(line)} ${finding.category}`);
      }
      line += 1;
    }
  }
  return count;
}

async function objectSize(root: string, object: string): Promise<number | null> {
  const proc = Bun.spawn(["git", "cat-file", "-s", object], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) return null;
  const size = Number(stdout.trim());
  return Number.isFinite(size) ? size : null;
}

async function main(argv: readonly string[]): Promise<void> {
  const root = await repoRoot("private-identifier-scan");
  if (argv.includes("--history")) {
    process.exit(await scanHistory(root));
  }
  const plan = await planScan(argv, root, "private-identifier-scan", {
    includeHistoryOption: true,
  });
  const denyLiterals = await readDenyLiterals(root);
  const code = await scanPlan(
    plan,
    (bytes, path) => [
      ...scanBytes(bytes, path, denyLiterals),
      ...scanText(path, path, denyLiterals),
    ],
    (finding) => `${finding.file}:${String(finding.line)} ${finding.category}`,
    "private-identifier-scan",
  );
  process.exit(code);
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
