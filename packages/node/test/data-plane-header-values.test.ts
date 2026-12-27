import {
  DataPlaneVerbSchema,
  MAX_ARGV_ENTRIES,
  MAX_ENV_ENTRIES,
  MAX_MANIFEST_ENTRIES,
} from "@cell/contract";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { execPath } from "node:process";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { maxHeaderValues, withinJsonBounds } from "../src/data-plane/json-bounds.js";
import { encode, exchange, execArgs, line } from "./data-plane-fixtures.js";

const sha256 = "a".repeat(64);
const planned: Partial<DataPlaneVerbHandlers> = {
  structured: () => Promise.resolve({ ok: true, reply: { planId: "plan", need: [], remove: [] } }),
};

function bounded(json: string, maxValues: number, maxDepth = 8): boolean {
  return withinJsonBounds(encode(json), maxValues, maxDepth);
}

function zeros(count: number): string {
  return `[${new Array<string>(count).fill("0").join(",")}]`;
}

// Kills: counting fewer values than the text holds, or refusing a text at exactly the bound.
test("every value of a JSON text is counted", () => {
  for (const [json, values] of [
    ["0", 1],
    ["[0,0,0]", 4],
    ['{"a":0,"b":[0,{"c":0}]}', 6],
    ["[[0],[0]]", 5],
  ] as const) {
    expect(bounded(json, values)).toBe(true);
    expect(bounded(json, values - 1)).toBe(values === 1);
  }
});

// Kills: reading string contents as structure, or ending a string at an escaped quote.
test("string contents are not counted as values or nesting", () => {
  expect(bounded(JSON.stringify([",,,,[[[[{{{{"]), 2, 1)).toBe(true);
  expect(bounded(JSON.stringify(['",,,,[[[[', "\\", "x\\"]), 4, 1)).toBe(true);
  expect(bounded(`["\\\\",0,0,0]`, 4)).toBe(false);
});

// Kills: leaving nesting to be bounded only after the text is parsed.
test("nesting is bounded with the values", () => {
  expect(bounded("[".repeat(8) + "]".repeat(8), 100)).toBe(true);
  expect(bounded("[".repeat(9) + "]".repeat(9), 100)).toBe(false);
  expect(bounded("[[],[],[],[]]", 100, 2)).toBe(true);
});

// Kills: parsing a header before its values are counted, for any verb, or resolving a lease for it.
test.each(DataPlaneVerbSchema.options)("%s refuses a header with too many values", async (verb) => {
  const args = zeros(maxHeaderValues(verb));
  const header = line(verb).replace('"args":{}', `"args":${args}`);
  const result = await exchange({ command: verb, chunks: [encode(header)] });
  expect(result.stderr).toBe("@@SANDBOX-ERR reject Invalid request header@@\n");
  expect(result.calls).toEqual([]);
});

// Kills: applying the limit of a large verb to one whose arguments hold a few fields.
test("only verbs with an array or map argument may send many values", () => {
  for (const verb of DataPlaneVerbSchema.options)
    expect(maxHeaderValues(verb) > 1024).toBe(
      ["sync-plan", "exec", "run", "attach"].includes(verb),
    );
});

// Kills: a value limit below what a manifest of the largest size needs.
test("a manifest of the largest size is planned", async () => {
  const manifest = Array.from({ length: MAX_MANIFEST_ENTRIES }, (_, index) => ({
    type: "file",
    path: `f${String(index)}`,
    size: 1,
    mtime: 1_700_000_000,
    mode: 0o644,
    sha256,
  }));
  const header = encode(line("sync-plan", { manifest }));
  const result = await exchange({ command: "sync-plan", chunks: [header], handlers: planned });
  expect(result.stderr).toBe("");
  expect(result.calls).toContain("handle sync-plan");
});

// Kills: a value limit below what a command with full argv and environment needs.
test("a command with every argument and environment entry it may hold reaches the handler", async () => {
  const env = Object.fromEntries(
    Array.from({ length: MAX_ENV_ENTRIES }, (_, index) => [`V${String(index)}`, "1"]),
  );
  const argv = new Array<string>(MAX_ARGV_ENTRIES).fill("x");
  const result = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, argv, env }))],
  });
  expect(result.calls).toContain("handle exec");
});

// Kills: parsing or validating every element of a full-size header before it is refused.
test.each([
  ["sync-plan", "0"],
  ["sync-plan", "{}"],
  ["sync-plan", '{"type":"file"}'],
  ["exec", "0"],
  ["exec", '"x"'],
  ["probe", "0"],
])(
  "a full-size %s header of %s elements is refused within bounded memory",
  async (verb, item) => {
    const program = join(import.meta.dir, "data-plane-header-memory-child.ts");
    // WHY: a program's reported peak can start at the peak of the process that spawned it, so a small
    // shell stands between the test runner and the program, and stays there until the program ends.
    const child = Bun.spawn(
      ["/bin/sh", "-c", '"$@"; exit $?', "sh", execPath, program, verb, item],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(code, stderr).toBe(0);
    const [sshExit = 0, grownMiB = Infinity] = stdout.split(" ").map(Number);
    expect(sshExit).toBe(65);
    expect(grownMiB).toBeLessThan(256);
  },
  60_000,
);
