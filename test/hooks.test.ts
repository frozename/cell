import { expect, test } from "bun:test";
import { join } from "node:path";

import { ROOT } from "./repo.js";

async function hookLines(hook: string): Promise<string[]> {
  const text = await Bun.file(join(ROOT, ".husky", hook)).text();
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

// Kills: lint-staged (and the tools it starts) running under Node instead of Bun.
test("pre-commit runs lint-staged under Bun", async () => {
  const lines = await hookLines("pre-commit");
  expect(lines).toContain("bunx --bun lint-staged");
  expect(lines.filter((line) => line.includes("lint-staged"))).toEqual(["bunx --bun lint-staged"]);
});
