import { expect, test } from "bun:test";
import { Linter } from "eslint";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import tseslint from "typescript-eslint";

import { ROOT } from "./repo.js";

const linter = new Linter();

async function maxLinesMessages(file: string): Promise<string[]> {
  const source = await readFile(join(ROOT, file), "utf8");
  return linter
    .verify(
      source,
      [
        {
          files: ["**/*.ts"],
          languageOptions: { parser: tseslint.parser },
          rules: {
            "max-lines": ["error", { max: 500, skipBlankLines: true, skipComments: true }],
          },
        },
      ],
      "x.ts",
    )
    .filter((message) => message.ruleId === "max-lines")
    .map((message) => message.message);
}

// Kills: the linux backend index regrowing past the split headroom budget.
test("linux backend index stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/backends/src/linux/index.ts")).toEqual([]);
});

// Kills: workspace sync regrowing past the split headroom budget.
test("workspace sync stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/executor/src/workspace/sync.ts")).toEqual([]);
});

// Kills: the node lease store regrowing past the split headroom budget.
test("lease store stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/lease-store.ts")).toEqual([]);
});

// Kills: the node lease store types regrowing past the split headroom budget.
test("lease store types stay well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/lease-store-types.ts")).toEqual([]);
});

// Kills: the node lease store sql regrowing past the split headroom budget.
test("lease store sql stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/lease-store-sql.ts")).toEqual([]);
});

// Kills: the node lease store reader regrowing past the split headroom budget.
test("lease store reader stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/lease-store-reader.ts")).toEqual([]);
});

// Kills: the node lease workspace store regrowing past the split headroom budget.
test("lease workspace store stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/lease-workspace-store.ts")).toEqual([]);
});

// Kills: the node lease schema regrowing past the split headroom budget.
test("lease schema stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/lease-schema.ts")).toEqual([]);
});

// Kills: the node runtime registry regrowing past the split headroom budget.
test("runtime registry stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/node-service/runtime-registry.ts")).toEqual([]);
});

// Kills: the node workspace gc store regrowing past the split headroom budget.
test("workspace gc store stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/workspace-gc-store.ts")).toEqual([]);
});

// Kills: the node workspace gc regrowing past the split headroom budget.
test("workspace gc stays well below the max-lines gate", async () => {
  expect(await maxLinesMessages("packages/node/src/workspace-gc.ts")).toEqual([]);
});
