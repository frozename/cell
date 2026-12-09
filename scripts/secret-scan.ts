#!/usr/bin/env bun
// Pre-commit and CI credential scanner. Generic credential shapes plus the
// ones cell handles: llamactl node bearers (ll_agt_) reach cell nodes as
// node credentials. Gitleaks (security workflow) scans full history; this
// scanner is the fast, dependency-free gate on the working tree and the index.
import { MAX_SCAN_BYTES, planScan, repoRoot, scanPlan } from "./scan-plumbing.js";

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

async function main(argv: readonly string[]): Promise<void> {
  const root = await repoRoot("secret-scan");
  const plan = await planScan(argv, root, "secret-scan", {
    diffFilter: "ACMR",
    preserveLegacyReads: true,
  });
  process.exit(
    await scanPlan(
      plan,
      (bytes, path) => scanBytes(bytes, path),
      (finding) => `${finding.file}:${String(finding.line)} ${finding.rule}`,
      "secret-scan",
      false,
    ),
  );
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
