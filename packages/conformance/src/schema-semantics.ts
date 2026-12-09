import type { Flavour, NetworkPolicy, SandboxClass, SandboxKind } from "@cell/contract";

import type { Json } from "./schema-deriver.js";
import type { SchemaKind } from "./schema-reference.js";

import components from "../corpus/components.json" with { type: "json" };
import control from "../corpus/control.json" with { type: "json" };
import discoverySync from "../corpus/discovery-sync.json" with { type: "json" };
import executionFiles from "../corpus/execution-files.json" with { type: "json" };

interface SemanticCase {
  readonly kind: SchemaKind;
  readonly name: string;
  readonly value: Json;
  readonly valid: boolean;
}

const fsWrite = executionFiles["fs.request"]["write-without-mode"].positive;
const syncPlan = discoverySync["sync-plan.request"].manifest.positive;
const directory = { type: "directory", size: 0, mtime: 12, mode: 493 };

// §§4.2, 4.5 and 6: match entire components with ASCII case folding, at any depth.
function* pathCases(): Generator<SemanticCase> {
  const paths = [
    [".git", false],
    ["node_modules", false],
    [".env.local", false],
    ["sample.pem", false],
    ["id_sample", false],
    [".npmrc", false],
    ["credentials-cache", false],
    [".netrc", false],
    [".gitignore", true],
    ["node_modules-copy", true],
    ["sample.env", true],
    ["sample.pem.txt", true],
    ["valid_id_sample", true],
    [".npmrc.sample", true],
    ["sample-credentials", true],
    [".netrc.sample", true],
  ] as const;
  for (const [component, valid] of paths) {
    yield* sourcePathCases(`top/${component}`, component, [], valid);
    const parent = { ...directory, path: "src" };
    yield* sourcePathCases(
      `nested/${component}`,
      `src/${component.toUpperCase()}`,
      [parent],
      valid,
    );
  }
}

function* sourcePathCases(
  name: string,
  path: string,
  parents: Json[],
  valid: boolean,
): Generator<SemanticCase> {
  const cases = [
    [
      "sync-plan.request",
      { ...syncPlan, args: { manifest: [...parents, { ...directory, path }] } },
    ],
    ["sync-plan.response", { planId: "sample-plan", need: [path], remove: [] }],
    ["fs.request", { ...fsWrite, args: { ...fsWrite.args, path } }],
    ["manifest.entry", { ...directory, type: "symlink", path: "sample-link", link: path }],
  ] as const satisfies readonly [SchemaKind, Json][];
  for (const [kind, value] of cases) yield { kind, name: `source-path/${name}`, value, valid };
  if (!valid)
    yield {
      kind: "sync-plan.response",
      name: `remove-path/${name}`,
      value: { planId: "sample-plan", need: [], remove: [path] },
      valid: false,
    };
}

function* removeOrderCases(): Generator<SemanticCase> {
  // §4.2 requires ascending UTF-8 byte order, not locale collation.
  const examples = [
    ["sorted", ["old/z", "old/é"], true],
    ["unsorted", ["old/é", "old/z"], false],
    ["duplicate", ["old/z", "old/z"], false],
  ] as const;
  for (const [name, remove, valid] of examples)
    yield {
      kind: "sync-plan.response",
      name: `remove-order/${name}`,
      value: { planId: "sample-plan", need: [], remove: [...remove] },
      valid,
    };
}

// §4.2 allows parent traversal within the tree and rejects cycles in the manifest graph.
function* workspaceLinkCases(): Generator<SemanticCase> {
  const entry = { ...directory, type: "symlink", mode: 511 };
  const confined = { ...entry, path: "src/sample-link", link: "nested/../sample.txt" };
  yield {
    kind: "manifest.entry",
    name: "workspace-link/confined-parent",
    value: confined,
    valid: true,
  };
  const examples = [
    [
      "confined-parent",
      [...syncPlan.args.manifest, { ...directory, path: "src/nested" }, confined],
      true,
    ],
    ["cycle-self", [{ ...entry, path: "first", link: "first" }], false],
    [
      "cycle-pair",
      [
        { ...entry, path: "first", link: "second" },
        { ...entry, path: "second", link: "first" },
      ],
      false,
    ],
  ] as const satisfies readonly [string, Json[], boolean][];
  for (const [name, manifest, valid] of examples)
    yield {
      kind: "sync-plan.request",
      name: `workspace-link/${name}`,
      value: { ...syncPlan, args: { manifest } },
      valid,
    };
}

// §6 scans decoded bytes. Build the sentinels here, never store their text or base64.
function* contentCases(): Generator<SemanticCase> {
  const prefixes = [
    ["agent", "ll_agt_"],
    ["github-personal", "ghp_"],
    ["github-oauth", "gho_"],
    ["api", "sk-"],
  ] as const;
  for (const [label, prefix] of prefixes) {
    const body = "A".repeat(20);
    const fixtures = [
      ["at-start", prefix + body, false],
      ["in-binary", "\xff\x00" + prefix + body + "\x00", false],
      ["embedded", "task-" + prefix + body, true],
      ["too-short", prefix + body.slice(1), true],
      ["wrong-case", prefix.toUpperCase() + body, true],
    ] as const;
    for (const [example, bytes, valid] of fixtures) {
      const name = `content/${label}/${example}`;
      const data = btoa(bytes);
      yield { kind: "fs.response", name, value: { op: "read", data }, valid };
      yield {
        kind: "fs.request",
        name,
        value: { ...fsWrite, args: { ...fsWrite.args, data } },
        valid,
      };
    }
  }
}

const limits = components.resources.limits.positive;

// §§3.1, 3.4 and 7: the class table describes bounds, not which rows may be advertised.
const classTable = [
  ["check", ["linux-container", "darwin-native"], "none", true, 900],
  ["build", ["linux-container", "darwin-native"], "none", true, 1800],
  ["terminal", ["linux-container", "linux-guest"], "none", true, limits.timeoutS + 60],
  ["scratch", ["linux-container"], "none", true, 7200],
  ["agent", ["linux-container", "linux-guest"], "brokered", false, 3600],
  ["eval", ["linux-container"], "brokered", false, 7200],
  ["service", ["linux-container"], "lease-private", false, 14400],
  ["macos-ui", ["darwin-vm"], "brokered", false, 7200],
] as const;
const flavourHosts = [
  ["linux-container", "linux"],
  ["darwin-native", "darwin"],
  ["linux-guest", "darwin"],
  ["darwin-vm", "darwin"],
] as const;
const runtimePolicies = ["none", "brokered", "lease-private", "open"] as const;
const offer = control["offer.response"].catalogue.positive;

type ClassDescriptor = Omit<SandboxClass, "flavours" | "idleTtlS"> & {
  flavours: Flavour[];
  idleTtlS?: number;
};

function classDescriptor(
  kind: SandboxKind,
  flavour: Flavour,
  runtime: NetworkPolicy["runtime"],
): ClassDescriptor {
  return {
    id: `${kind}-sample`,
    kind,
    flavours: [flavour],
    limits,
    maxTtlS: 60,
    ...(kind === "scratch" ? { idleTtlS: 30 } : {}),
    network: { runtime, prepare: "none" },
  };
}

function* classCases(): Generator<SemanticCase> {
  for (const [kind, allowed, policy, offered] of classTable) {
    const allowedFlavours = new Set<string>(allowed);
    // §8 leaves “List the sandbox OS by flavour” open. The matrix does not assert an OS mapping.
    for (const [flavour, os] of flavourHosts) {
      for (const runtime of runtimePolicies) {
        const name = `matrix/${kind}/${flavour}/${runtime}`;
        const value = classDescriptor(kind, flavour, runtime);
        const valid = runtime === policy && allowedFlavours.has(flavour);
        yield { kind: "sandbox.class", name, value, valid };
        yield {
          kind: "offer.response",
          name,
          value: { ...offer, os, flavours: [flavour], kinds: [kind], classes: [value] },
          valid: valid && offered,
        };
      }
    }
  }

  for (const runtime of runtimePolicies)
    yield {
      kind: "network.policy",
      name: `descriptor/${runtime}`,
      value: { runtime, prepare: "none" },
      valid: true,
    };

  yield* classTtlCases();
  yield* offerCatalogueCases();
}

function* descriptorCases(
  name: string,
  value: ClassDescriptor,
  valid: boolean,
  offered: boolean,
): Generator<SemanticCase> {
  yield { kind: "sandbox.class", name, value, valid };
  if (offered)
    yield {
      kind: "offer.response",
      name,
      value: {
        ...offer,
        flavours: [...new Set(value.flavours)],
        kinds: [value.kind],
        classes: [value],
      },
      valid,
    };
}

function* classTtlCases(): Generator<SemanticCase> {
  for (const [kind, [flavour], runtime, offered, maxTtlS] of classTable) {
    const value = {
      ...classDescriptor(kind, flavour, runtime),
      maxTtlS,
      ...(kind === "scratch" ? { idleTtlS: 1800 } : {}),
    };
    yield* descriptorCases(`ttl/${kind}/at-total-limit`, value, true, offered);
    yield* descriptorCases(
      `ttl/${kind}/over-total-limit`,
      { ...value, maxTtlS: maxTtlS + 1 },
      false,
      offered,
    );
    const [name, invalid] =
      kind === "scratch"
        ? ["over-idle-limit", { ...value, idleTtlS: 1801 }]
        : ["unexpected-idle", { ...value, idleTtlS: 1 }];
    yield* descriptorCases(`ttl/${kind}/${name}`, invalid, false, offered);
  }
  const shortScratch = {
    ...classDescriptor("scratch", "linux-container", "none"),
    maxTtlS: 60,
    idleTtlS: 60,
  };
  yield* descriptorCases("ttl/scratch/idle-at-total", shortScratch, true, true);
  yield* descriptorCases(
    "ttl/scratch/idle-over-total",
    { ...shortScratch, idleTtlS: 61 },
    false,
    true,
  );
  const shortTerminal = {
    ...classDescriptor("terminal", "linux-container", "none"),
    limits: { ...limits, timeoutS: 15 },
    maxTtlS: 75,
  };
  yield* descriptorCases("ttl/terminal/at-short-limit", shortTerminal, true, true);
  yield* descriptorCases(
    "ttl/terminal/over-short-limit",
    { ...shortTerminal, maxTtlS: 76 },
    false,
    true,
  );
}

function* offerCatalogueCases(): Generator<SemanticCase> {
  const check = classDescriptor("check", "linux-container", "none");
  const anotherSize = { ...check, id: "check-small", limits: { ...check.limits, memGiB: 3 } };
  const duplicateFlavour: ClassDescriptor = {
    ...check,
    flavours: ["linux-container", "linux-container"],
  };
  yield* descriptorCases("duplicate-class-flavours", duplicateFlavour, false, true);

  const sizedOffer = { ...offer, kinds: ["check"], classes: [check, anotherSize] };
  yield {
    kind: "offer.response",
    name: "distinct-classes-of-one-kind",
    value: sizedOffer,
    valid: true,
  };
  const invalid = [
    ["duplicate-class-ids", { ...sizedOffer, classes: [check, { ...anotherSize, id: check.id }] }],
    ["duplicate-offer-flavours", { ...offer, flavours: ["linux-container", "linux-container"] }],
    ["duplicate-offer-kinds", { ...offer, kinds: ["check", "scratch", "check"] }],
    ["unlisted-class-flavour", { ...offer, flavours: [] }],
    ["unlisted-class-kind", { ...offer, kinds: ["check"] }],
    ["kind-without-class", { ...offer, kinds: ["check", "scratch", "build"] }],
    ["different-kind-set", { ...offer, kinds: ["check", "build"] }],
  ] as const satisfies readonly [string, Json][];
  for (const [name, value] of invalid) yield { kind: "offer.response", name, value, valid: false };
}

export function* semanticCases(): Generator<SemanticCase> {
  yield* pathCases();
  yield* removeOrderCases();
  yield* contentCases();
  yield* workspaceLinkCases();
  yield* classCases();
}
