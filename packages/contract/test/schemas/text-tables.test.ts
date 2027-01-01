import { expect, test } from "bun:test";

import { tableUses, usesIn } from "./table-uses.js";

/** Why the texts of each use are trusted, of a fixed list, or limited to a few. */
const reasons: Readonly<Record<string, string>> = {
  "markers.ts: const BUN_COMMANDS = new Set(": "a fixed list",
  'markers.ts: const decoded: unknown = JSON.parse(`"${token}"`);':
    "one token of limited length, read only as a value",
  "mcp-tools.ts: return Object.fromEntries(":
    "the names of JSON Schema that the package's own schemas emit",
  "schemas/claims.ts: const claims: unknown = JSON.parse(json);":
    "the claims of one token, whose length is limited",
  "schemas/claims.ts: const grants = new Set(verbs);": "verbs of a fixed list",
  "schemas/claims.ts: const key: unknown = JSON.parse(match[0]);":
    "one name in a token that passed its schema",
  "schemas/claims.ts: const keys = new Set<unknown>();":
    "the names in a token that passed its schema",
  "schemas/control-plane.ts: const classKinds = new Set(classes.map(({ kind }) => kind));":
    "kinds of a fixed list",
  "schemas/control-plane.ts: const offeredFlavours = new Set(flavours);":
    "flavours of a fixed list",
  "schemas/data-plane.ts: const names = new Set(verbs);": "verbs of a fixed list",
  'schemas/kinds-and-classes.ts: const commonVerbs = new Set<DataPlaneVerb>(["hello", "version", "probe", "exec", "run", "signal"]);':
    "a fixed list",
  'schemas/kinds-and-classes.ts: const exportVerbNames = new Set<DataPlaneVerb>(["export-plan", "export-read"]);':
    "a fixed list",
  "schemas/node-service.ts: const ids = new Set(events.map(({ id }) => id));":
    "event cursors that the node service made",
  'untrusted/json-reader.ts: const numberEnds: ReadonlySet<NumberState> = new Set(["zero", "whole", "fraction", "power"]);':
    "a fixed list",
  "untrusted/json-reader.ts: const every = [...new Set([...names, ...maps, ...texts])];":
    "names that the caller fixes in its code",
};

// Kills: a new built-in table, Object.fromEntries or JSON.parse in the package without a reason why
// its texts are trusted or few, or a reason that is kept after its use has gone.
test("every built-in table and parser of the package has a reason", async () => {
  expect(await tableUses(`${import.meta.dir}/../../src`)).toEqual(Object.keys(reasons).sort());
});

// Kills: a scan that misses a way to make a table or to parse, or that takes a comment for one.
test("the scan finds every kind of use and nothing else", () => {
  const uses = [
    "const a = new Map();",
    "const b = new Set<string>(names);",
    "class C extends Map<string, string> {}",
    "return Object.fromEntries(rows);",
    "return Object.groupBy(rows, nameOf);",
    "return JSON.parse(text);",
    "const { parse } = JSON;",
  ];
  const others = [
    "// JSON.parse reads it.",
    " * A new Map is not used.",
    "const d = new KeyedMap();",
    "const e = new WeakMap();",
    "return JSON.stringify(row);",
  ];
  expect(usesIn([...others, ...uses].join("\n"))).toEqual(uses);
});
