import * as contract from "@cell/contract";
import { JsonEntries, KeyedMap } from "@cell/contract/untrusted";
import { expect, test } from "bun:test";

import { execToken } from "./exec-token-fixture.js";

const execArgs = {
  execId: "run_1",
  argv: ["bun"],
  cwd: ".",
  env: {},
  timeoutS: 1,
  outputMaxBytes: 1,
};
const request = (
  verb: string,
  args: unknown,
): { verb: string; execToken: string; args: unknown } => ({ verb, execToken, args });

const directory = (path: string): Record<string, unknown> => ({
  type: "directory",
  path,
  size: 0,
  mtime: 0,
  mode: 0o755,
});

function directories(count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => directory(`d${String(index)}`));
}

/** An array of `count` elements that counts how many of them are read. */
function counted(count: number, element: unknown): { items: unknown[]; reads: () => number } {
  let reads = 0;
  const items = new Proxy(new Array<unknown>(count).fill(element), {
    get(target, key, receiver): unknown {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { items, reads: () => reads };
}

/** The members of an object as a reader gives them for an environment. */
function entries(members: object): JsonEntries {
  return new JsonEntries(new KeyedMap<string, unknown>(Object.entries(members)));
}

const parsers = {
  "sync-plan": (manifest: unknown) =>
    contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest })).success,
  "sync-plan wire": (manifest: unknown) =>
    contract.parseSyncPlanWireArgs({ manifest }) !== undefined,
  exec: (argv: unknown) =>
    contract.ExecRequestSchema.safeParse(request("exec", { ...execArgs, argv, stdin: null }))
      .success,
  "exec wire": (argv: unknown) =>
    contract.parseExecWireArgs({ ...execArgs, env: entries({}), argv, stdin: null }) !== undefined,
  attach: (argv: unknown) =>
    contract.AttachRequestSchema.safeParse(
      request("attach", { ...execArgs, argv, io: { mode: "stdio" } }),
    ).success,
} as const;

// Kills: lowering the manifest limit below the entries one transfer may carry, or accepting one past it.
test("a manifest may hold exactly 100,000 entries", () => {
  expect(contract.MAX_MANIFEST_ENTRIES).toBe(100_000);
  const full = directories(100_000);
  expect(parsers["sync-plan"](full)).toBe(true);
  expect(parsers["sync-plan wire"](full)).toBe(true);
  const over = [...full, directory("last")];
  expect(parsers["sync-plan"](over)).toBe(false);
  expect(parsers["sync-plan wire"](over)).toBe(false);
});

// Kills: moving the argv limit off 65,536 in either direction for any verb that takes argv.
test.each(["exec", "exec wire", "attach"] as const)("%s takes exactly 65,536 arguments", (name) => {
  expect(contract.MAX_ARGV_ENTRIES).toBe(65_536);
  const full = new Array<string>(65_536).fill("x");
  expect(parsers[name](full)).toBe(true);
  expect(parsers[name]([...full, "x"])).toBe(false);
});

// Kills: leaving the environment map unbounded in the wire or the strict schema, or moving its limit.
test("a command takes exactly 65,536 environment entries", () => {
  expect(contract.MAX_ENV_ENTRIES).toBe(65_536);
  const env = Object.fromEntries(
    Array.from({ length: 65_536 }, (_, index) => [`V${String(index)}`, ""]),
  );
  const over = { ...env, LAST: "" };
  const wire = (value: object): boolean =>
    contract.parseExecWireArgs({ ...execArgs, env: entries(value), stdin: null }) !== undefined;
  const strict = (value: unknown): boolean =>
    contract.ExecArgsSchema.safeParse({ ...execArgs, env: value }).success;
  expect([wire(env), strict(env)]).toEqual([true, true]);
  expect([wire(over), strict(over)]).toEqual([false, false]);
});

// Kills: taking an environment that JSON text can spell by itself, or making an object of its names.
test("a wire environment is taken only as the entries a reader gives", () => {
  const parse = (env: unknown): unknown =>
    contract.parseExecWireArgs({ ...execArgs, env, stdin: null })?.env;
  const pairs = [
    ["__proto__", "a"],
    ["constructor", ""],
    ["MODE", "b"],
  ];
  expect(parse(new JsonEntries(new KeyedMap(pairs as [string, unknown][])))).toEqual(pairs);
  for (const env of [pairs, [], {}, { MODE: "b" }, new Map([["MODE", "b"]]), null, undefined])
    expect(parse(env)).toBeUndefined();
  for (const env of [{ "A-B": "a" }, { "": "a" }, { "1A": "a" }, { MODE: 1 }, { MODE: null }])
    expect(parse(entries(env))).toBeUndefined();
});

// Kills: examining elements of an over-long array before its length refuses it.
test.each([
  ["sync-plan", 100_001],
  ["sync-plan wire", 100_001],
  ["exec", 65_537],
  ["exec wire", 65_537],
  ["attach", 65_537],
] as const)("%s refuses an over-long array without reading an element", (name, count) => {
  const { items, reads } = counted(count, 0);
  expect(parsers[name](items)).toBe(false);
  expect(reads()).toBe(0);
});

// Kills: validating the elements after the first invalid one.
test.each(["sync-plan", "exec", "exec wire", "attach"] as const)(
  "%s stops at the first invalid element",
  (name) => {
    const { items, reads } = counted(1_000, 0);
    expect(parsers[name](items)).toBe(false);
    expect(reads()).toBe(1);
  },
);

// Kills: reporting an issue per invalid element, or dropping the path that names the first one.
test("an invalid manifest yields one issue that names its first invalid entry", () => {
  const manifest = [directory("a"), { type: "file" }, 0, 0];
  const parsed = contract.SyncPlanRequestSchema.safeParse(request("sync-plan", { manifest }));
  expect(parsed.error?.issues).toHaveLength(1);
  expect(parsed.error?.issues[0]?.path.slice(0, 3)).toEqual(["args", "manifest", 1]);
});

// Kills: dropping the nonempty first argument or accepting an empty argv once argv is read in order.
test("argv still needs a nonempty first argument and accepts empty later ones", () => {
  for (const name of ["exec", "exec wire", "attach"] as const) {
    expect(parsers[name]([])).toBe(false);
    expect(parsers[name](["", "x"])).toBe(false);
    expect(parsers[name](["x", "a\0b"])).toBe(false);
    expect(parsers[name]("x")).toBe(false);
    expect(parsers[name](["x", ""])).toBe(true);
  }
});
