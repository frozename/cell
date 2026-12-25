#!/usr/bin/env bun
// Export the embedder's workspace packages from Git objects, not checkout bytes.
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { SnapshotFile, SnapshotManifest, SnapshotPackage } from "./export-snapshot-verify.js";
import type { IdentifierFinding } from "./private-identifier-scan.js";

import { assertPinnedBun } from "./bun-version.js";
import {
  COMMIT_SHA,
  comparePaths,
  isSnapshotPath,
  MANIFEST_NAME,
  sha256,
  SNAPSHOT_SCHEMA,
  treeDigest,
  verifyCommand,
} from "./export-snapshot-verify.js";
import { parseDenyLiterals, scanBytes, scanText } from "./private-identifier-scan.js";
import { gitLines, run } from "./run.js";
import { MAX_SCAN_BYTES, repoRoot } from "./scan-plumbing.js";

const PACKAGES = ["backends", "contract", "executor", "node", "sdk"];
const PACKAGE_PATHS = PACKAGES.map((name) => `packages/${name}`);
const VERIFIER_SOURCE = "scripts/export-snapshot-verify.ts";
// The seccomp profiles the Linux backend imports, with the licence and notice they ship under.
const SECCOMP_FILES = ["LICENSE.Apache-2.0", "NOTICE", "check-build.json", "terminal.json"].map(
  (name) => `packages/backends/fixtures/seccomp/${name}`,
);
const REQUIRED_FILES = [
  "LICENSE",
  "images/Containerfile",
  "packages/contract/fixtures/sandbox-v1/exit-table.json",
  ...SECCOMP_FILES,
  VERIFIER_SOURCE,
  ...PACKAGE_PATHS.map((path) => `${path}/package.json`),
];

export interface SnapshotBlob {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface SnapshotContent {
  readonly manifest: SnapshotManifest;
  readonly blobs: readonly SnapshotBlob[];
}

export class ExportError extends Error {
  readonly code: 1 | 2;

  constructor(code: 1 | 2, message: string) {
    super(message);
    this.code = code;
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function scanSnapshotFile(
  bytes: Uint8Array,
  path: string,
  denyLiterals: readonly string[] = [],
): IdentifierFinding[] {
  const pathFindings = scanText(path, path, denyLiterals);
  const findings = [
    ...pathFindings,
    ...(bytes.byteLength > MAX_SCAN_BYTES
      ? [{ file: path, line: 1, category: "scan-size-limit" }]
      : scanBytes(bytes, path, denyLiterals)),
  ];
  if (pathFindings.length === 0 && isSnapshotPath(path)) return findings;
  // A finding in the filename must not leak the match through its location.
  return findings.map((finding) => ({ ...finding, file: "[redacted-path]" }));
}

export async function readDenyLiterals(root: string): Promise<string[]> {
  try {
    return parseDenyLiterals(await readFile(join(root, ".private-identifiers"), "utf8"));
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

export async function resolveCommit(root: string, rev: string): Promise<string> {
  // Git normalizes full object IDs, so check their spelling before resolution.
  if (COMMIT_SHA.test(rev.toLowerCase()) && !COMMIT_SHA.test(rev)) {
    throw new ExportError(2, "source commit SHA must be lowercase");
  }
  const { code, stdout } = await run(
    ["git", "rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`],
    root,
  );
  const sha = stdout.trim();
  if (code !== 0 || !COMMIT_SHA.test(sha)) throw new ExportError(2, "invalid source commit");
  return sha;
}

function includePath(path: string): boolean {
  return (
    REQUIRED_FILES.includes(path) ||
    PACKAGE_PATHS.some(
      (pkg) =>
        path === `${pkg}/README.md` ||
        (path.startsWith(`${pkg}/src/`) && path.endsWith(".ts") && !path.endsWith(".test.ts")),
    )
  );
}

async function readBlob(root: string, sha: string, source: string): Promise<SnapshotBlob> {
  const proc = Bun.spawn(["git", "cat-file", "blob", `${sha}:${source}`], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [bytes, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
  if (code !== 0) throw new ExportError(1, "cannot read a snapshot blob");
  return { path: source === VERIFIER_SOURCE ? "verify-snapshot.ts" : source, bytes };
}

async function readSnapshot(root: string, commit: string): Promise<SnapshotBlob[]> {
  const sources = await gitLines(
    ["ls-tree", "-r", "--name-only", commit, "--", ...PACKAGE_PATHS, ...REQUIRED_FILES],
    root,
  );
  const tracked = new Set(sources);
  for (const path of REQUIRED_FILES) {
    if (!tracked.has(path)) throw new ExportError(1, `source commit is missing ${path}`);
  }
  const blobs: SnapshotBlob[] = [];
  for (const source of sources.filter(includePath))
    blobs.push(await readBlob(root, commit, source));
  return blobs.sort((a, b) => comparePaths(a.path, b.path));
}

// realpath only works for existing paths. Resolve the nearest existing ancestor
// first so a symlink cannot send a new output directory into the checkout.
async function resolveOutput(path: string): Promise<string> {
  try {
    await lstat(path);
  } catch (error) {
    if (!isMissing(error)) throw error;
    return join(await resolveOutput(dirname(path)), basename(path));
  }
  return await realpath(path);
}

async function checkOutput(root: string, output: string): Promise<string> {
  const out = await resolveOutput(resolve(output)).catch(() => {
    throw new ExportError(2, "output must be an empty directory");
  });
  const rel = relative(await realpath(root), out);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) {
    throw new ExportError(2, "output must be outside the repository");
  }
  try {
    if ((await readdir(out)).length > 0) throw new ExportError(2, "output directory is not empty");
  } catch (error) {
    if (isMissing(error)) return out;
    if (error instanceof ExportError) throw error;
    throw new ExportError(2, "output must be an empty directory");
  }
  return out;
}

function makeManifest(commit: string, blobs: readonly SnapshotBlob[]): SnapshotManifest {
  const files: SnapshotFile[] = blobs.map(({ path, bytes }) => ({
    path,
    sha256: sha256(bytes),
    size: bytes.byteLength,
  }));
  const packages = PACKAGES.map((name): SnapshotPackage => {
    const path = `packages/${name}`;
    const blob = blobs.find((entry) => entry.path === `${path}/package.json`);
    if (blob === undefined) throw new ExportError(1, "missing package manifest");
    const data: unknown = JSON.parse(new TextDecoder().decode(blob.bytes));
    if (typeof data !== "object" || data === null || !("version" in data)) {
      throw new ExportError(1, "invalid package manifest");
    }
    if (typeof data.version !== "string") throw new ExportError(1, "invalid package version");
    return { name: `@cell/${name}`, version: data.version, path };
  });
  return { schema: SNAPSHOT_SCHEMA, commit, packages, files, treeDigest: treeDigest(files) };
}

// Read-only: resolves the commit and builds its manifest in memory, never touching the checkout.
export async function readSnapshotContent(
  root: string,
  rev: string,
  denyLiterals?: readonly string[],
): Promise<SnapshotContent> {
  const commit = await resolveCommit(root, rev);
  const [blobs, literals] = await Promise.all([
    readSnapshot(root, commit),
    denyLiterals ?? readDenyLiterals(root),
  ]);
  const findings = blobs.flatMap(({ path, bytes }) => scanSnapshotFile(bytes, path, literals));
  if (findings.length > 0) {
    throw new ExportError(
      1,
      findings.map(({ file, line, category }) => `${file}:${String(line)} ${category}`).join("\n"),
    );
  }
  if (blobs.some(({ path }) => !isSnapshotPath(path))) {
    throw new ExportError(1, "source commit contains an invalid snapshot path");
  }
  return { manifest: makeManifest(commit, blobs), blobs };
}

async function ensureDirectory(path: string, created: Set<string>): Promise<void> {
  if (created.has(path)) return;
  await ensureDirectory(dirname(path), created);
  await mkdir(path);
  await chmod(path, 0o755);
  created.add(path);
}

async function writeSnapshot(
  out: string,
  blobs: readonly SnapshotBlob[],
  manifest: SnapshotManifest,
): Promise<void> {
  const parent = dirname(out);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".cell-snapshot-"));
  const created = new Set([staging]);
  try {
    await chmod(staging, 0o700);
    for (const { path, bytes } of blobs) {
      const target = join(staging, path);
      await ensureDirectory(dirname(target), created);
      await writeFile(target, bytes, { flag: "wx" });
      await chmod(target, 0o644);
    }
    const target = join(staging, MANIFEST_NAME);
    await writeFile(target, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    await chmod(target, 0o644);
    await chmod(staging, 0o755);
    // A rename cannot replace a populated directory, even if it changed since checkOutput.
    await rename(staging, out);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function exportSnapshot(
  root: string,
  output: string,
  rev = "HEAD",
): Promise<SnapshotManifest> {
  const out = await checkOutput(root, output);
  const { manifest, blobs } = await readSnapshotContent(root, rev);
  await writeSnapshot(out, blobs, manifest);
  return manifest;
}

function isOptionValue(value: string | undefined): value is string {
  return value !== undefined && value !== "" && !value.startsWith("-");
}

function exportOptions(args: readonly string[]): { out: string; rev?: string } | undefined {
  const [firstFlag, firstValue, secondFlag, secondValue] = args;
  if (args.length === 2 && firstFlag === "--out" && isOptionValue(firstValue)) {
    return { out: firstValue };
  }
  if (args.length !== 4 || !isOptionValue(firstValue) || !isOptionValue(secondValue)) {
    return undefined;
  }
  if (firstFlag === "--out" && secondFlag === "--commit") {
    return { out: firstValue, rev: secondValue };
  }
  if (firstFlag === "--commit" && secondFlag === "--out") {
    return { out: secondValue, rev: firstValue };
  }
  return undefined;
}

async function exportCommand(root: string, args: readonly string[]): Promise<number> {
  const options = exportOptions(args);
  if (options === undefined) {
    process.stderr.write("usage: export-snapshot.ts export --out <dir> [--commit <rev>]\n");
    return 2;
  }
  const {
    commit,
    files,
    treeDigest: digest,
  } = await exportSnapshot(root, options.out, options.rev);
  process.stdout.write(`${commit} ${String(files.length)} files ${digest}\n`);
  return 0;
}

async function main(): Promise<void> {
  const root = await repoRoot("export-snapshot");
  await assertPinnedBun(root);
  const [command, ...args] = process.argv.slice(2);
  if (command === "verify") process.exit(await verifyCommand(args));
  if (command !== "export") {
    process.stderr.write("usage: export-snapshot.ts <export|verify> ...\n");
    process.exit(2);
  }
  try {
    process.exit(await exportCommand(root, args));
  } catch (error) {
    const message = error instanceof ExportError ? error.message : "cannot export snapshot";
    process.stderr.write(`${message}\n`);
    process.exit(error instanceof ExportError ? error.code : 1);
  }
}

if (import.meta.main) {
  await main();
}
