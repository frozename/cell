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
const acquire = control["acquire.request"].check.positive;
const grant = control["acquire.response"].grant.positive;
const lease = control["list.response"].leases.positive[0];
const helloResponse = discoverySync["hello.response"].discovery.positive;
const exec = executionFiles["exec.request"].exec.positive;
const attach = executionFiles["attach.request"].stdio.positive;
const signal = executionFiles["signal.request"].interrupt.positive;
const execArgs = components["exec.args"].command.positive;

// Managed components are protected at any depth. Credential basenames require a known file type.
function* pathCases(): Generator<SemanticCase> {
  const paths = [
    [".git", false],
    ["node_modules", false],
    [".env.local", false],
    ["sample.pem", false],
    ["id_rsa_sample", false],
    [".npmrc", false],
    ["credentials-cache", false],
    [".netrc", false],
    [".gitignore", true],
    ["node_modules-copy", true],
    ["sample.env", true],
    ["sample.pem.txt", true],
    ["valid_id_sample", true],
    [".npmrc.sample", false],
    ["id_sample", true],
    ["key.ppk", false],
    ["key.p12", false],
    ["key.pfx", false],
    ["id_ed25519", false],
    ["id_ecdsa", false],
    ["id_dsa", false],
    [".git-credentials", false],
    [".pgpass", false],
    [".pypirc", false],
    [".dockercfg", false],
    ["bunfig.toml", true],
    ["sample-credentials", true],
    [".netrc.sample", true],
  ] as const;
  for (const [component, valid] of paths) {
    const unmanaged = component !== ".git" && component !== "node_modules";
    yield* sourcePathCases(`top/${component}`, component, [], valid, unmanaged);
    const parent = { ...directory, path: "src" };
    yield* sourcePathCases(
      `nested/${component}`,
      `src/${component.toUpperCase()}`,
      [parent],
      valid,
      unmanaged,
    );
  }
}

function* sourcePathCases(
  name: string,
  path: string,
  parents: Json[],
  writable: boolean,
  unmanaged: boolean,
): Generator<SemanticCase> {
  const regularFile = {
    ...executionFiles["fs.response"]["stat-file"].positive.entry,
    path,
  };
  const cases = [
    [
      "source-path",
      "sync-plan.request",
      { ...syncPlan, args: { manifest: [...parents, { ...directory, path }] } },
      unmanaged,
    ],
    [
      "source-file",
      "sync-plan.request",
      { ...syncPlan, args: { manifest: [...parents, regularFile] } },
      writable,
    ],
    [
      "source-path",
      "sync-plan.response",
      { planId: "sample-plan", need: [path], remove: [] },
      unmanaged,
    ],
    ["source-path", "fs.request", { ...fsWrite, args: { ...fsWrite.args, path } }, writable],
    ["source-path", "manifest.entry", linkEntry("sample-link", path), unmanaged],
    ["source-path", "fs.response", { op: "list", paths: [path] }, true],
  ] as const satisfies readonly [string, SchemaKind, Json, boolean][];
  for (const [prefix, kind, value, valid] of cases) {
    yield { kind, name: `${prefix}/${name}`, value, valid };
  }
  if (!writable)
    yield {
      kind: "sync-plan.response",
      name: `remove-path/${name}`,
      value: { planId: "sample-plan", need: [], remove: [path] },
      valid: unmanaged,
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
// `link` is a manifest field but also the deprecated String.prototype.link: in a
// Json-union context the property resolves to the String member, so the entries
// are built through a helper whose literals take no union contextual type.
function linkEntry(
  path: string,
  link: string,
  base: Record<string, Json> = directory,
): Record<string, Json> {
  return { ...base, type: "symlink", path, link };
}

function* workspaceLinkCases(): Generator<SemanticCase> {
  const entry = { ...directory, type: "symlink", mode: 511 };
  const confined = linkEntry("src/sample-link", "nested/../sample.txt", entry);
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
    ["cycle-self", [linkEntry("first", "first", entry)], false],
    [
      "cycle-pair",
      [linkEntry("first", "second", entry), linkEntry("second", "first", entry)],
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
    ["github-installation", "ghs_"],
    ["github-user", "ghu_"],
    ["github-refresh", "ghr_"],
    ["github-fine-grained", "github_pat_"],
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
      yield* inlineContentCases(name, bytes, valid);
    }
  }
  for (const [label, content] of [
    ["private-key", "-----BEGIN RSA " + "PRIVATE KEY-----"],
    ["pgp-key", "-----BEGIN PGP " + "PRIVATE KEY BLOCK-----"],
    ["age-key", "AGE-SECRET-" + "KEY-" + "A".repeat(20)],
    ["aws-access-key", "AK" + "IA" + "A".repeat(16)],
    ["aws-session-key", "AS" + "IA" + "A".repeat(16)],
  ] as const) {
    yield* inlineContentCases(`content/${label}/in-binary`, "\xff" + content + "\x00", false);
  }
  yield* inlineContentCases(
    "content/aws/right-boundary",
    "AK" + "IA" + "A".repeat(16) + "_suffix",
    true,
  );
  yield* inlineContentCases("content/age/left-boundary", "task-AGE-SECRET-" + "KEY-ABC", true);
  yield* inlineContentCases("content/key/wrong-case", "-----begin " + "PRIVATE KEY-----", true);
}

function* inlineContentCases(name: string, bytes: string, valid: boolean): Generator<SemanticCase> {
  const data = btoa(bytes);
  yield { kind: "fs.response", name, value: { op: "read", data }, valid };
  yield { kind: "fs.request", name, value: { ...fsWrite, args: { ...fsWrite.args, data } }, valid };
  yield {
    kind: "exec.request",
    name,
    value: { ...exec, args: { ...exec.args, stdin: data } },
    valid,
  };
}

function* identifierCases(): Generator<SemanticCase> {
  for (const [name, id, valid] of [
    ["at-cap", "X".repeat(128), true],
    ["over-cap", "X".repeat(129), false],
    ["disallowed-marker", "Bad@@ID", false],
    ["non-ascii", "exémple", false],
  ] as const) {
    yield { kind: "lease.id", name, value: id, valid };
    yield { kind: "acquire.request", name, value: { ...acquire, client: id }, valid };
    yield { kind: "exec.args", name, value: { ...execArgs, execId: id }, valid };
    yield {
      kind: "signal.request",
      name,
      value: { ...signal, args: { ...signal.args, execId: id } },
      valid,
    };
    yield {
      kind: "attach.request",
      name,
      value: { ...attach, args: { ...attach.args, execId: id } },
      valid,
    };
    yield { kind: "events.request", name, value: { lastEventId: id }, valid };
    yield {
      kind: "events.response",
      name,
      value: { ...control["events.response"].renew.positive, id },
      valid,
    };
  }
}

function* displayAndCommandCases(): Generator<SemanticCase> {
  const hit = "ghr_" + "a".repeat(20);
  const noHit = "task-" + hit;
  for (const [name, tag, valid] of [
    ["empty-tag", "", true],
    ["long-tag", "x".repeat(256), true],
    ["overlong-tag", "x".repeat(257), false],
    ["marker-tag", "bad@@tag", false],
  ] as const) {
    yield { kind: "acquire.request", name, value: { ...acquire, tag }, valid };
    if (lease !== undefined) {
      yield { kind: "lease.info", name, value: { ...lease, tag }, valid };
      yield { kind: "list.response", name, value: [{ ...lease, tag }], valid };
    }
  }
  for (const [name, value, valid] of [
    ["blocked", hit, false],
    ["embedded", noHit, true],
  ] as const) {
    yield {
      kind: "acquire.request",
      name: `tag/${name}`,
      value: { ...acquire, tag: value },
      valid,
    };
    yield {
      kind: "acquire.request",
      name: `repo-key/${name}`,
      value: { ...acquire, requirements: { ...acquire.requirements, repoKey: value } },
      valid,
    };
    const fields: readonly [string, Record<string, Json>][] = [
      ["argv", { argv: ["bun", value] }],
      ["cwd", { cwd: `src/${value}` }],
      ["env", { env: { SAMPLE_MODE: value } }],
    ];
    for (const [field, args] of fields)
      yield* execFieldCases(`content/${field}/${name}`, args, valid);
  }
  yield* execFieldCases("nul-in-env", { env: { SAMPLE_MODE: "bad\0value" } }, false);
}

function* execFieldCases(
  name: string,
  args: Record<string, Json>,
  valid: boolean,
): Generator<SemanticCase> {
  yield { kind: "exec.args", name, value: { ...execArgs, ...args }, valid };
  yield { kind: "exec.request", name, value: { ...exec, args: { ...exec.args, ...args } }, valid };
  yield {
    kind: "attach.request",
    name,
    value: { ...attach, args: { ...attach.args, ...args } },
    valid,
  };
}

function* deadlineAndSshCases(): Generator<SemanticCase> {
  const capped = { ...grant, expiresAt: 1900 };
  for (const [name, host, user, valid] of [
    ["capped-dns", "example.invalid", "sample-account", true],
    ["capped-ipv6", "[2001:db8::1]", "_user", true],
    ["zone-id", "[::1%zone]", "_user", false],
    ["dangling-dns-hyphen", "bad-.invalid", "_user", false],
    ["leading-user-hyphen", "example.invalid", "-flag", false],
  ] as const) {
    yield {
      kind: "acquire.response",
      name,
      value: { ...capped, ssh: { ...capped.ssh, host, user } },
      valid,
    };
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

type ClassDescriptor = Omit<SandboxClass, "export" | "flavours" | "idleTtlS" | "limits"> & {
  export?: boolean;
  flavours: Flavour[];
  idleTtlS?: number;
  // The corpus fixture is a concrete JSON literal; the zod-inferred Resources carries
  // optional fields as `T | undefined`, which is not JSON.
  limits: typeof limits;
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
    // §3.1 fixes the host OS per flavour; the offer schema requires os to match it for every listed flavour.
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

  for (const [kind, valid] of [
    ["check", true],
    ["build", true],
    ["terminal", false],
    ["agent", false],
  ] as const) {
    const runtime = kind === "agent" ? "brokered" : "none";
    const value = {
      ...classDescriptor(kind, "linux-container", runtime),
      network: { runtime, prepare: "registry" },
    };
    yield { kind: "sandbox.class", name: `prepare-registry/${kind}`, value, valid };
  }

  for (const runtime of runtimePolicies)
    yield {
      kind: "network.policy",
      name: `descriptor/${runtime}`,
      value: { runtime, prepare: "none" },
      valid: true,
    };

  yield* classTtlCases();
  yield* classExportCases();
  yield* offerCatalogueCases();
}

// §10: every class may leave export false, and only a check class may set it true.
function* classExportCases(): Generator<SemanticCase> {
  for (const [kind, [flavour], runtime, offered] of classTable) {
    const value = classDescriptor(kind, flavour, runtime);
    yield* descriptorCases(`export/${kind}/false`, { ...value, export: false }, true, offered);
    yield* descriptorCases(
      `export/${kind}/true`,
      { ...value, export: true },
      kind === "check",
      offered,
    );
  }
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

function* stringLimitCases(): Generator<SemanticCase> {
  for (const [name, length, valid] of [
    ["at-cap", 256, true],
    ["over-cap", 257, false],
  ] as const)
    yield { kind: "toolchains", name, value: { bun: ["1.4.3+".padEnd(length, "a")] }, valid };
  for (const [name, length, valid] of [
    ["root-at-cap", 4095, true],
    ["root-over-cap", 4096, false],
  ] as const)
    yield {
      kind: "hello.response",
      name,
      value: { ...helloResponse, root: "/".padEnd(length, "a") },
      valid,
    };
}

export function* semanticCases(): Generator<SemanticCase> {
  yield* pathCases();
  yield* removeOrderCases();
  yield* contentCases();
  yield* workspaceLinkCases();
  yield* classCases();
  yield* identifierCases();
  yield* stringLimitCases();
  yield* displayAndCommandCases();
  yield* deadlineAndSshCases();
}
