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

// §§3.1, 3.4 and 7: the class table describes bounds, not which rows may be advertised.
const classTable = [
  ["check", ["linux-container", "darwin-native"], "none", true],
  ["build", ["linux-container", "darwin-native"], "none", true],
  ["terminal", ["linux-container", "linux-guest"], "none", true],
  ["scratch", ["linux-container"], "none", true],
  ["agent", ["linux-container", "linux-guest"], "brokered", false],
  ["eval", ["linux-container"], "brokered", false],
  ["service", ["linux-container"], "lease-private", false],
  ["macos-ui", ["darwin-vm"], "brokered", false],
] as const;
const flavourHosts = [
  ["linux-container", "linux"],
  ["darwin-native", "darwin"],
  ["linux-guest", "darwin"],
  ["darwin-vm", "darwin"],
] as const;
const runtimePolicies = ["none", "brokered", "lease-private", "open"] as const;
const offer = control["offer.response"].catalogue.positive;

function* classCases(): Generator<SemanticCase> {
  const limits = components.resources.limits.positive;
  for (const [kind, allowed, policy, offered] of classTable) {
    const allowedFlavours = new Set<string>(allowed);
    const idle = kind === "scratch" ? { idleTtlS: 30 } : {};
    for (const [flavour, os] of flavourHosts) {
      for (const runtime of runtimePolicies) {
        const name = `matrix/${kind}/${flavour}/${runtime}`;
        const value = {
          id: `${kind}-sample`,
          kind,
          flavours: [flavour],
          limits,
          maxTtlS: 60,
          ...idle,
          network: { runtime, prepare: "none" },
        };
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

  yield {
    kind: "offer.response",
    name: "unlisted-class-flavour",
    value: { ...offer, flavours: [] },
    valid: false,
  };
  yield {
    kind: "offer.response",
    name: "unlisted-class-kind",
    value: { ...offer, kinds: ["check"] },
    valid: false,
  };
  yield {
    kind: "offer.response",
    name: "kind-without-class",
    value: { ...offer, kinds: ["check", "scratch", "build"] },
    valid: false,
  };
}

export function* semanticCases(): Generator<SemanticCase> {
  yield* pathCases();
  yield* contentCases();
  yield* classCases();
}
