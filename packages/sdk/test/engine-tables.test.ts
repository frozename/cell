import { expect, test } from "bun:test";
import { join } from "node:path";

import { engineTables, usesIn } from "./engine-tables.js";

type Reasons = Readonly<Record<string, readonly (readonly [use: string, reason: string])[]>>;

const fixed = "The keys are a fixed list in the source.";
const own = "The paths are those of the user's own repository.";

/** Text from a node belongs in KeyedMap, KeyedSet and the JSON reader. */
const reasons: Reasons = {
  "class-selection.ts": [
    ["new Map", "The keys are the caller's own workloads, up to a fixed number."],
    ["new Set", "Holds flavours, which are a fixed list in the contract."],
  ],
  "client-local.ts": [
    ["new Map", own],
    ["new Set", own],
    ["new Set", own],
    ["new Set", own],
    ["new Set", own],
    ["new Set", own],
  ],
  "client-state.ts": [["new Set", "Holds the work trees of the user's own configuration file."]],
  "json.ts": [
    ["JSON.parse", "Reads the user's own files, which keep every name they have."],
    ["new Set", fixed],
  ],
  "run-client.ts": [
    ["new Map", own],
    ["new Set", "Holds promises."],
  ],
  "run-with-candidates.ts": [
    ["new Map", "The keys are the nodes the caller configured."],
    ["new Set", fixed],
    ["new Set", fixed],
    ["new Set", "Holds the nodes the caller configured."],
  ],
  "terminal-sanitizer.ts": [
    ["new Set", fixed],
    ["new Set", fixed],
  ],
  "wire.ts": [
    ["new Set", fixed],
    ["new Set", fixed],
  ],
  "write-back-budget.ts": [["new Map", fixed]],
  "write-back-pack.ts": [["new Set", fixed]],
  "write-back-policy.ts": [
    ["new Map", fixed],
    ["new Map", "The keys are trees, by identity."],
  ],
};

// Kills: an engine table or JSON.parse added to the package without a reason why its keys are
// trusted or few.
test("every engine table of the package has a reason", async () => {
  const uses = Object.entries(reasons).map(([path, listed]) => [
    path,
    listed.map(([use]) => use).sort(),
  ]);
  expect(await engineTables(join(import.meta.dir, "../src"))).toEqual(
    Object.fromEntries(uses) as Record<string, string[]>,
  );
});

// Kills: a search that passes over a use, or that counts the keyed tables or a comment.
test("the search finds each use in the code", () => {
  const code = [
    "// new Map() in a comment",
    " * JSON.parse in another",
    "const a = new Map<string, number>([[b, 1]]);",
    "call(new Set(names)); // a use before a comment",
    "Object.fromEntries(rows.map((row) => JSON.parse(row)));",
    "new KeyedMap(); new KeyedSet(); await reply.json();",
  ];
  expect(usesIn(code.join("\n"))).toEqual([
    ".json()",
    "JSON.parse",
    "Object.fromEntries",
    "new Map",
    "new Set",
  ]);
});
