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

// Kills: retaining a second payload copy during trusted sync-apply parsing, validation or installation, or moving the baseline after body allocation.
test("sync apply peak memory stays within 1.1 times the body size", async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "sync-apply-memory-child.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  const [baseline, afterBody, peak, bodyBytes] = numericLines(stdout);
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
