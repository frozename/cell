#!/usr/bin/env bun
// Check a vendored snapshot against the cell commit it records. verify-snapshot.ts only checks
// that a snapshot agrees with its own manifest; these checks re-derive it from Git objects.
import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assertPinnedBun } from "./bun-version.js";
import { comparePaths, readSnapshotManifest } from "./export-snapshot-verify.js";
import { ExportError, exportSnapshot, resolveCommit } from "./export-snapshot.js";
import { run } from "./run.js";
import { repoRoot } from "./scan-plumbing.js";

export const STALENESS_SCHEMA = "cell-snapshot-staleness/v1";
const INVALID_MANIFEST = "missing or invalid snapshot manifest";
const USAGE = "usage: snapshot-check.ts reproduce <dir> | staleness <dir> [--ref <rev>] [--json]\n";

export interface ReproduceResult {
  readonly code: 0 | 1 | 2 | 3;
  readonly lines: readonly string[];
}

export interface StalenessReport {
  readonly schema: typeof STALENESS_SCHEMA;
  readonly commit: string;
  readonly committedAt: string;
  readonly ref: string;
  readonly refCommit: string;
  readonly behind: number;
  readonly ahead: number;
}

// null marks an entry that is not a regular file, so it never compares equal.
type Tree = Map<string, Buffer | null>;

async function readTree(dir: string, prefix = "", tree: Tree = new Map()): Promise<Tree> {
  for (const name of await readdir(dir)) {
    const path = `${prefix}${name}`;
    const absolute = join(dir, name);
    const info = await lstat(absolute);
    // Same rule as the verifier: an embedder's workspace links are not part of the snapshot.
    if (name === "node_modules" && (info.isDirectory() || info.isSymbolicLink())) continue;
    if (info.isDirectory()) await readTree(absolute, `${path}/`, tree);
    else tree.set(path, info.isFile() ? await readFile(absolute) : null);
  }
  return tree;
}

function diffTrees(vendored: Tree, reproduced: Tree): string[] {
  const paths = [...new Set([...vendored.keys(), ...reproduced.keys()])].sort(comparePaths);
  return paths.flatMap((path) => {
    const mine = vendored.get(path);
    const theirs = reproduced.get(path);
    if (theirs === undefined) return [`added ${path}`];
    if (mine === undefined) return [`removed ${path}`];
    return mine !== null && theirs !== null && mine.equals(theirs) ? [] : [`modified ${path}`];
  });
}

export async function reproduceSnapshot(root: string, dir: string): Promise<ReproduceResult> {
  const manifest = await readSnapshotManifest(dir);
  if (manifest === undefined) return { code: 2, lines: [INVALID_MANIFEST] };
  const temp = await mkdtemp(join(tmpdir(), "cell-reproduce-"));
  try {
    const out = join(temp, "snapshot");
    const reproduced = await exportSnapshot(root, out, manifest.commit).catch((error: unknown) => {
      // The current exporter and deny list refusing an old commit is not drift.
      if (error instanceof ExportError && error.code === 1) {
        return [
          `cannot export ${manifest.commit} with this checkout`,
          ...error.message.split("\n"),
        ];
      }
      throw error;
    });
    if (Array.isArray(reproduced)) return { code: 3, lines: reproduced };
    const [vendored, fresh] = await Promise.all([readTree(dir), readTree(out)]);
    const lines = diffTrees(vendored, fresh);
    if (manifest.treeDigest !== reproduced.treeDigest) {
      lines.push(
        `treeDigest ${manifest.treeDigest} differs from reproduced ${reproduced.treeDigest}`,
      );
    }
    return lines.length === 0
      ? { code: 0, lines: [`identical ${manifest.commit} treeDigest ${manifest.treeDigest}`] }
      : { code: 1, lines };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function gitOutput(root: string, args: readonly string[]): Promise<string> {
  const { code, stdout } = await run(["git", ...args], root);
  if (code !== 0) throw new ExportError(1, `git ${args[0] ?? ""} failed`);
  return stdout.trim();
}

export async function snapshotStaleness(
  root: string,
  dir: string,
  ref = "HEAD",
): Promise<StalenessReport> {
  const manifest = await readSnapshotManifest(dir);
  if (manifest === undefined) throw new ExportError(2, INVALID_MANIFEST);
  const [commit, refCommit] = await Promise.all([
    resolveCommit(root, manifest.commit),
    resolveCommit(root, ref),
  ]);
  const [counts, committedAt] = await Promise.all([
    gitOutput(root, ["rev-list", "--left-right", "--count", `${commit}...${refCommit}`]),
    gitOutput(root, ["log", "-1", "--format=%cI", commit]),
  ]);
  const match = /^(\d+)\s+(\d+)$/.exec(counts);
  if (match?.[1] === undefined || match[2] === undefined) {
    throw new ExportError(1, "cannot count commits");
  }
  return {
    schema: STALENESS_SCHEMA,
    commit,
    committedAt,
    ref,
    refCommit,
    behind: Number(match[2]),
    ahead: Number(match[1]),
  };
}

function formatStaleness(report: StalenessReport): string {
  const { commit, committedAt, ref, refCommit, behind, ahead } = report;
  return (
    `snapshot ${commit} committed ${committedAt}\n` +
    `behind ${String(behind)}, ahead ${String(ahead)} of ${ref} at ${refCommit}\n`
  );
}

function isOperand(value: string | undefined): value is string {
  return value !== undefined && value !== "" && !value.startsWith("-");
}

interface StalenessOptions {
  readonly dir: string;
  readonly ref: string | undefined;
  readonly json: boolean;
}

function stalenessOptions(args: readonly string[]): StalenessOptions | undefined {
  const [dir, ...flags] = args;
  if (!isOperand(dir)) return undefined;
  let ref: string | undefined;
  let json = false;
  for (let i = 0; i < flags.length; i += 1) {
    const flag = flags[i];
    if (flag === "--json" && !json) {
      json = true;
      continue;
    }
    const value = flags[i + 1];
    if (flag !== "--ref" || ref !== undefined || !isOperand(value)) return undefined;
    ref = value;
    i += 1;
  }
  return { dir, ref, json };
}

async function reproduceCommand(root: string, dir: string): Promise<number> {
  const { code, lines } = await reproduceSnapshot(root, dir);
  const stream = code >= 2 ? process.stderr : process.stdout;
  for (const line of lines) stream.write(`${line}\n`);
  return code;
}

async function stalenessCommand(root: string, options: StalenessOptions): Promise<number> {
  const report = await snapshotStaleness(root, options.dir, options.ref);
  process.stdout.write(
    options.json ? `${JSON.stringify(report, null, 2)}\n` : formatStaleness(report),
  );
  return 0;
}

type Command = (root: string) => Promise<number>;

function parse(args: readonly string[]): Command | undefined {
  const [command, ...rest] = args;
  const [dir] = rest;
  if (command === "reproduce" && rest.length === 1 && isOperand(dir)) {
    return async (root) => await reproduceCommand(root, dir);
  }
  const options = command === "staleness" ? stalenessOptions(rest) : undefined;
  if (options === undefined) return undefined;
  return async (root) => await stalenessCommand(root, options);
}

async function cli(args: readonly string[]): Promise<number> {
  const command = parse(args);
  if (command === undefined) {
    process.stderr.write(USAGE);
    return 2;
  }
  const root = await repoRoot("snapshot-check");
  await assertPinnedBun(root);
  try {
    return await command(root);
  } catch (error) {
    const message = error instanceof ExportError ? error.message : "cannot check snapshot";
    process.stderr.write(`${message}\n`);
    return error instanceof ExportError ? error.code : 1;
  }
}

if (import.meta.main) {
  process.exit(await cli(process.argv.slice(2)));
}
