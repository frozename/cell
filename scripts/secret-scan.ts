#!/usr/bin/env bun
// Pre-commit and CI credential scanner. Generic credential shapes plus the
// ones cell handles: llamactl node bearers (ll_agt_) reach cell nodes as
// node credentials. Gitleaks (security workflow) scans full history; this
// scanner is the fast, dependency-free gate on the working tree and the index.
import { isAbsolute, join, resolve } from "node:path";

import { gitLines, run } from "./run.js";

export interface SecretFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
}

export interface SecretRule {
  readonly id: string;
  readonly pattern: RegExp;
}

export const RULES: readonly SecretRule[] = [
  { id: "llamactl-agent-token", pattern: /\bll_agt_[\w-]{20,}/g },
  { id: "private-key", pattern: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----/g },
  { id: "aws-access-key-id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "github-token", pattern: /\b(?:gh[oprsu]_[A-Za-z0-9]{36,}|github_pat_\w{22,})/g },
  { id: "slack-token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { id: "anthropic-api-key", pattern: /\bsk-ant-[\w-]{20,}/g },
  { id: "openai-api-key", pattern: /\bsk-(?:proj-|svcacct-)?[\w-]{40,}/g },
];

const MAX_SCAN_BYTES = 5_000_000;

/** Findings never carry the matched text: the report must not re-leak what it found. */
export function scanText(text: string, file: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      const line = text.slice(0, match.index).split("\n").length;
      findings.push({ file, line, rule: rule.id });
    }
  }
  return findings;
}

export function scanBytes(bytes: Uint8Array, file: string): SecretFinding[] {
  if (bytes.byteLength > MAX_SCAN_BYTES || bytes.includes(0)) {
    return [];
  }
  return scanText(new TextDecoder().decode(bytes), file);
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
    console.error("secret-scan: not inside a git repository");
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
    console.error("usage: secret-scan.ts [--staged] [file ...]");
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
  const { paths, read } = await plan(argv, await repoRoot());
  const findings: SecretFinding[] = [];
  let scanned = 0;
  for (const path of paths) {
    const bytes = await read(path);
    if (bytes !== null) {
      scanned += 1;
      findings.push(...scanBytes(bytes, path));
    }
  }
  for (const finding of findings) {
    console.error(`${finding.file}:${String(finding.line)} ${finding.rule}`);
  }
  if (findings.length > 0) {
    console.error(`secret-scan: ${String(findings.length)} finding(s)`);
    process.exit(1);
  }
  console.error(`secret-scan: clean (${String(scanned)} file(s) scanned)`);
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
