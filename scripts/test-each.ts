#!/usr/bin/env bun
// Runs every test file in its own `bun test` process, so one file's crash or
// leaked state cannot mask another, and fails when no test file is found.
import { runInherit } from "./run.js";
import { portableTestFiles } from "./test-files.js";

async function main(): Promise<void> {
  const files = await portableTestFiles();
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
