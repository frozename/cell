import { expect, test } from "bun:test";
import { join } from "node:path";

type Kind = "Map" | "Set" | "Object.fromEntries" | "JSON.parse" | "groupBy";
type Places = Readonly<
  Record<string, readonly (readonly [kind: Kind, count: number, why: string])[]>
>;

const operator = "the operator's configuration";
const constant = "constants of this code";
const objects = "objects, not text";
const leases = "ids the node makes for its leases";
const clients = "client ids the transport or a signature vouches for, one entry each";

/**
 * Every place in the package that makes an engine table, or an object from data, with the reason
 * its keys need no keyed table. Text that a client chooses freely belongs in a KeyedMap or a
 * KeyedSet, and JSON from a client is read by a JsonReader.
 */
const places: Places = {
  "admission-catalogue.ts": [["Set", 3, operator]],
  "admission-pending.ts": [
    ["Set", 1, objects],
    ["Map", 1, clients],
  ],
  "admission-scheduler.ts": [["Set", 1, objects]],
  "admission.ts": [["Map", 1, clients]],
  "content-files.ts": [["Set", 4, constant]],
  "control-plane/acquire.ts": [["Set", 1, operator]],
  "control-plane/compose.ts": [["Set", 1, objects]],
  "control-plane/events.ts": [
    ["Set", 1, objects],
    ["Map", 1, clients],
  ],
  "control-plane/leases.ts": [["Map", 2, leases]],
  "control-plane/offer-drain.ts": [["Set", 2, operator]],
  "credentials.ts": [["JSON.parse", 1, "claims whose signature is verified first, a few fields"]],
  "data-plane/body-budget.ts": [
    ["Map", 2, "ids of leases and clients that a verified token names, one entry each"],
  ],
  "data-plane/header-limits.ts": [["Map", 1, constant]],
  "data-plane/policy.ts": [["Set", 2, constant]],
  "data-plane/request-places.ts": [["Map", 2, "clients, and leases a verified token names"]],
  "ed25519-credentials.ts": [
    ["Set", 1, constant],
    ["Map", 2, operator],
  ],
  "lease-schema.ts": [["JSON.parse", 1, "resource limits the node stored, a few fields"]],
  "lease-state-probe.ts": [["Set", 4, "the schema of the node's own database, and constants"]],
  "lease-workspace-store.ts": [["Map", 2, leases]],
  "node-service/activities.ts": [
    ["Map", 2, leases],
    ["Set", 1, objects],
  ],
  "node-service/health.ts": [
    ["Set", 8, operator],
    ["Map", 3, operator],
  ],
  "node-service/index.ts": [
    ["Object.fromEntries", 1, constant],
    ["Set", 1, leases],
  ],
  "node-service/inspection-gate.ts": [
    ["Map", 1, clients],
    ["Set", 1, objects],
  ],
  "node-service/lease-store-adapter.ts": [["Set", 1, constant]],
  "node-service/observations.ts": [["Set", 1, leases]],
  "node-service/runtime-registry.ts": [["Map", 2, leases]],
  "node-service/unit-inventory.ts": [
    ["Map", 4, leases],
    ["Set", 3, "leases and backends"],
  ],
  "retention.ts": [["Set", 2, "leases, and tables of the node's own database"]],
  "workspace-gc-quarantine.ts": [["Set", 1, leases]],
  "workspace-gc-store.ts": [["Map", 2, clients]],
};

const pattern =
  /\bnew\s+(Map|Set)\b|\b(Object\.fromEntries|JSON\.parse)\b|\b(?:Map|Object)\.(groupBy)\b/g;

/** Counts the places of each kind in a source, comments left out. */
function found(source: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const code = source.replaceAll(/^\s*(?:\/\*[\s\S]*?\*\/|\/\/.*$)/gm, "");
  for (const [, table, call, group] of code.matchAll(pattern)) {
    const kind = table ?? call ?? group ?? "";
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

// Kills: a pattern that misses one of the kinds, or counts one that a comment mentions.
test("each kind of place is counted in code only", () => {
  const source = [
    "/** new Map */",
    "// JSON.parse",
    "const a = new Map<string, Set<string>>(); new Set([1]);",
    "Object.fromEntries(a); read(JSON.parse);",
    "Map.groupBy(a, b);",
    "new KeyedMap(); new WeakMap();",
  ].join("\n");
  const one = { Map: 1, Set: 1, "Object.fromEntries": 1, "JSON.parse": 1, groupBy: 1 };
  expect(found(source)).toEqual(one);
});

// Kills: a new engine table, object from entries or JSON.parse without a reason why its keys are safe.
test("every engine table and parsed text of the package has a reason", async () => {
  const root = join(import.meta.dir, "..", "src");
  const actual: Record<string, Record<string, number>> = {};
  for await (const path of new Bun.Glob("**/*.ts").scan(root)) {
    const counts = found(await Bun.file(join(root, path)).text());
    if (Object.keys(counts).length > 0) actual[path] = counts;
  }
  const listed = Object.entries(places).map(([path, kinds]) => [
    path,
    Object.fromEntries(kinds.map(([kind, count]) => [kind, count])),
  ]);
  expect(actual).toEqual(Object.fromEntries(listed) as typeof actual);
});
