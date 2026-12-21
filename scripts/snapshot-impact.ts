#!/usr/bin/env bun
// Compare the exported snapshot closures of two commits and classify what changed.
import type { SnapshotManifest } from "./export-snapshot-verify.js";
import type { SnapshotContent } from "./export-snapshot.js";

import { assertPinnedBun } from "./bun-version.js";
import { COMMIT_SHA, comparePaths } from "./export-snapshot-verify.js";
import { ExportError, readDenyLiterals, readSnapshotContent } from "./export-snapshot.js";
import { scanText } from "./private-identifier-scan.js";
import { repoRoot } from "./scan-plumbing.js";

export const IMPACT_SCHEMA = "cell-snapshot-impact/v1";
export const ROOT_SCOPE = "root";

export type Impact = "none" | "docs" | "runtime" | "review";
export type ChangeKind = "added" | "removed" | "modified";
export type PathKind =
  "manifest" | "source" | "readme" | "fixture" | "image" | "license" | "verifier" | "other";

export interface PathImpact {
  readonly path: string;
  readonly change: ChangeKind;
  readonly kind: PathKind;
  readonly impact: Impact;
}

export interface ScopeImpact {
  readonly name: string;
  readonly impact: Impact;
  readonly versionChange: { readonly base: string; readonly head: string } | null;
  readonly manifestFields: readonly string[];
  readonly dependsOnChanged: readonly string[];
  readonly paths: readonly PathImpact[];
}

export interface ImpactEnd {
  readonly commit: string;
  readonly treeDigest: string;
}

export interface ImpactReport {
  readonly schema: typeof IMPACT_SCHEMA;
  readonly base: ImpactEnd;
  readonly head: ImpactEnd;
  readonly impact: Impact;
  readonly scopes: readonly ScopeImpact[];
}

const ORDER: readonly Impact[] = ["none", "docs", "runtime", "review"];
const SAFE_FIELD = /^[A-Za-z][A-Za-z0-9]*$/;
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const PACKAGE_FILE = /^packages\/([^/]+)\/(.+)$/;

function maxImpact(a: Impact, b: Impact): Impact {
  return ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classify(path: string): { scope: string; kind: PathKind } {
  const match = PACKAGE_FILE.exec(path);
  const name = match?.[1];
  const rest = match?.[2];
  if (name === undefined || rest === undefined) {
    if (path === "LICENSE") return { scope: ROOT_SCOPE, kind: "license" };
    if (path === "images/Containerfile") return { scope: ROOT_SCOPE, kind: "image" };
    if (path === "verify-snapshot.ts") return { scope: ROOT_SCOPE, kind: "verifier" };
    return { scope: ROOT_SCOPE, kind: "other" };
  }
  const scope = `@cell/${name}`;
  if (rest === "package.json") return { scope, kind: "manifest" };
  if (rest === "README.md") return { scope, kind: "readme" };
  if (rest.startsWith("src/")) return { scope, kind: "source" };
  if (rest.startsWith("fixtures/")) return { scope, kind: "fixture" };
  return { scope, kind: "other" };
}

// Anything the classifier does not recognise needs a reviewer, never a quiet pass.
function fileImpact(kind: PathKind, change: ChangeKind): Impact {
  if (kind === "readme" || kind === "license") return "docs";
  if (kind === "verifier") return "runtime";
  if (kind === "source") return change === "removed" ? "review" : "runtime";
  return "review";
}

function parseJson(blobs: SnapshotContent["blobs"], path: string): Record<string, unknown> | null {
  const blob = blobs.find((entry) => entry.path === path);
  if (blob === undefined) return null;
  // The snapshot reader already refused manifests that are not JSON objects.
  const data: unknown = JSON.parse(new TextDecoder().decode(blob.bytes));
  return isRecord(data) ? data : null;
}

function manifestFieldEquals(key: string, base: unknown, head: unknown): boolean {
  // Resolution tries conditions in declaration order, including inside arrays and nested objects.
  if (key === "exports" || key === "imports") return JSON.stringify(base) === JSON.stringify(head);
  return Bun.deepEquals(base, head);
}

function changedFields(
  base: Record<string, unknown>,
  head: Record<string, unknown>,
): readonly string[] {
  const keys = new Set([...Object.keys(base), ...Object.keys(head)]);
  return [...keys].filter((key) => !manifestFieldEquals(key, base[key], head[key]));
}

interface Classified {
  readonly impact: Impact;
  readonly fields: readonly string[];
}

function classifyChange(
  base: SnapshotContent,
  head: SnapshotContent,
  path: string,
  kind: PathKind,
  change: ChangeKind,
): Classified {
  if (kind !== "manifest") return { impact: fileImpact(kind, change), fields: [] };
  if (change !== "modified") return { impact: "review", fields: [] };
  const before = parseJson(base.blobs, path);
  const after = parseJson(head.blobs, path);
  if (before === null || after === null) return { impact: "review", fields: [] };
  const fields = changedFields(before, after);
  if (fields.length === 0) return { impact: "docs", fields };
  return { impact: fields.every((field) => field === "version") ? "runtime" : "review", fields };
}

interface FileChange {
  readonly path: string;
  readonly change: ChangeKind;
}

function diffFiles(base: SnapshotManifest, head: SnapshotManifest): FileChange[] {
  const before = new Map(base.files.map((file) => [file.path, file.sha256]));
  const after = new Map(head.files.map((file) => [file.path, file.sha256]));
  const changes: FileChange[] = [];
  for (const [path, hash] of after) {
    const previous = before.get(path);
    if (previous === undefined) changes.push({ path, change: "added" });
    else if (previous !== hash) changes.push({ path, change: "modified" });
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changes.push({ path, change: "removed" });
  }
  return changes.sort((a, b) => comparePaths(a.path, b.path));
}

function workspaceDependencies(blobs: SnapshotContent["blobs"], path: string): string[] {
  const manifest = parseJson(blobs, `${path}/package.json`);
  return ["dependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => {
    const declared = manifest?.[field];
    return isRecord(declared)
      ? Object.keys(declared).filter((dep) => dep.startsWith("@cell/"))
      : [];
  });
}

function dependencyGraph({ manifest, blobs }: SnapshotContent): Map<string, string[]> {
  return new Map(
    manifest.packages.map(({ name, path }) => [name, workspaceDependencies(blobs, path)]),
  );
}

function reachable(graph: ReadonlyMap<string, readonly string[]>, start: string): Set<string> {
  const seen = new Set<string>();
  const stack = [...(graph.get(start) ?? [])];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(graph.get(next) ?? []));
  }
  return seen;
}

function versionChange(
  base: SnapshotContent,
  head: SnapshotContent,
  name: string,
): ScopeImpact["versionChange"] {
  const before = base.manifest.packages.find((entry) => entry.name === name)?.version;
  const after = head.manifest.packages.find((entry) => entry.name === name)?.version;
  if (before === undefined || after === undefined || before === after) return null;
  return { base: before, head: after };
}

function isPrivate(value: string, denyLiterals: readonly string[]): boolean {
  return scanText(value, "", denyLiterals).length > 0;
}

type RedactValue = (value: string, safeValue?: string) => string;

function displayVersion(version: string, redact: RedactValue): string {
  return redact(version, SAFE_VERSION.test(version) ? version : "(invalid)");
}

function displayEnd(end: ImpactEnd, redact: RedactValue): ImpactEnd {
  return { commit: redact(end.commit), treeDigest: redact(end.treeDigest) };
}

interface Draft {
  impact: Impact;
  readonly fields: Set<string>;
  readonly paths: PathImpact[];
}

function newDraft(): Draft {
  return { impact: "none", fields: new Set(), paths: [] };
}

function collectDrafts(base: SnapshotContent, head: SnapshotContent): Map<string, Draft> {
  const drafts = new Map<string, Draft>();
  const names = [...head.manifest.packages.map(({ name }) => name), ROOT_SCOPE];
  for (const name of names) drafts.set(name, newDraft());
  for (const { path, change } of diffFiles(base.manifest, head.manifest)) {
    const { scope, kind } = classify(path);
    const { impact, fields } = classifyChange(base, head, path, kind, change);
    const draft = drafts.get(scope) ?? newDraft();
    draft.impact = maxImpact(draft.impact, impact);
    for (const field of fields) draft.fields.add(field);
    draft.paths.push({ path, change, kind, impact });
    drafts.set(scope, draft);
  }
  return drafts;
}

export function compareSnapshots(
  base: SnapshotContent,
  head: SnapshotContent,
  denyLiterals: readonly string[] = [],
): ImpactReport {
  const drafts = collectDrafts(base, head);
  const redact: RedactValue = (value, safeValue = value): string =>
    isPrivate(value, denyLiterals) ? "[redacted]" : safeValue;
  const baseGraph = dependencyGraph(base);
  const headGraph = dependencyGraph(head);
  const changed = new Set(
    [...drafts]
      .filter(
        ([name, draft]) =>
          name !== ROOT_SCOPE && (draft.impact === "runtime" || draft.impact === "review"),
      )
      .map(([name]) => name),
  );
  const scopes = [...drafts].map(([name, draft]): ScopeImpact => {
    // Merging edges first could invent a chain that exists in neither pin.
    const dependencies = new Set([...reachable(baseGraph, name), ...reachable(headGraph, name)]);
    const dependsOnChanged = [...dependencies].filter((dep) => changed.has(dep));
    const version = name === ROOT_SCOPE ? null : versionChange(base, head, name);
    const fields = [...draft.fields].map((field) =>
      redact(field, SAFE_FIELD.test(field) ? field : "(other)"),
    );
    return {
      name: redact(name),
      impact: draft.impact,
      versionChange:
        version === null
          ? null
          : {
              base: displayVersion(version.base, redact),
              head: displayVersion(version.head, redact),
            },
      manifestFields: [...new Set(fields)].sort(comparePaths),
      dependsOnChanged: dependsOnChanged.sort(comparePaths).map((dep) => redact(dep)),
      paths: draft.paths.map((entry) => ({
        ...entry,
        path: isPrivate(entry.path, denyLiterals) ? "[redacted-path]" : entry.path,
      })),
    };
  });
  return {
    schema: IMPACT_SCHEMA,
    base: displayEnd(base.manifest, redact),
    head: displayEnd(head.manifest, redact),
    impact: scopes.reduce<Impact>((level, scope) => maxImpact(level, scope.impact), "none"),
    scopes,
  };
}

function formatPath(path: string): string {
  return path.replaceAll(
    /\p{Cc}/gu,
    (char): string => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
  );
}

function formatScope(scope: ScopeImpact): string[] {
  const via = scope.dependsOnChanged.length > 0 ? ` via ${scope.dependsOnChanged.join(",")}` : "";
  const lines = [`scope ${scope.name} ${scope.impact}${via}`];
  if (scope.versionChange !== null) {
    lines.push(`  version ${scope.versionChange.base} -> ${scope.versionChange.head}`);
  }
  if (scope.manifestFields.length > 0) {
    lines.push(`  manifest ${scope.manifestFields.join(",")}`);
  }
  for (const { change, kind, impact, path } of scope.paths) {
    lines.push(`  ${change} ${kind} ${impact} ${formatPath(path)}`);
  }
  return lines;
}

export function formatImpact(report: ImpactReport): string {
  const lines = [
    `base ${report.base.commit} ${report.base.treeDigest}`,
    `head ${report.head.commit} ${report.head.treeDigest}`,
    `impact ${report.impact}`,
    ...report.scopes.flatMap(formatScope),
  ];
  return `${lines.join("\n")}\n`;
}

export interface CompareOptions {
  readonly base: string;
  readonly head: string;
  readonly json: boolean;
}

export function compareOptions(args: readonly string[]): CompareOptions | undefined {
  const json = args.includes("--json");
  const shas = args.filter((arg) => arg !== "--json");
  const [base, head, ...extra] = shas;
  if (extra.length > 0 || base === undefined || head === undefined) return undefined;
  if (args.length - shas.length > 1) return undefined;
  return COMMIT_SHA.test(base) && COMMIT_SHA.test(head) ? { base, head, json } : undefined;
}

async function compareCommand(root: string, options: CompareOptions): Promise<number> {
  const denyLiterals = await readDenyLiterals(root);
  const [base, head] = await Promise.all([
    readSnapshotContent(root, options.base, denyLiterals),
    readSnapshotContent(root, options.head, denyLiterals),
  ]);
  const report = compareSnapshots(base, head, denyLiterals);
  process.stdout.write(
    options.json ? `${JSON.stringify(report, null, 2)}\n` : formatImpact(report),
  );
  return 0;
}

async function cli(args: readonly string[]): Promise<number> {
  const [command, ...rest] = args;
  const options = command === "compare" ? compareOptions(rest) : undefined;
  if (options === undefined) {
    process.stderr.write("usage: snapshot-impact.ts compare <base-sha> <head-sha> [--json]\n");
    return 2;
  }
  const root = await repoRoot("snapshot-impact");
  await assertPinnedBun(root);
  try {
    return await compareCommand(root, options);
  } catch (error) {
    const message = error instanceof ExportError ? error.message : "cannot compare snapshots";
    process.stderr.write(`${message}\n`);
    return error instanceof ExportError ? error.code : 1;
  }
}

if (import.meta.main) {
  process.exit(await cli(process.argv.slice(2)));
}
