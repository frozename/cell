#!/usr/bin/env bun
// Private-identifier gate for the public repository. Scans tracked text files
// (working tree) or staged content (--staged) for shapes that could name a
// host, a person or an operator: absolute home and volume paths, private and
// link-local IPv4, mDNS hostnames and email addresses outside a small
// allowlist. Findings print the file, the line and the matched category,
// never the matched text. An optional git-ignored `.private-identifiers`
// file (one literal per line) lets an operator add their own names without
// ever committing them.
import { isAbsolute, join, resolve } from "node:path";

import { gitLines, run } from "./run.js";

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

export const DENY_LIST_CATEGORY = "deny-list";

/** The sandbox home is part of the public design, never a private path. */
const SANDBOX_HOME = "/home/sandbox";

/** Reserved documentation domains: they can never be a real inbox. */
const DOCUMENTATION_DOMAINS = new Set([
  "example.invalid",
  "example.com",
  "example.org",
  "example.net",
]);

function isAllowlistedEmail(match: string): boolean {
  const at = match.indexOf("@");
  if (at < 0) {
    return false;
  }
  const local = match.slice(0, at).toLowerCase();
  const domain = match.slice(at + 1).toLowerCase();
  return (
    local.startsWith("noreply") || local.startsWith("no-reply") || DOCUMENTATION_DOMAINS.has(domain)
  );
}

function isHostnameChar(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9-]/.test(char);
}

// The `[o]` class keeps this source free of the literal mDNS suffix the rule
// itself matches, so the gate never flags its own scanner.
const MDNS_SUFFIX = /\.l[o]cal\b/g;

/**
 * A bare suffix hit is not enough: the text before it must be a hostname, not
 * a file name like ".env.local" or a dotted path fragment. The walk-back runs
 * in code because a quantifier spanning labels is a risky backtracking shape.
 */
function isMdnsHost(text: string, index: number): boolean {
  let cursor = index;
  while (isHostnameChar(text[cursor - 1])) {
    cursor -= 1;
  }
  if (cursor === index) {
    return false;
  }
  while (cursor > 0 && text[cursor - 1] === ".") {
    const labelEnd = cursor - 1;
    cursor -= 1;
    while (isHostnameChar(text[cursor - 1])) {
      cursor -= 1;
    }
    if (cursor === labelEnd) {
      return false;
    }
  }
  const before = text[cursor - 1];
  return before === undefined || (before !== "." && before !== "_");
}

export const RULES: readonly IdentifierRule[] = [
  // The trailing slash is part of the shape: a bare volume token in an error
  // fixture is a placeholder, a volume path with a name and a trailing slash
  // is a real one.
  {
    id: "home-path",
    pattern: /\/(?:Users|home|Volumes)\/[A-Za-z0-9._@-]+\//g,
    allow: (match) => match.startsWith(`${SANDBOX_HOME}/`),
  },
  // RFC1918 and link-local only; documentation ranges (TEST-NET and friends)
  // are outside this set by construction, so examples in docs stay clean. Every
  // branch spells out all four octets: a repeated group trips the
  // unsafe-regex gate, and a shared prefix would swallow one octet too many.
  {
    id: "private-ip",
    pattern:
      /\b(?:10\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}|172\.(?:1[6-9]|2[0-9]|3[01])\.[0-9]{1,3}\.[0-9]{1,3}|192\.168\.[0-9]{1,3}\.[0-9]{1,3}|169\.254\.[0-9]{1,3}\.[0-9]{1,3})\b/g,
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

const MAX_SCAN_BYTES = 5_000_000;

/** Findings never carry the matched text: the report must not re-leak what it found. */
export function scanText(
  text: string,
  file: string,
  denyLiterals: readonly string[] = [],
): IdentifierFinding[] {
  const findings: IdentifierFinding[] = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const value = match[0];
      if (rule.allow?.(value, text, match.index) === true) {
        continue;
      }
      findings.push({
        file,
        line: text.slice(0, match.index).split("\n").length,
        category: rule.id,
      });
    }
  }
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    for (const literal of denyLiterals) {
      if (line.includes(literal)) {
        findings.push({ file, line: index + 1, category: DENY_LIST_CATEGORY });
      }
    }
  }
  return findings;
}

export function scanBytes(
  bytes: Uint8Array,
  file: string,
  denyLiterals: readonly string[] = [],
): IdentifierFinding[] {
  if (bytes.byteLength > MAX_SCAN_BYTES || bytes.includes(0)) {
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

async function readIndexed(root: string, rel: string): Promise<Uint8Array | null> {
  const proc = Bun.spawn(["git", "show", `:${rel}`], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [bytes, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
  return code === 0 ? bytes : null;
}

async function readDisk(path: string): Promise<Uint8Array | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.bytes() : null;
}

async function repoRoot(): Promise<string> {
  const result = await run(["git", "rev-parse", "--show-toplevel"]);
  if (result.code !== 0) {
    console.error("private-identifier-scan: not inside a git repository");
    process.exit(2);
  }
  return result.stdout.trim();
}

interface Plan {
  readonly paths: readonly string[];
  readonly read: (path: string) => Promise<Uint8Array | null>;
}

async function plan(argv: readonly string[], root: string): Promise<Plan> {
  const explicit = argv.filter((arg) => arg !== "--staged");
  if (explicit.some((arg) => arg.startsWith("-"))) {
    console.error("usage: private-identifier-scan.ts [--staged] [file ...]");
    process.exit(2);
  }
  if (explicit.length > 0) {
    return { paths: explicit.map((arg) => resolve(process.cwd(), arg)), read: readDisk };
  }
  if (argv.includes("--staged")) {
    const staged = await gitLines(["diff", "--cached", "--name-only", "--diff-filter=ACMR"], root);
    return { paths: staged, read: async (path) => await readIndexed(root, path) };
  }
  // Tracked plus untracked-but-not-ignored: a new file is scanned before it is added.
  const present = await gitLines(["ls-files", "--cached", "--others", "--exclude-standard"], root);
  return {
    paths: present,
    read: async (path) => await readDisk(isAbsolute(path) ? path : join(root, path)),
  };
}

async function main(argv: readonly string[]): Promise<void> {
  const root = await repoRoot();
  const { paths, read } = await plan(argv, root);
  const denyLiterals = await readDenyLiterals(root);
  const findings: IdentifierFinding[] = [];
  let scanned = 0;
  for (const path of paths) {
    const bytes = await read(path);
    if (bytes !== null) {
      scanned += 1;
      findings.push(...scanBytes(bytes, path, denyLiterals));
    }
  }
  for (const finding of findings) {
    console.error(`${finding.file}:${String(finding.line)} ${finding.category}`);
  }
  if (findings.length > 0) {
    console.error(`private-identifier-scan: ${String(findings.length)} finding(s)`);
    process.exit(1);
  }
  console.error(
    `private-identifier-scan: clean (${String(scanned)} file(s) scanned, ${String(denyLiterals.length)} deny literal(s))`,
  );
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
