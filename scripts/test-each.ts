#!/usr/bin/env bun
// Runs every test file in its own `bun test` process, so one file's crash or
// leaked state cannot mask another, and fails when no test file is found.
import { gitLines, runInherit } from "./run.js";

async function main(): Promise<void> {
  const files = (
    await gitLines(["ls-files", "--cached", "--others", "--exclude-standard", "--", "*.test.ts"])
  )
    // The dedicated Linux workflow step owns this real-host suite; the ordinary matrix test pass must stay portable.
    .filter((file) => !file.startsWith("packages/backends/test/linux-real/"))
    .filter((file) => !file.startsWith("test/linux-real/"))
    .sort();
  if (files.length === 0) {
    console.error("test-each: no test files found");
    process.exit(1);
  }
  const failed: string[] = [];
  for (const file of files) {
    const code = await runInherit([process.execPath, "test", `./${file}`]);
    if (code !== 0) {
      failed.push(file);
    }
  }
  if (failed.length > 0) {
    console.error(`test-each: ${String(failed.length)} of ${String(files.length)} file(s) failed`);
    for (const file of failed) {
      console.error(`  ${file}`);
    }
    process.exit(1);
  }
  console.error(`test-each: ${String(files.length)} file(s) passed`);
}

await main();
