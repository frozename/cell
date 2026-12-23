#!/usr/bin/env bun
// `bun scripts/mutation-pass.ts`: the mutation pass over the security-review fix code (#62).
// Applies one mutant at a time to the working tree, runs the bun tests named for it, records
// killed (the tests failed) or survived (they passed), and restores the file before the next
// one. Run it on a clean tree: a mutant edits a tracked file in place for the length of its run.
import { writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Mutant, MutantSet } from "./mutants/types.js";

import { assertPinnedBun } from "./bun-version.js";
import { MUTANT_SETS } from "./mutants/index.js";

export type Outcome = "equivalent" | "invalid" | "killed" | "linux-only" | "stale" | "survived";

export interface MutantResult {
  readonly id: string;
  readonly fix: string;
  readonly outcome: Outcome;
  readonly timedOut: boolean;
}

export interface PassOptions {
  readonly root: string;
  /** Run Linux-only mutants against their real-Podman tests instead of recording them. */
  readonly linux: boolean;
  readonly timeoutMs: number;
  readonly verbose: boolean;
}

export interface TestRun {
  readonly code: number;
  readonly timedOut: boolean;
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

export async function runTests(
  cwd: string,
  tests: readonly string[],
  timeoutMs: number,
  verbose = false,
): Promise<TestRun> {
  const output = verbose ? "inherit" : "ignore";
  const proc = Bun.spawn([process.execPath, "test", ...tests.map((test) => `./${test}`)], {
    cwd,
    stdin: "ignore",
    stdout: output,
    stderr: output,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const code = await proc.exited;
  return { code, timedOut: proc.signalCode === "SIGKILL" };
}

function testRun(mutant: Mutant, options: PassOptions): { cwd: string; tests: readonly string[] } {
  if (mutant.linux === undefined) return { cwd: options.root, tests: mutant.tests };
  const prefix = `${LINUX_PACKAGE}/`;
  return {
    cwd: join(options.root, LINUX_PACKAGE),
    tests: mutant.linux.map((test) => (test.startsWith(prefix) ? test.slice(prefix.length) : test)),
  };
}

/** The file being mutated, so an interrupt can put it back. */
let pendingRestore: { path: string; original: string } | undefined;

export async function runMutant(
  fix: string,
  mutant: Mutant,
  options: PassOptions,
): Promise<MutantResult> {
  const result = (outcome: Outcome, timedOut = false): MutantResult => ({
    id: mutant.id,
    fix,
    outcome,
    timedOut,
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
  const { cwd, tests } = testRun(mutant, options);
  pendingRestore = { path, original };
  await writeFile(path, mutated);
  try {
    const run = await runTests(cwd, tests, options.timeoutMs, options.verbose);
    return result(run.code === 0 ? "survived" : "killed", run.timedOut);
  } finally {
    await writeFile(path, original);
    pendingRestore = undefined;
  }
}

/** Every distinct test set must pass unmutated, or a failure would read as a kill. */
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
    const run = await runTests(cwd, tests, options.timeoutMs, options.verbose);
    if (run.code !== 0) failed.push(tests.join(" "));
  }
  return failed;
}

export function summarize(results: readonly MutantResult[]): string[] {
  const fixes = [...new Set(results.map((result) => result.fix))];
  return fixes.map((fix) => {
    const own = results.filter((result) => result.fix === fix);
    const count = (outcome: Outcome): string =>
      String(own.filter((result) => result.outcome === outcome).length);
    return `${fix}: ${String(own.length)} mutants, ${count("killed")} killed, ${count("survived")} survived, ${count("linux-only")} linux-only, ${count("equivalent")} equivalent, ${count("stale")} stale, ${count("invalid")} invalid`;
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

async function main(): Promise<void> {
  const root = join(import.meta.dir, "..");
  await assertPinnedBun(root);
  const cli = parseCli(process.argv.slice(2));
  const sets = selectSets(MUTANT_SETS, cli.fixes, cli.ids);
  if (cli.list) {
    for (const set of sets)
      process.stdout.write(`${set.fix}: ${String(set.mutants.length)} mutants\n`);
    return;
  }
  const options: PassOptions = { root, ...cli };
  const failed = await baselineFailures(sets, options);
  if (failed.length > 0) {
    console.error(`mutation-pass: unmutated baseline failed for: ${failed.join("; ")}`);
    process.exit(1);
  }
  process.on("SIGINT", () => {
    if (pendingRestore !== undefined) writeFileSync(pendingRestore.path, pendingRestore.original);
    process.exit(130);
  });
  const results: MutantResult[] = [];
  for (const set of sets) {
    for (const mutant of set.mutants) {
      const result = await runMutant(set.fix, mutant, options);
      results.push(result);
      process.stdout.write(`${result.outcome.padEnd(10)} ${mutant.id}  ${mutant.change}\n`);
    }
  }
  for (const line of summarize(results)) process.stdout.write(`${line}\n`);
  if (cli.report !== undefined)
    await writeFile(cli.report, `${JSON.stringify(results, null, 2)}\n`);
  const open = new Set<Outcome>(["invalid", "stale", "survived"]);
  if (results.some((result) => open.has(result.outcome))) {
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
