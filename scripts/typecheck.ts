#!/usr/bin/env bun
// Type-checks the root project (scripts/, test/) and every package. Packages are
// discovered, not listed, so a new package cannot be left out.
import { runInherit } from "./run.js";

export async function projects(root: string = process.cwd()): Promise<string[]> {
  const glob = new Bun.Glob("packages/*/tsconfig.json");
  const found = await Array.fromAsync(glob.scan({ cwd: root, onlyFiles: true }));
  return ["tsconfig.json", ...found.sort()];
}

async function main(): Promise<void> {
  const failed: string[] = [];
  for (const project of await projects()) {
    const code = await runInherit([process.execPath, "--bun", "tsc", "-p", project]);
    if (code !== 0) {
      failed.push(project);
    }
  }
  if (failed.length > 0) {
    console.error(`typecheck: failed in ${failed.join(", ")}`);
    process.exit(1);
  }
  console.error("typecheck: clean");
}

if (import.meta.main) {
  await main();
}
