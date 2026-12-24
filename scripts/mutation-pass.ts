#!/usr/bin/env bun
// `bun scripts/mutation-pass.ts`: the mutation pass over the security-review fix code (#62).
// Applies one mutant at a time to the working tree, runs the bun tests named for it, records
// survived (they passed) or, once a failure is confirmed, killed, and restores the file before the
// next one. Run it on a clean tree: a mutant edits a tracked file in place for the length of its run.
import type { Subprocess } from "bun";

import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Mutant, MutantSet } from "./mutants/types.js";

import { assertPinnedBun } from "./bun-version.js";
import { MUTANT_SETS } from "./mutants/index.js";

export type Outcome =
  "equivalent" | "invalid" | "killed" | "linux-only" | "stale" | "survived" | "unconfirmed";

export interface MutantResult {
  readonly id: string;
  readonly fix: string;
  readonly outcome: Outcome;
  readonly timedOut: boolean;
  /**
   * For a kill, the tests that failed in both runs with the mutant applied: its evidence. For an
   * unconfirmed mutant, the failures that could not be confirmed.
   */
  readonly failed: readonly string[];
}

export interface PassOptions {
  readonly root: string;
  /** A scratch directory for test output; nothing in the tree is written but the mutated file. */
  readonly scratch: string;
  /** Run Linux-only mutants against their real-Podman tests instead of recording them. */
  readonly linux: boolean;
  readonly timeoutMs: number;
  readonly verbose: boolean;
}

export interface TestRun {
  readonly code: number;
  readonly timedOut: boolean;
  readonly failed: readonly string[];
  /** The test files the failed tests are in, as the run named them. */
  readonly failedFiles: readonly string[];
}

const LINUX_PACKAGE = "packages/backends";
const DEFAULT_TIMEOUT_MS = 120_000;

export class StaleMutant extends Error {}

export function occurrences(source: string, find: string): number {
  if (find === "") return 0;
  let count = 0;
  for (let at = source.indexOf(find); at !== -1; at = source.indexOf(find, at + 1)) count += 1;
  return count;
}

export function applyMutant(source: string, mutant: Pick<Mutant, "find" | "replace">): string {
  const count = occurrences(source, mutant.find);
  if (count !== 1) throw new StaleMutant(`expected one match, found ${String(count)}`);
  const at = source.indexOf(mutant.find);
  return source.slice(0, at) + mutant.replace + source.slice(at + mutant.find.length);
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** A mutant that does not parse would fail every test for the wrong reason. */
export function parses(source: string): boolean {
  try {
    transpiler.transformSync(source);
    return true;
  } catch {
    return false;
  }
}

/** Names of the failed tests in bun test output, without their timings. */
export function failedTests(output: string): string[] {
  return failures(output).map((failure) => failure.name);
}

/**
 * Each failed test with the file bun printed it under, or "" before any file header. Under GitHub
 * Actions bun opens each file's header with a `::group::` workflow command.
 */
export function failures(output: string): { readonly file: string; readonly name: string }[] {
  const found: { file: string; name: string }[] = [];
  let file = "";
  for (const line of output.split("\n")) {
    const header = /^(?:::group::)?(\S+\.[cm]?[jt]sx?):$/.exec(line);
    if (header !== null) file = header[1] ?? "";
    if (line.startsWith("(fail) "))
      found.push({ file, name: line.slice("(fail) ".length).replace(/ \[[\d.]+m?s\]$/, "") });
  }
  return found;
}

/** The test run of the mutant being run, so a signal can stop it with the pass. */
let activeRun: Subprocess | undefined;

/**
 * Stops every process left in a test run's group, such as a test's child that ignores SIGTERM,
 * which would otherwise load every later run of the pass.
 */
function stopGroup(leader: number): void {
  try {
    process.kill(-leader, "SIGKILL");
  } catch (error) {
    if (!groupAlreadyGone(error)) throw error;
  }
}

/**
 * Whether a failed stop of a test run's group means nothing of the run is left: ESRCH, no process
 * in the group, or EPERM, none in it that this user may signal, as when its id has been reused.
 */
export function groupAlreadyGone(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error.code === "ESRCH" || error.code === "EPERM")
  );
}

export async function runTests(
  cwd: string,
  tests: readonly string[],
  options: Pick<PassOptions, "scratch" | "timeoutMs" | "verbose">,
): Promise<TestRun> {
  // A file, not a pipe: a test's orphaned child holding a pipe open must not stall the pass.
  const log = join(options.scratch, "test-output.log");
  // The child writes from the start of the file without truncating it, so clear the last run's.
  await rm(log, { force: true });
  const proc = Bun.spawn([process.execPath, "test", ...tests.map((test) => `./${test}`)], {
    cwd,
    stdin: "ignore",
    stdout: "ignore",
    stderr: Bun.file(log),
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
    // Its own process group, so whatever the run leaves behind can be stopped with it.
    detached: true,
  });
  activeRun = proc;
  let code: number;
  try {
    code = await proc.exited;
  } finally {
    activeRun = undefined;
    stopGroup(proc.pid);
  }
  const output = await readFile(log, "utf8").catch(() => "");
  if (options.verbose) process.stderr.write(output);
  const failed = failures(output);
  return {
    code,
    timedOut: proc.signalCode === "SIGKILL",
    failed: failed.map((failure) => failure.name),
    failedFiles: [...new Set(failed.map((failure) => failure.file))],
  };
}

function testRun(mutant: Mutant, options: PassOptions): { cwd: string; tests: readonly string[] } {
  if (mutant.linux === undefined) return { cwd: options.root, tests: mutant.tests };
  const prefix = `${LINUX_PACKAGE}/`;
  return {
    cwd: join(options.root, LINUX_PACKAGE),
    tests: mutant.linux.map((test) => (test.startsWith(prefix) ? test.slice(prefix.length) : test)),
  };
}

/** Whether a mutant still applies to the tree: one match and a parsable result. Writes nothing. */
export async function checkMutant(
  root: string,
  mutant: Mutant,
): Promise<"invalid" | "ok" | "stale"> {
  const source = await readFile(join(root, mutant.file), "utf8");
  try {
    return parses(applyMutant(source, mutant)) ? "ok" : "invalid";
  } catch (error) {
    if (error instanceof StaleMutant) return "stale";
    throw error;
  }
}

/** The file being mutated, so an interrupt can put it back. */
let pendingRestore: { path: string; original: string } | undefined;

type Evidence = Pick<TestRun, "failed" | "timedOut">;

/** The files to run again for a failed run: those its failures name, or the whole set. */
export function rerunFiles(run: TestRun, tests: readonly string[]): readonly string[] {
  if (run.timedOut) return tests;
  const failed = tests.filter((test) => run.failedFiles.includes(test));
  return failed.length > 0 ? failed : tests;
}

/**
 * The evidence two failed runs with the mutant applied share: the same test failed in both, both
 * hung, or both failed without naming a test. Undefined when the second run does not repeat the
 * first, as a test that fails under load alone does not.
 */
export function reproduced(first: TestRun, again: TestRun): Evidence | undefined {
  if (first.timedOut) return again.timedOut ? { timedOut: true, failed: [] } : undefined;
  if (again.timedOut || again.code === 0) return undefined;
  if (first.failed.length === 0)
    return again.failed.length === 0 ? { timedOut: false, failed: [] } : undefined;
  const failed = [...new Set(first.failed.filter((name) => again.failed.includes(name)))];
  return failed.length > 0 ? { timedOut: false, failed } : undefined;
}

interface MutatedRuns {
  readonly first: TestRun;
  readonly retry: readonly string[];
  readonly evidence: Evidence | undefined;
}

/** Runs the tests with the mutant in the tree, and once more if they fail; always restores. */
async function runMutated(
  path: string,
  original: string,
  mutated: string,
  { cwd, tests }: { cwd: string; tests: readonly string[] },
  options: PassOptions,
): Promise<MutatedRuns> {
  pendingRestore = { path, original };
  await writeFile(path, mutated);
  try {
    const first = await runTests(cwd, tests, options);
    if (first.code === 0 && !first.timedOut) return { first, retry: [], evidence: undefined };
    const retry = rerunFiles(first, tests);
    return { first, retry, evidence: reproduced(first, await runTests(cwd, retry, options)) };
  } finally {
    await writeFile(path, original);
    pendingRestore = undefined;
  }
}

/**
 * A kill counts only when it is confirmed: the tests that failed must fail again with the mutant
 * and then pass, within the time limit, without it. Anything else is unconfirmed and stays open.
 */
export async function runMutant(
  fix: string,
  mutant: Mutant,
  options: PassOptions,
): Promise<MutantResult> {
  const result = (outcome: Outcome, run?: Evidence): MutantResult => ({
    id: mutant.id,
    fix,
    outcome,
    timedOut: run?.timedOut ?? false,
    failed: run?.failed ?? [],
  });
  if (mutant.equivalent !== undefined) return result("equivalent");
  if (mutant.linux !== undefined && !options.linux) return result("linux-only");
  const path = join(options.root, mutant.file);
  const original = await readFile(path, "utf8");
  let mutated: string;
  try {
    mutated = applyMutant(original, mutant);
  } catch (error) {
    if (error instanceof StaleMutant) return result("stale");
    throw error;
  }
  if (!parses(mutated)) return result("invalid");
  const run = testRun(mutant, options);
  const { first, retry, evidence } = await runMutated(path, original, mutated, run, options);
  if (first.code === 0 && !first.timedOut) return result("survived", first);
  if (evidence === undefined) return result("unconfirmed", first);
  const clean = await runTests(run.cwd, retry, options);
  return result(clean.code === 0 && !clean.timedOut ? "killed" : "unconfirmed", evidence);
}

/** What a failed baseline run shows, so a failure under load can be told from a regression. */
function baselineDetail(run: TestRun): string {
  if (run.timedOut) return " (timed out)";
  return run.failed.length > 0 ? ` (failed: ${run.failed.join(", ")})` : "";
}

/**
 * Every distinct test set must pass unmutated, or a failure would read as a kill. Each failed set
 * is named with the tests that failed in it.
 */
export async function baselineFailures(
  sets: readonly MutantSet[],
  options: PassOptions,
): Promise<string[]> {
  const seen = new Map<string, { cwd: string; tests: readonly string[] }>();
  for (const mutant of sets.flatMap((set) => set.mutants)) {
    if (mutant.equivalent !== undefined) continue;
    if (mutant.linux !== undefined && !options.linux) continue;
    const run = testRun(mutant, options);
    seen.set(`${run.cwd}\0${run.tests.join("\0")}`, run);
  }
  const failed: string[] = [];
  for (const { cwd, tests } of seen.values()) {
    const run = await runTests(cwd, tests, options);
    if (run.code !== 0) failed.push(`${tests.join(" ")}${baselineDetail(run)}`);
  }
  return failed;
}

export function summarize(results: readonly MutantResult[]): string[] {
  const fixes = [...new Set(results.map((result) => result.fix))];
  return fixes.map((fix) => {
    const own = results.filter((result) => result.fix === fix);
    const count = (outcome: Outcome): string =>
      String(own.filter((result) => result.outcome === outcome).length);
    return `${fix}: ${String(own.length)} mutants, ${count("killed")} killed, ${count("survived")} survived, ${count("unconfirmed")} unconfirmed, ${count("linux-only")} linux-only, ${count("equivalent")} equivalent, ${count("stale")} stale, ${count("invalid")} invalid`;
  });
}

export function selectSets(
  sets: readonly MutantSet[],
  fixes: readonly string[],
  ids: readonly string[],
): MutantSet[] {
  return sets
    .filter((set) => fixes.length === 0 || fixes.includes(set.fix.replace(/^#/, "")))
    .map((set) => ({
      ...set,
      mutants: set.mutants.filter((mutant) => ids.length === 0 || ids.includes(mutant.id)),
    }))
    .filter((set) => set.mutants.length > 0);
}

interface Cli {
  readonly fixes: string[];
  readonly ids: string[];
  readonly linux: boolean;
  readonly list: boolean;
  readonly report: string | undefined;
  readonly timeoutMs: number;
  readonly verbose: boolean;
}

const USAGE =
  "usage: mutation-pass.ts [--fix <n>]... [--id <mutant>]... [--linux] [--list] [--report <file>] [--timeout-ms <n>] [--verbose]";

function parseCli(args: readonly string[]): Cli {
  const cli = {
    fixes: [] as string[],
    ids: [] as string[],
    linux: false,
    list: false,
    report: undefined as string | undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    verbose: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = (): string => {
      index += 1;
      const next = args[index];
      if (next === undefined) throw new Error(USAGE);
      return next;
    };
    if (flag === "--fix") cli.fixes.push(value().replace(/^#/, ""));
    else if (flag === "--id") cli.ids.push(value());
    else if (flag === "--linux") cli.linux = true;
    else if (flag === "--list") cli.list = true;
    else if (flag === "--report") cli.report = value();
    else if (flag === "--timeout-ms") cli.timeoutMs = Number(value());
    else if (flag === "--verbose") cli.verbose = true;
    else throw new Error(USAGE);
  }
  if (!Number.isSafeInteger(cli.timeoutMs) || cli.timeoutMs <= 0) throw new Error(USAGE);
  return cli;
}

async function runPass(sets: readonly MutantSet[], options: PassOptions): Promise<MutantResult[]> {
  const failed = await baselineFailures(sets, options);
  if (failed.length > 0) {
    throw new Error(`mutation-pass: unmutated baseline failed for: ${failed.join("; ")}`);
  }
  const results: MutantResult[] = [];
  for (const set of sets) {
    for (const mutant of set.mutants) {
      const result = await runMutant(set.fix, mutant, options);
      results.push(result);
      const evidence = result.failed[0] === undefined ? "" : `  [${result.failed[0]}]`;
      process.stdout.write(
        `${result.outcome.padEnd(10)} ${mutant.id}  ${mutant.change}${result.timedOut ? "  [timed out]" : evidence}\n`,
      );
    }
  }
  return results;
}

/** Prints each set's size and every mutant that no longer applies; true when all apply. */
async function listSets(root: string, sets: readonly MutantSet[]): Promise<boolean> {
  let broken = 0;
  for (const set of sets) {
    process.stdout.write(`${set.fix}: ${String(set.mutants.length)} mutants\n`);
    for (const mutant of set.mutants) {
      const state = await checkMutant(root, mutant);
      if (state === "ok") continue;
      broken += 1;
      process.stdout.write(`  ${state} ${mutant.id}\n`);
    }
  }
  return broken === 0;
}

const SIGNAL_EXIT = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/**
 * Puts the mutated file back and stops its test run when the pass is interrupted, hung up on or
 * terminated (a job timeout sends SIGTERM), so no signal but SIGKILL leaves a mutation behind.
 */
export function restoreOnSignal(): void {
  for (const [signal, code] of Object.entries(SIGNAL_EXIT)) {
    process.on(signal, () => {
      if (activeRun !== undefined) stopGroup(activeRun.pid);
      if (pendingRestore !== undefined) writeFileSync(pendingRestore.path, pendingRestore.original);
      process.exit(code);
    });
  }
}

async function main(): Promise<void> {
  const root = join(import.meta.dir, "..");
  await assertPinnedBun(root);
  const cli = parseCli(process.argv.slice(2));
  const sets = selectSets(MUTANT_SETS, cli.fixes, cli.ids);
  if (cli.list) {
    if (!(await listSets(root, sets))) process.exit(1);
    return;
  }
  restoreOnSignal();
  const scratch = await mkdtemp(join(tmpdir(), "cell-mutation-pass-"));
  let results: MutantResult[];
  try {
    results = await runPass(sets, { root, scratch, ...cli });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  for (const line of summarize(results)) process.stdout.write(`${line}\n`);
  if (cli.report !== undefined)
    await writeFile(cli.report, `${JSON.stringify(results, null, 2)}\n`);
  const open = new Set<Outcome>(["invalid", "stale", "survived", "unconfirmed"]);
  if (results.some((result) => open.has(result.outcome))) process.exit(1);
}

if (import.meta.main) {
  await main();
}
