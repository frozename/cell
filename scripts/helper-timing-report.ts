#!/usr/bin/env bun
// Aggregates the HELPER_TIMING_JSON lines the real Podman suite writes to stderr (opt-in through
// CELL_HELPER_TIMINGS=1) into one row per provenance, helper kind, action, launch mode and exit
// status.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const linePrefix = "HELPER_TIMING_JSON ";
type Phase = "identityCheckMs" | "processStartMs" | "firstByteMs" | "exitMs";
const launchModes = ["source", "entry-compiled", "entry-script"] as const;
type LaunchMode = (typeof launchModes)[number];
const provenances = ["benchmark", "suite"] as const;
/**
 * `benchmark`: the fixed warm repetitions the spawn benchmark forwards, labelled on the line.
 * `suite`: every other launch of the suite, whose lines carry no label.
 */
export type Provenance = (typeof provenances)[number];

/** Fewest launches a benchmark row needs before the decision note's criteria read it. */
export const decisionMinimum = 20;

export interface TimingSample {
  readonly provenance: Provenance;
  readonly kind: string;
  readonly action: string;
  readonly mode: LaunchMode;
  /** The helper's exit status, 128 plus the signal number when a signal killed it. */
  readonly exitCode: number;
  readonly identityCheckMs: number;
  readonly processStartMs: number;
  readonly firstByteMs: number | null;
  /** A first byte read only after the exit; never part of `firstByteMs`. */
  readonly postExitFirstByteMs: number | null;
  readonly exitMs: number;
}

export interface Percentiles {
  /** Samples behind the percentiles; `firstByteMs` counts only launches that wrote a byte. */
  readonly count: number;
  readonly p50: number | null;
  readonly p90: number | null;
}

export interface TimingRow {
  readonly provenance: Provenance;
  readonly kind: string;
  readonly action: string;
  readonly mode: LaunchMode;
  readonly exitCode: number;
  readonly count: number;
  /** Benchmark launches that exited 0, at least `decisionMinimum` of them: what the criteria read. */
  readonly decision: boolean;
  /** Launches whose only first byte came after the exit. */
  readonly postExitFirstBytes: number;
  readonly identityCheckMs: Percentiles;
  readonly processStartMs: Percentiles;
  readonly firstByteMs: Percentiles;
  readonly exitMs: Percentiles;
}

export interface TimingReport {
  readonly samples: number;
  /** Lines carrying the prefix that were not a valid sample. */
  readonly malformed: number;
  readonly decisionMinimum: number;
  readonly rows: readonly TimingRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLaunchMode(value: unknown): value is LaunchMode {
  return launchModes.some((mode) => mode === value);
}

function isProvenance(value: unknown): value is Provenance {
  return provenances.some((provenance) => provenance === value);
}

function isExitStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

function isMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Actions are short kebab-case names; anything else in a log line is not a timing the launcher wrote. */
const actionName = /^[a-z][a-z0-9-]{0,31}$/;

type Labels = Pick<TimingSample, "provenance" | "kind" | "action" | "mode" | "exitCode">;
type Phases = Omit<TimingSample, keyof Labels>;

function labelsOf(value: Record<string, unknown>): Labels | undefined {
  const { kind, action, mode, exitCode } = value;
  const provenance = value["provenance"] ?? "suite";
  if (kind !== "workspace" && kind !== "dependency") return undefined;
  if (typeof action !== "string" || !actionName.test(action)) return undefined;
  if (!isLaunchMode(mode) || !isProvenance(provenance) || !isExitStatus(exitCode)) return undefined;
  return { provenance, kind, action, mode, exitCode };
}

function phasesOf(value: Record<string, unknown>): Phases | undefined {
  const { identityCheckMs, processStartMs, firstByteMs, exitMs } = value;
  const postExitFirstByteMs = value["postExitFirstByteMs"] ?? null;
  if (!isMs(identityCheckMs) || !isMs(processStartMs) || !isMs(exitMs)) return undefined;
  if (firstByteMs !== null && !isMs(firstByteMs)) return undefined;
  if (postExitFirstByteMs !== null && !isMs(postExitFirstByteMs)) return undefined;
  if (firstByteMs !== null && postExitFirstByteMs !== null) return undefined;
  return { identityCheckMs, processStartMs, firstByteMs, postExitFirstByteMs, exitMs };
}

function toSample(value: unknown): TimingSample | undefined {
  if (!isRecord(value)) return undefined;
  const labels = labelsOf(value);
  const phases = phasesOf(value);
  return labels === undefined || phases === undefined ? undefined : { ...labels, ...phases };
}

function parseLine(line: string): TimingSample | "malformed" | undefined {
  const at = line.indexOf(linePrefix);
  if (at < 0) return undefined;
  try {
    return toSample(JSON.parse(line.slice(at + linePrefix.length))) ?? "malformed";
  } catch {
    return "malformed";
  }
}

/** Nearest rank: the smallest value with at least `fraction` of the samples at or below it. */
export function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1] ?? null;
}

function summarise(values: readonly number[]): Percentiles {
  const sorted = [...values].sort((left, right) => left - right);
  return { count: sorted.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9) };
}

function phaseValues(samples: readonly TimingSample[], phase: Phase): number[] {
  return samples.flatMap((sample) => sample[phase] ?? []);
}

/** Benchmark rows sort first; the padded status keeps statuses in numeric order. */
function rowKey({ provenance, kind, action, mode, exitCode }: TimingSample): string {
  return [provenance, kind, action, mode, String(exitCode).padStart(3, "0")].join("\0");
}

function toRow(group: readonly TimingSample[]): TimingRow[] {
  const [first] = group;
  if (first === undefined) return [];
  const { provenance, kind, action, mode, exitCode } = first;
  return [
    {
      provenance,
      kind,
      action,
      mode,
      exitCode,
      count: group.length,
      decision: provenance === "benchmark" && exitCode === 0 && group.length >= decisionMinimum,
      postExitFirstBytes: group.filter((sample) => sample.postExitFirstByteMs !== null).length,
      identityCheckMs: summarise(phaseValues(group, "identityCheckMs")),
      processStartMs: summarise(phaseValues(group, "processStartMs")),
      firstByteMs: summarise(phaseValues(group, "firstByteMs")),
      exitMs: summarise(phaseValues(group, "exitMs")),
    },
  ];
}

export function aggregateTimings(text: string): TimingReport {
  const groups = new Map<string, TimingSample[]>();
  let malformed = 0;
  let samples = 0;
  for (const line of text.split("\n")) {
    const parsed = parseLine(line);
    if (parsed === undefined) continue;
    if (parsed === "malformed") {
      malformed++;
      continue;
    }
    samples++;
    const key = rowKey(parsed);
    groups.set(key, [...(groups.get(key) ?? []), parsed]);
  }
  const rows = [...groups.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap(([, group]) => toRow(group));
  return { samples, malformed, decisionMinimum, rows };
}

function cell(value: number | null): string {
  return value === null ? "-" : value.toFixed(2);
}

function pair(percentiles: Percentiles): string[] {
  return [cell(percentiles.p50), cell(percentiles.p90)];
}

function launchesFrom(report: TimingReport, provenance: Provenance): number {
  return report.rows
    .filter((row) => row.provenance === provenance)
    .reduce((total, row) => total + row.count, 0);
}

function rowCells(row: TimingRow): string[] {
  return [
    row.provenance,
    row.kind,
    row.action,
    row.mode,
    String(row.exitCode),
    String(row.count),
    row.decision ? "yes" : "no",
    ...pair(row.identityCheckMs),
    ...pair(row.processStartMs),
    String(row.firstByteMs.count),
    ...pair(row.firstByteMs),
    String(row.postExitFirstBytes),
    ...pair(row.exitMs),
  ];
}

export function renderMarkdown(report: TimingReport): string {
  const launches = `${String(report.samples)} helper launches (${String(launchesFrom(report, "benchmark"))} benchmark, ${String(launchesFrom(report, "suite"))} suite)`;
  const lines = [
    "### Helper spawn cost (real rootless Podman suite)",
    "",
    `${launches}, ${String(report.malformed)} malformed lines. Milliseconds; p50 / p90. "status" is the exit status.`,
    "",
    `Decision data are the rows marked "yes": benchmark launches (warm, one at a time, compiled host, Podman called directly) that exited 0, at least ${String(report.decisionMinimum)} of them. Suite rows are the suite's incidental launches and are context only. "first byte n" counts the launches with a first byte before the exit; "post-exit" counts those whose only first byte came after it.`,
    "",
  ];
  if (report.rows.length === 0) {
    lines.push("No HELPER_TIMING_JSON lines were recorded.", "");
    return lines.join("\n");
  }
  lines.push(
    "| provenance | kind | action | mode | status | count | decision | identity p50 | identity p90 | start p50 | start p90 | first byte n | first byte p50 | first byte p90 | post-exit | exit p50 | exit p90 |",
    "| ---------- | ---- | ------ | ---- | -----: | ----: | -------- | -----------: | -----------: | --------: | --------: | -----------: | -------------: | -------------: | --------: | -------: | -------: |",
  );
  for (const row of report.rows) lines.push(`| ${rowCells(row).join(" | ")} |`);
  lines.push("");
  return lines.join("\n");
}

export async function writeReport(logPath: string, outputDirectory: string): Promise<TimingReport> {
  const text = await readFile(logPath, "utf8").catch(() => "");
  const report = aggregateTimings(text);
  await mkdir(outputDirectory, { recursive: true });
  await writeFile(
    join(outputDirectory, "helper-timings.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await writeFile(join(outputDirectory, "helper-timings.md"), renderMarkdown(report));
  return report;
}

async function main(argv: readonly string[]): Promise<number> {
  const [logPath, outputDirectory] = argv;
  if (logPath === undefined || outputDirectory === undefined) {
    console.error("usage: helper-timing-report.ts <stderr log> <output directory>");
    return 2;
  }
  const report = await writeReport(logPath, outputDirectory);
  console.error(`${String(report.samples)} helper launches in ${String(report.rows.length)} rows`);
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
