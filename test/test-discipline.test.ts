import { expect, test } from "bun:test";
import { join } from "node:path";

import { repoFiles, ROOT } from "./repo.js";

// `test` or `it`, optionally with modifiers (`test.each`, `it.concurrent.each`), then a call.
const TEST_CALL = /^\s*(?:test|it)\b[\w.]*\s*[(.]/;

/** Line numbers of test cases that are not directly preceded by a `// Kills:` comment. */
export function unnamedMutations(source: string): number[] {
  const lines = source.split("\n");
  const missing: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (!TEST_CALL.test(line)) {
      continue;
    }
    let cursor = index - 1;
    let named = false;
    while (cursor >= 0 && (lines[cursor] ?? "").trimStart().startsWith("//")) {
      named ||= (lines[cursor] ?? "").trimStart().startsWith("// Kills:");
      cursor -= 1;
    }
    if (!named) {
      missing.push(index + 1);
    }
  }
  return missing;
}

// Kills: the checker accepting a test with no comment, or one whose comment does not name a mutation.
test("the checker flags a test without a Kills comment", () => {
  expect(unnamedMutations('test("a", () => {});')).toEqual([1]);
  expect(unnamedMutations('// covers a\ntest("a", () => {});')).toEqual([2]);
  expect(unnamedMutations('// Kills: x returning y.\ntest("a", () => {});')).toEqual([]);
});

// Kills: a parameterised or modified test (test.each, it.concurrent) escaping the Kills check.
test("the checker flags modified test calls without a Kills comment", () => {
  expect(unnamedMutations('test.each([1])("a %d", () => {});')).toEqual([1]);
  expect(unnamedMutations('it.concurrent.each([1])("a", () => {});')).toEqual([1]);
  expect(unnamedMutations('// Kills: x.\ntest.each([1])("a", () => {});')).toEqual([]);
  expect(unnamedMutations("const items = [1];\nitems.map((x) => x);")).toEqual([]);
});

// Kills: a test landed without naming the production mutation it kills.
test("every test names the mutation it kills", async () => {
  for (const file of await repoFiles("*.test.ts")) {
    const source = await Bun.file(join(ROOT, file)).text();
    expect({ file, missing: unnamedMutations(source) }).toEqual({ file, missing: [] });
  }
});
