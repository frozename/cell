import {
  DataPlaneRequestSchema,
  DataPlaneVerbSchema,
  EXPORT_MAX_FILES,
  ExportPlanRequestSchema,
  ExportReadRequestSchema,
  MAX_ARGV_ENTRIES,
  MAX_ENV_ENTRIES,
  MAX_MANIFEST_ENTRIES,
  MAX_TRANSFER_BYTES,
  maxExecTokenLength,
} from "@cell/contract";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { execPath } from "node:process";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { headerLimits } from "../src/data-plane/header-limits.js";
import { encode, exchange, execArgs, jsonFinding, line, token } from "./data-plane-fixtures.js";

const sha256 = "a".repeat(64);
const planned: Partial<DataPlaneVerbHandlers> = {
  structured: () => Promise.resolve({ ok: true, reply: { planId: "plan", need: [], remove: [] } }),
};

function bounded(json: string, values: number, depth = 8): boolean {
  return jsonFinding(encode(json), { values, depth }) !== "refused";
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
  const args = zeros(headerLimits(verb).values);
  const header = line(verb).replace('"args":{}', `"args":${args}`);
  const result = await exchange({ command: verb, chunks: [encode(header)] });
  expect(result.stderr).toBe("@@SANDBOX-ERR reject Invalid request header@@\n");
  expect(result.calls).toEqual([]);
});

// Kills: applying the limit of a large verb to one whose arguments hold a few fields.
test("only verbs with an array or map argument may send many values", () => {
  for (const verb of DataPlaneVerbSchema.options)
    expect(headerLimits(verb).values > 1024).toBe(
      ["sync-plan", "exec", "run", "attach", "export-read"].includes(verb),
    );
});

const small = [
  "hello",
  "version",
  "probe",
  "sync-apply",
  "prepare",
  "signal",
  "git-in",
  "sync-out",
  "gc",
  "export-plan",
];

// Kills: giving a verb whose arguments are a few short fields the limit of one that carries content, or the reverse.
test("only verbs that carry content in the header may send a long one", () => {
  for (const verb of DataPlaneVerbSchema.options)
    expect(headerLimits(verb).bytes).toBe(small.includes(verb) ? 64 * 1024 : 16 * 1024 * 1024);
  expect(headerLimits("other").bytes).toBe(64 * 1024);
});

// Kills: a short limit below the longest header a client can write for any verb that has it.
test("the longest valid header of every short verb fits many times over", () => {
  const id = '"'.repeat(128);
  const bun = "1.4.3+".padEnd(256, "a");
  const oid = "a".repeat(64);
  const longest: Record<string, unknown> = {
    hello: {},
    version: {},
    probe: { bun },
    "sync-apply": { planId: id, bytes: MAX_TRANSFER_BYTES },
    prepare: { lockfileDigest: oid, bun, gitContext: { head: oid, dirty: false } },
    signal: { execId: "a".repeat(128), sig: "SIGTERM" },
    "git-in": { head: oid, bytes: MAX_TRANSFER_BYTES },
    "sync-out": { since: oid },
    gc: {},
    "export-plan": {},
  };
  expect(Object.keys(longest)).toEqual(small);
  for (const [verb, args] of Object.entries(longest)) {
    const request = { verb, execToken: token(), args };
    // Section 10 requests are off by default and outside the v1 request union.
    const schema = verb === "export-plan" ? ExportPlanRequestSchema : DataPlaneRequestSchema;
    expect(schema.safeParse(request).success).toBe(true);
    const text = JSON.stringify({ ...request, execToken: "a".repeat(maxExecTokenLength) });
    expect(encode(text).length * 8).toBeLessThan(headerLimits(verb).bytes);
  }
});

// Kills: moving the short limit by one, counting the LF in it, or reading on past it.
test("a short verb's header may fill its limit and no more", async () => {
  const header = (bytes: number): Uint8Array => encode(line("hello").padStart(bytes + 1, " "));
  const send = (bytes: number): ReturnType<typeof exchange> =>
    exchange({ command: "hello", chunks: [header(bytes)] });
  expect((await send(64 * 1024)).sshExit).toBe(0);
  const refused = await send(64 * 1024 + 1);
  expect(refused.stderr).toBe("@@SANDBOX-ERR reject Invalid request header@@\n");
  expect(refused.calls).toEqual([]);
  const block = new Uint8Array(40 * 1024).fill(32);
  const unended = await exchange({ command: "hello", chunks: [block, block, block, block] });
  expect(unended.pulls).toBe(2);
});

// Kills: reading a number of any length, or refusing the exact form of any number.
test("a header with a number that is too long is malformed", async () => {
  const send = async (number: string): Promise<string> => {
    const text = line("exec", { ...execArgs, timeoutS: "@" }).replace('"@"', number);
    return (await exchange({ command: "exec", chunks: [encode(text)] })).stderr;
  };
  // The smallest number above zero has 1074 decimals.
  const longest = `-0.${"0".repeat(323)}${"4".repeat(751)}`;
  expect(await send(longest)).toContain("Invalid request arguments");
  expect(await send("1".repeat(1101))).toBe("@@SANDBOX-ERR reject Invalid request header@@\n");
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

// Kills: giving export-read the short header limit, or a value limit below a full selection.
test("an export-read selection of every exportable file fits its header limits", () => {
  const paths = Array.from(
    { length: EXPORT_MAX_FILES },
    (_, index) => `.cell-export/${"f".repeat(240)}${String(index).padStart(4, "0")}`,
  );
  const request = { verb: "export-read", execToken: token(), args: { paths } };
  expect(ExportReadRequestSchema.safeParse(request).success).toBe(true);
  const text = JSON.stringify({ ...request, execToken: "a".repeat(maxExecTokenLength) });
  const limits = headerLimits("export-read");
  expect(encode(text).length).toBeGreaterThan(64 * 1024);
  expect(encode(text).length).toBeLessThan(limits.bytes);
  expect(bounded(text, limits.values)).toBe(true);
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
