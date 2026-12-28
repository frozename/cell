import { expect, test } from "bun:test";
import { join } from "node:path";

import { engineTables, usesIn } from "./engine-tables.js";

type Reasons = Readonly<Record<string, readonly (readonly [use: string, reason: string])[]>>;

const fixed = "The keys are a fixed list in the source.";
const leases = "The keys are leases of this node.";
const members = "Holds validated member paths, whose number has a low limit.";
const entries = "Holds cache entries or stages this process named.";
const podman = "Reads Podman's own report on units, within a limit on its output.";
const probe = "Reads the output of this package's own probe unit.";

/** Text of a client or a workspace belongs in KeyedMap, KeyedSet and the JSON reader. */
const reasons: Reasons = {
  "linux/backend-options.ts": [
    ["new Set", fixed],
    ["new Set", "Holds environment names the operator allows."],
    ["new Set", "Holds images the operator allows."],
  ],
  "linux/backend.ts": [
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", "The keys are the execs that wait for a lease's first unit."],
    ["new Set", leases],
    ["new Set", leases],
  ],
  "linux/container.ts": [
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", leases],
    ["new Map", leases],
    ["new Set", leases],
    ["new Set", leases],
  ],
  "linux/dependency-cache.ts": [
    ["JSON.parse", "Reads the usage the helper recorded, whose names are fixed."],
    ["JSON.parse", "Reads the helper's result, whose names are fixed."],
    ["new Map", "The keys are directories this process named."],
    ["new Map", "Holds validated inputs, whose number has a low limit."],
    ["new Set", entries],
    ["new Set", entries],
    ["new Set", entries],
    ["new Set", entries],
    ["new Set", "Holds device numbers."],
    ["new Set", entries],
  ],
  "linux/dependency-caps.ts": [
    ["new Map", "The keys are namespaces of clients, while they prepare."],
  ],
  "linux/dependency-exposure.ts": [
    ["new Set", members],
    ["new Set", members],
    ["new Set", members],
    ["new Set", members],
  ],
  "linux/dependency-helper.ts": [
    [".json()", "Reads the node's request, which lists validated inputs of a low number."],
    ["new Map", fixed],
  ],
  "linux/dependency-inputs.ts": [["new Set", fixed]],
  "linux/dependency-manifest.ts": [
    ["JSON.parse", "Reads one entry of a published tree at a time and keeps none of it."],
  ],
  "linux/dependency-preparer.ts": [
    ["new Map", "The keys are images the operator allows."],
    ["new Set", "Holds the registries the operator configured."],
  ],
  "linux/environment.ts": [["new Set", fixed]],
  "linux/exec-env-file.ts": [["new Set", "Holds files this process named."]],
  "linux/executions.ts": [
    ["new Map", "The keys are the execs of one lease, which has a limit on them."],
    ["new Map", leases],
  ],
  "linux/fetch-driver.ts": [
    ["JSON.parse", "Reads the mounts this package wrote."],
    ["new Map", "The keys are the mounts of the package's own unit."],
  ],
  "linux/fetch-lifecycle.ts": [
    ["new Map", leases],
    ["new Map", leases],
    ["new Set", "Holds functions."],
  ],
  "linux/fetch-unit.ts": [
    ["JSON.parse", podman],
    ["JSON.parse", podman],
    ["new Set", "Holds units, by identity or by the names Podman lists."],
    ["new Set", "Holds the names Podman lists, within a limit on its output."],
  ],
  "linux/first-use.ts": [["new Map", leases]],
  "linux/git-import-container.ts": [["new Set", "Holds units this process named."]],
  "linux/git-import-gate.ts": [["new Map", "The keys are units this process named."]],
  "linux/git-tree.ts": [
    ["new Map", fixed],
    ["new Set", fixed],
  ],
  "linux/invocation-boundary.ts": [
    ["new Map", "The keys are units this package named."],
    ["new Map", "The keys are units this package named."],
  ],
  "linux/invocation-cgroup.ts": [
    ["new Map", "The keys are units this package named."],
    ["new Map", "The keys are units this package named."],
    ["new Set", "Holds process numbers."],
  ],
  "linux/invocation-state.ts": [
    ["new Map", "The keys are the execs of one lease, which has a limit on them."],
  ],
  "linux/kill-policy.ts": [["new Set", fixed]],
  "linux/live-lease-ids.ts": [
    ["JSON.parse", podman],
    ["new Set", leases],
  ],
  "linux/podman-dialect.ts": [["new Set", fixed]],
  "linux/probe-checks.ts": [
    ["new Map", probe],
    ["new Map", probe],
    ["new Map", probe],
    ["new Map", probe],
  ],
  "linux/probe-data.ts": [["JSON.parse", probe]],
  "linux/probe-unit.ts": [
    ["new Set", "Holds probe units this process named."],
    ["new Set", "Holds probe units this process named."],
    ["new Set", "Holds probe units this process named."],
    ["new Set", "Holds probe units this process named."],
  ],
  "linux/registry-proxy-request.ts": [
    ["new Set", fixed],
    ["new Set", "Holds tokens of one header, within the limit on a request's head."],
  ],
  "linux/registry-proxy.ts": [
    ["new Map", "The keys are sockets."],
    ["new Set", "Holds the registries the operator configured."],
  ],
  "linux/scratch-proof.ts": [
    ["new Map", "The keys are units this package named."],
    ["new Map", "The keys are units this package named."],
    ["new Set", "Holds runs, by identity."],
  ],
  "linux/teardown.ts": [["new Map", leases]],
  "linux/uncreated-leases.ts": [
    ["new Set", leases],
    ["new Set", leases],
  ],
  "linux/unit-creation.ts": [
    ["new Set", fixed],
    ["new Set", fixed],
  ],
  "linux/unit-mounts.ts": [["JSON.parse", podman]],
  "linux/validation.ts": [["new Set", "Holds the controllers the host reports."]],
  "linux/workspace-applier.ts": [
    ["new Map", "The keys are batches this process named."],
    ["new Map", "The keys are batches this process named."],
  ],
  "linux/workspace-clone.ts": [["new Set", fixed]],
  "linux/workspace-removal.ts": [
    ["new Set", "Holds the stage directories the operator configured."],
  ],
  "linux/workspace-revalidate-adopt.ts": [["new Map", fixed]],
  "linux/workspace-slots.ts": [
    ["JSON.parse", "Reads the record of slots this process wrote."],
    ["new Map", "The keys are slots the operator configured, or their leases."],
    ["new Map", "The keys are slots the operator configured, or their leases."],
    ["new Map", "The keys are slots the operator configured, or their leases."],
    ["new Map", "The keys are slots the operator configured, or their leases."],
    ["new Set", "Holds slots the operator configured, or their leases."],
    ["new Set", "Holds slots the operator configured, or their leases."],
    ["new Set", "Holds slots the operator configured, or their leases."],
    ["new Set", "Holds slots the operator configured, or their leases."],
    ["new Set", "Holds slots the operator configured, or their leases."],
  ],
  "linux/workspace-tree.ts": [
    ["new Map", fixed],
    ["new Set", "Holds inode numbers."],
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
