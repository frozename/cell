import { readEnv } from "@cell/executor";
import { expect, test } from "bun:test";
import { join } from "node:path";

function numericLines(output: string): number[] {
  return output
    .trim()
    .split("\n")
    .map((line) => Number(line));
}

function bodySize(): number {
  const configured = readEnv("CELL_SYNC_APPLY_MEMORY_MIB");
  if (configured === undefined || configured === "64") return 64 * 1024 * 1024;
  if (configured === "512") return 512 * 1024 * 1024;
  throw new TypeError("CELL_SYNC_APPLY_MEMORY_MIB must be 64 or 512");
}

async function measured(...args: readonly string[]): Promise<number[]> {
  const script = join(import.meta.dir, "sync-apply-memory-child.ts");
  const child = Bun.spawn([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  return numericLines(stdout);
}

// Kills: retaining a second payload copy during trusted sync-apply parsing, validation or installation, or moving the baseline after body allocation.
test("sync apply peak memory stays within 1.1 times the body size", async () => {
  const [baseline, afterBody, peak, bodyBytes] = await measured();
  const configuredBodyBytes = bodySize();
  expect(baseline).toBeGreaterThan(0);
  expect(afterBody).toBeGreaterThanOrEqual(baseline ?? 0);
  expect(peak).toBeGreaterThanOrEqual(afterBody ?? 0);
  expect(bodyBytes).toBe(configuredBodyBytes);
  const allocationRatio = ((afterBody ?? 0) - (baseline ?? 0)) / (bodyBytes ?? 1);
  const ratio = ((peak ?? 0) - (baseline ?? 0)) / (bodyBytes ?? 1);
  // The baseline is current RSS before the archive exists; peak is the child's absolute maxRSS.
  // Their growth is measured against the complete wire body. The trusted node path owns that
  // body, so one resident copy plus bounded hashing and metadata noise must fit within 1.1x.
  // Reference local measurements were about 1.01x at 64 MiB and 1.001x at 512 MiB.
  // 64 MiB is large enough to dominate child-runtime noise without making memory-limited CI runners unreliable.
  expect(allocationRatio).toBeGreaterThan(0.8);
  // Branch-coverage instrumentation allocates on every executed branch, so under it only the
  // former multi-copy behaviour (about 3x) is excluded.
  const instrumented = readEnv("CELL_PARSER_COVERAGE_OUTPUT") !== undefined;
  expect(ratio).toBeLessThan(instrumented ? 2.5 : 1.1);
}, 120_000);

// Kills: counting much less for the entries of an archive than an apply of many small ones takes.
test("an apply of many small files stays near its body and the memory counted for its entries", async () => {
  const [baseline, , peak, bodyBytes, counted] = await measured("entries");
  expect(counted).toBeGreaterThan(bodyBytes ?? 0);
  const growth = (peak ?? 0) - (baseline ?? 0);
  // About 1.0 to 1.5 in local measurements: when the runtime collects garbage decides the rest.
  const instrumented = readEnv("CELL_PARSER_COVERAGE_OUTPUT") !== undefined;
  const limit = instrumented ? 4 : 2;
  expect(growth / ((bodyBytes ?? 0) + (counted ?? 0))).toBeLessThan(limit);
}, 120_000);
