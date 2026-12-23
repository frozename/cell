import { type EnvSource, readEnv } from "@cell/executor";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execPath, getuid } from "node:process";
import { fileURLToPath } from "node:url";

import { helperTimingLinePrefix } from "#linux-helper-timing";

function unsafeAncestor(path: string, uid: number): string | undefined {
  for (let parent = path; ; parent = dirname(parent)) {
    const info = lstatSync(parent, { throwIfNoEntry: false });
    const search = info?.uid === 0 ? 0o001 : 0o100;
    if (
      info === undefined ||
      !info.isDirectory() ||
      (info.uid !== uid && info.uid !== 0) ||
      (info.mode & 0o1022) !== 0 ||
      (info.mode & search) === 0
    )
      return parent;
    if (parent === "/") return undefined;
  }
}

export function privateInstallDir(prefix: string, { requireTmpdir = false } = {}): string {
  const uid = getuid?.();
  if (uid === undefined) throw new Error("missing test uid");
  const candidates = requireTmpdir ? [tmpdir()] : [tmpdir(), `/run/user/${String(uid)}`, homedir()];
  const failures: string[] = [];
  for (const candidate of candidates) {
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch {
      failures.push(`${candidate}: cannot resolve directory`);
      continue;
    }
    const rejected = unsafeAncestor(canonical, uid);
    if (rejected !== undefined) {
      failures.push(`${candidate}: unsafe ancestor ${rejected}`);
      continue;
    }
    const dir = realpathSync(mkdtempSync(join(canonical, prefix)));
    chmodSync(dir, 0o700);
    return dir;
  }
  throw new Error("no private helper install directory\n" + failures.join("\n"));
}

export function writeHostEntry(
  dir: string,
  mainPath: string,
  { wired }: { readonly wired: boolean },
): string {
  const source = join(dir, "src");
  const scope = join(source, "node_modules", "@cell");
  mkdirSync(scope, { recursive: true });
  symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(scope, "backends"), "dir");
  const entry = join(source, "entry.ts");
  const loadMain = `await import(${JSON.stringify(mainPath)});\n`;
  writeFileSync(
    entry,
    wired
      ? `import { runCellHelperIfRequested } from "@cell/backends/helper-entry";

const dispatched = await runCellHelperIfRequested();
if (Object.is(dispatched, false)) ${loadMain}`
      : loadMain,
  );
  return entry;
}

/** The line the spawn benchmark host writes to stderr between its warm-up and its measured launches. */
export const benchmarkMeasuredMarker = "HELPER_TIMING_BENCH_MEASURED";

export type TimingRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timingRecords(lines: readonly string[]): TimingRecord[] {
  return lines.flatMap((line) => {
    const at = line.indexOf(helperTimingLinePrefix);
    if (at < 0) return [];
    const value: unknown = JSON.parse(line.slice(at + helperTimingLinePrefix.length));
    if (!isRecord(value)) throw new Error("a timing line is not a JSON object");
    return [value];
  });
}

/**
 * A benchmark host's timing records from its captured stderr: the warm-up launches before its
 * marker line, the measured ones after it.
 */
export function benchmarkTimings(stderr: string): {
  readonly warmup: TimingRecord[];
  readonly measured: TimingRecord[];
} {
  const lines = stderr.split("\n");
  const marker = lines.indexOf(benchmarkMeasuredMarker);
  if (marker < 0 || lines.lastIndexOf(benchmarkMeasuredMarker) !== marker)
    throw new Error("the benchmark host must write its marker line exactly once");
  return {
    warmup: timingRecords(lines.slice(0, marker)),
    measured: timingRecords(lines.slice(marker + 1)),
  };
}

/**
 * A benchmark host's stderr for an assertion message: every other line kept, its timing lines
 * left out and counted. A failed test prints the message to the suite's stderr, which the CI
 * capture reads, so a raw timing line there would be counted as an unlabelled suite launch.
 */
export function benchmarkDiagnostics(stderr: string): string {
  const lines = stderr.split("\n");
  const kept = lines.filter((line) => !line.includes(helperTimingLinePrefix));
  const omitted = lines.length - kept.length;
  return [...kept, `(${String(omitted)} helper timing lines left out)`].join("\n");
}

/**
 * Writes measured benchmark records to this process's stderr, where the CI capture reads them,
 * labelled `provenance: "benchmark"` so the report keeps them apart from the suite's incidental
 * launches. Only when this process has the timing opt-in, so a plain local run prints nothing.
 */
export function forwardBenchmarkTimings(
  records: readonly TimingRecord[],
  source?: EnvSource,
  write: (line: string) => void = (line) => {
    console.error(line);
  },
): void {
  if (readEnv("CELL_HELPER_TIMINGS", source) !== "1") return;
  for (const record of records)
    write(helperTimingLinePrefix + JSON.stringify({ ...record, provenance: "benchmark" }));
}

export interface RunOptions {
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly stdin?: string;
}

export async function run(
  argv: readonly string[],
  { cwd, env, stdin }: RunOptions,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([...argv], {
    cwd,
    env,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function build(entry: string, outfile: string, flags: string[], mode: number): Promise<void> {
  const { code, stderr } = await run([execPath, "build", ...flags, entry, "--outfile", outfile], {
    cwd: dirname(entry),
    env: { PATH: "/usr/bin:/bin" },
  });
  if (code !== 0) throw new Error(`host build exited ${String(code)}\n${stderr}`);
  chmodSync(outfile, mode);
}

export async function buildCompiled(entry: string, outfile: string): Promise<void> {
  await build(
    entry,
    outfile,
    ["--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"],
    0o755,
  );
}

// The entry uses top-level await, which is why bytecode mode requires the ESM format.
export async function buildCompiledBytecode(entry: string, outfile: string): Promise<void> {
  await build(
    entry,
    outfile,
    [
      "--compile",
      "--bytecode",
      "--format=esm",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
    ],
    0o755,
  );
}

export async function buildBundle(entry: string, outfile: string): Promise<void> {
  await build(entry, outfile, ["--target=bun"], 0o644);
}

export function installBun(dir: string): string {
  const bun = join(dir, "bun");
  copyFileSync(execPath, bun);
  chmodSync(bun, 0o755);
  return bun;
}

export function writeReplacement(dir: string): string {
  const path = join(dir, "replacement");
  writeFileSync(path, '#!/bin/sh\n: > "${0%/*}/replacement-ran"\nexit 0\n', { mode: 0o755 });
  return path;
}
