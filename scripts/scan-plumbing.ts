import { lstat, readlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { gitLines, run } from "./run.js";

export const MAX_SCAN_BYTES = 5_000_000;

export interface ScanPlan {
  readonly paths: readonly string[];
  readonly read: (path: string) => Promise<Uint8Array | null>;
}

export interface ScanPlanOptions {
  readonly diffFilter?: string;
  readonly includeHistoryOption?: boolean;
  readonly preserveLegacyReads?: boolean;
}

export async function readIndexed(root: string, rel: string): Promise<Uint8Array | null> {
  const object = `:./${rel}`;
  const size = await run(["git", "cat-file", "-s", object], root);
  if (size.code !== 0 || Number(size.stdout.trim()) > MAX_SCAN_BYTES) {
    return null;
  }
  const proc = Bun.spawn(["git", "show", object], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [bytes, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
  return code === 0 && bytes.byteLength <= MAX_SCAN_BYTES ? bytes : null;
}

export async function readDisk(path: string): Promise<Uint8Array | null> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      return Buffer.from(target);
    }
  } catch {
    return null;
  }
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size > MAX_SCAN_BYTES) {
    return null;
  }
  const bytes = await file.bytes();
  return bytes.byteLength <= MAX_SCAN_BYTES ? bytes : null;
}

async function readDiskLegacy(path: string): Promise<Uint8Array | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.bytes() : null;
}

export async function repoRoot(label: string): Promise<string> {
  const result = await run(["git", "rev-parse", "--show-toplevel"]);
  if (result.code !== 0) {
    console.error(`${label}: not inside a git repository`);
    process.exit(2);
  }
  return result.stdout.trim();
}

export async function planScan(
  argv: readonly string[],
  root: string,
  label: string,
  options: ScanPlanOptions = {},
): Promise<ScanPlan> {
  const diskReader = options.preserveLegacyReads === true ? readDiskLegacy : readDisk;
  const explicit = argv.filter(
    (arg) => arg !== "--staged" && !(options.includeHistoryOption === true && arg === "--history"),
  );
  if (explicit.some((arg) => arg.startsWith("-"))) {
    console.error(`usage: ${label}.ts [--staged] [file ...]`);
    process.exit(2);
  }
  if (explicit.length > 0) {
    return { paths: explicit.map((arg) => resolve(process.cwd(), arg)), read: diskReader };
  }
  if (argv.includes("--staged")) {
    const staged = await gitLines(
      ["diff", "--cached", "--name-only", `--diff-filter=${options.diffFilter ?? "ACMRT"}`],
      root,
    );
    return {
      paths: staged,
      read:
        options.preserveLegacyReads === true
          ? async (path): Promise<Uint8Array | null> => await readIndexedLegacy(root, path)
          : async (path): Promise<Uint8Array | null> => await readIndexed(root, path),
    };
  }
  const present = await gitLines(["ls-files", "--cached", "--others", "--exclude-standard"], root);
  return {
    paths: present,
    read: async (path) => await diskReader(isAbsolute(path) ? path : join(root, path)),
  };
}

export async function scanPlan<F>(
  plan: ScanPlan,
  scan: (bytes: Uint8Array, path: string) => F[],
  format: (finding: F) => string,
  summary: string,
  failClosed = true,
): Promise<number> {
  const findings: F[] = [];
  let scanned = 0;
  let unreadable = 0;
  for (const path of plan.paths) {
    const bytes = await plan.read(path);
    if (bytes === null) {
      unreadable += 1;
      if (failClosed) console.error(`${summary}: skipped ${path}`);
      continue;
    }
    scanned += 1;
    findings.push(...scan(bytes, path));
  }
  for (const finding of findings) {
    console.error(format(finding));
  }
  if (findings.length > 0 || (failClosed && unreadable > 0)) {
    console.error(
      `${summary}: ${String(findings.length)} finding(s), ${String(unreadable)} skipped file(s)`,
    );
    return 1;
  }
  console.error(`${summary}: clean (${String(scanned)} file(s) scanned)`);
  return 0;
}

async function readIndexedLegacy(root: string, rel: string): Promise<Uint8Array | null> {
  const proc = Bun.spawn(["git", "show", `:${rel}`], {
    cwd: root,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [bytes, code] = await Promise.all([new Response(proc.stdout).bytes(), proc.exited]);
  return code === 0 ? bytes : null;
}
