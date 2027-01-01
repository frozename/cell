import type { DataPlaneVerb, SandboxKind } from "@cell/contract";

import components from "../corpus/components.json" with { type: "json" };
import control from "../corpus/control.json" with { type: "json" };
import discoverySync from "../corpus/discovery-sync.json" with { type: "json" };
import enums from "../corpus/enums.json" with { type: "json" };
import executionFiles from "../corpus/execution-files.json" with { type: "json" };
import exportCorpus from "../corpus/export.json" with { type: "json" };
import nodeService from "../corpus/node-service.json" with { type: "json" };
import {
  deriveNegatives,
  type Edit,
  editJson,
  type Exceptions,
  type Json,
  type Negative,
} from "./schema-deriver.js";
import { type SchemaKind, wireSchemas } from "./schema-reference.js";
import { semanticCases } from "./schema-semantics.js";

interface Fixture {
  readonly positive: Json;
  readonly negative: Readonly<Record<string, Edit>>;
}
type Variants = Readonly<Record<string, Fixture>>;

const dataPlaneKinds = [
  "hello.request",
  "probe.request",
  "sync-plan.request",
  "sync-apply.request",
  "prepare.request",
  "exec.request",
  "attach.request",
  "signal.request",
  "git-in.request",
  "sync-out.request",
  "fs.request",
  "gc.request",
] as const;

const requests = { ...discoverySync, ...executionFiles };

function enumCases({
  positive,
  negative,
}: {
  positive: readonly string[];
  negative: string;
}): Variants {
  return Object.fromEntries(
    positive.map((value) => [
      value,
      { positive: value, negative: { "not-a-member": { at: [], value: negative } } },
    ]),
  );
}

function dataPlaneCases(): Variants {
  return Object.fromEntries(
    dataPlaneKinds.flatMap((kind) =>
      Object.entries<Fixture>(requests[kind]).map(([variant, fixture]) => [
        `${kind}/${variant}`,
        fixture,
      ]),
    ),
  );
}

const procedures = {
  catalogue: {
    positive: {
      "sandbox.offer": {
        request: control["offer.request"].empty.positive,
        response: control["offer.response"].catalogue.positive,
      },
      "sandbox.acquire": {
        request: control["acquire.request"].check.positive,
        response: control["acquire.response"].grant.positive,
      },
      "sandbox.renew": {
        request: control["renew.request"].lease.positive,
        response: control["renew.response"].grant.positive,
      },
      "sandbox.release": {
        request: control["release.request"].outcome.positive,
        response: control["release.response"].released.positive,
      },
      "sandbox.list": {
        request: control["list.request"].filtered.positive,
        response: control["list.response"].leases.positive,
      },
      "sandbox.events": {
        request: control["events.request"].cursor.positive,
        event: control["events.response"].acquire.positive,
      },
      "sandbox.drain": {
        request: control["drain.request"].draining.positive,
        response: control["drain.response"].available.positive,
      },
    },
    negative: {
      "negative-duration": { at: ["sandbox.release", "request", "outcome", "secs"], value: -1 },
    },
  },
} satisfies Variants;

const catalogue = procedures.catalogue.positive;
const minimalProcedures = {
  ...catalogue,
  "sandbox.offer": {
    ...catalogue["sandbox.offer"],
    response: control["offer.response"].disabled.positive,
  },
  "sandbox.acquire": {
    request: control["acquire.request"].minimal.positive,
    response: control["acquire.response"]["refusal-without-retry"].positive,
  },
  "sandbox.list": { ...catalogue["sandbox.list"], request: control["list.request"].empty.positive },
  "sandbox.events": {
    ...catalogue["sandbox.events"],
    request: control["events.request"].empty.positive,
  },
};

const corpus: Record<SchemaKind, Variants> = {
  ...control,
  ...requests,
  ...components,
  ...exportCorpus,
  ...nodeService,
  "admission.refusal": enumCases(enums["admission.refusal"]),
  "attach.response": executionFiles["exec.response"],
  "client.procedure": enumCases(enums["client.procedure"]),
  "control.procedures": {
    ...procedures,
    minimal: {
      positive: {
        ...minimalProcedures,
        "sandbox.release": {
          ...catalogue["sandbox.release"],
          request: control["release.request"]["no-outcome"].positive,
        },
      },
      negative: {},
    },
    "empty-outcome": {
      positive: {
        ...minimalProcedures,
        "sandbox.release": {
          ...catalogue["sandbox.release"],
          request: control["release.request"]["empty-outcome"].positive,
        },
      },
      negative: {},
    },
  },
  "data-plane.error-code": enumCases(enums["data-plane.error-code"]),
  "data-plane.request": dataPlaneCases(),
  "data-plane.verb": enumCases(enums["data-plane.verb"]),
  "defer.reason": enumCases(enums["defer.reason"]),
  "lease.info": {
    lease: {
      positive: control["list.response"].leases.positive[0] ?? null,
      negative: { "wrong-preemptibility": { at: ["preemptible"], value: false } },
    },
  },
  "lease.outcome": {
    run: {
      positive: control["release.request"].outcome.positive.outcome,
      negative: { "negative-duration": { at: ["secs"], value: -1 } },
    },
    empty: { positive: control["release.request"]["empty-outcome"].positive.outcome, negative: {} },
    partial: {
      positive: control["release.request"]["partial-outcome"].positive.outcome,
      negative: {},
    },
  },
  "manifest.entry": {
    file: {
      positive: executionFiles["fs.response"]["stat-file"].positive.entry,
      negative: { "negative-size": { at: ["size"], value: -1 } },
    },
    directory: {
      positive: executionFiles["fs.response"]["stat-directory"].positive.entry,
      negative: { "nonzero-size": { at: ["size"], value: 1 } },
    },
    symlink: {
      positive: executionFiles["fs.response"]["stat-symlink"].positive.entry,
      negative: { "escaping-symlink": { at: ["link"], value: "../sample" } },
    },
  },
  "node.refusal": enumCases(enums["node.refusal"]),
  "sandbox.flavour": enumCases(enums["sandbox.flavour"]),
  "sandbox.kind": enumCases(enums["sandbox.kind"]),
  "sandbox.refusal": enumCases(enums["sandbox.refusal"]),
};

const offerOptional = ["host.onAc", "host.thermal"];
const acquireOptional = ["flavour", "requirements.os", "requirements.bun", "requirements.repoKey"];
const outcomeOptional = ["rc", "secs", "stage"];
const releaseOptional = ["outcome", ...outcomeOptional.map((key) => `outcome.${key}`)];

// Sandbox v1 §§3–4. Scratch requires idleTtlS even though other classes omit it.
const exceptions: Partial<Record<SchemaKind, Exceptions>> = {
  "offer.response": { optional: offerOptional },
  "acquire.request": { optional: acquireOptional },
  "acquire.response": { optional: ["retryAfterMs"] },
  "release.request": { optional: releaseOptional },
  "lease.outcome": { optional: outcomeOptional },
  "list.request": { optional: ["client"] },
  "events.request": { optional: ["lastEventId"] },
  "header.request": { opaque: ["args"] },
  "probe.request": { optional: ["args.bun"] },
  "prepare.request": { nullable: ["args.gitContext"] },
  "exec.request": { maps: ["args.env"], nullable: ["args.stdin"] },
  "attach.request": { maps: ["args.env"] },
  "exec.args": { maps: ["env"] },
  "sync-out.response": { optional: ["refused.*.path"] },
  "export.outputs": { optional: ["maxBytes", "maxFiles"] },
  "export.scenario": {
    optional: [
      "refusal",
      "declaration",
      "declaration.maxBytes",
      "declaration.maxFiles",
      "plan",
      "selected",
      "layout",
      "planned",
      "read",
      // An absent grant equals false, so verb-not-granted refuses either way.
      "sandboxClass.export",
    ],
  },
  "fs.request": { optional: ["args.mode"] },
  "write-back.refusal": { optional: ["path"] },
  "control.procedures": {
    optional: [
      ...offerOptional.map((key) => `sandbox.offer.response.${key}`),
      ...acquireOptional.map((key) => `sandbox.acquire.request.${key}`),
      "sandbox.acquire.response.retryAfterMs",
      ...releaseOptional.map((key) => `sandbox.release.request.${key}`),
      "sandbox.list.request.client",
      "sandbox.events.request.lastEventId",
    ],
  },
};

const fixtureClaims = components["exec.claims"].v1.positive;

function encodeTokenPayload(payload: string): string {
  return `${btoa(payload).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}.${"A".repeat(43)}`;
}

function encodeFixtureToken(kind: string, sandboxClass: string, verbs: readonly string[]): string {
  return encodeTokenPayload(JSON.stringify({ ...fixtureClaims, kind, class: sandboxClass, verbs }));
}

const fixtureToken = encodeFixtureToken(
  fixtureClaims.kind,
  fixtureClaims.class,
  fixtureClaims.verbs,
);

// §§3.5 and 4: common verbs, paired aliases, per-kind workspace grants and a separate GC grant.
const fixtureGrants = [
  ["check", "check-m", ["hello", "version"]],
  ["check", "check-m", ["probe"]],
  ["check", "check-m", ["sync-plan"]],
  ["check", "check-m", ["sync-apply"]],
  ["build", "build-m", ["prepare"]],
  ["check", "check-m", ["exec", "run"]],
  ["check", "check-m", ["signal"]],
  ["terminal", "term-s", ["git-in"]],
  ["scratch", "s", ["sync-out"]],
  ["check", "check-m", ["gc"]],
] as const satisfies readonly [SandboxKind, string, readonly DataPlaneVerb[]][];

const requestTokens = new Map<string, string>(
  fixtureGrants.flatMap(([kind, sandboxClass, verbs]) => {
    const token = encodeFixtureToken(kind, sandboxClass, verbs);
    return verbs.map((verb): [string, string] => [verb, token]);
  }),
);

function materialize(value: Json): Json {
  if (value === "$fixture-token") return fixtureToken;
  if (Array.isArray(value)) return value.map(materialize);
  if (value === null || typeof value !== "object") return value;
  const verb = value["verb"];
  // fs and attach use the default token for syntax only. No offered v1 kind can grant them.
  const token = typeof verb === "string" ? requestTokens.get(verb) : undefined;
  if (token !== undefined && value["execToken"] === "$fixture-token")
    return { ...value, execToken: token };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, materialize(item)]));
}

function rulesFor(kind: SchemaKind, verb: string | undefined): Exceptions {
  if (kind !== "data-plane.request") return exceptions[kind] ?? {};
  if (verb === undefined) return {};
  const request = dataPlaneKinds.find((key) => key === `${verb}.request`);
  if (verb === "run") return exceptions["exec.request"] ?? {};
  return request === undefined ? {} : (exceptions[request] ?? {});
}

function verbOf(value: Json): string | undefined {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value["verb"] === "string"
    ? value["verb"]
    : undefined;
}

export interface SchemaWireCase {
  readonly kind: SchemaKind;
  readonly name: string;
  readonly text: string;
  readonly valid: boolean;
}

function* encodedClaimCases(): Generator<SchemaWireCase> {
  const short = JSON.stringify(components["exec.claims"]["short-lived"].positive);
  const claims = JSON.stringify(fixtureClaims);
  const payloads = [
    ["short-lived", short, true],
    ["duplicate-key", '{"node":"sample-node",' + claims.slice(1), false],
    ["escaped-duplicate-key", '{"\\u006eode":"sample-node",' + claims.slice(1), false],
    ["unknown-key", '{"extra":true,' + claims.slice(1), false],
    ["missing-iat", editJson(fixtureClaims, { at: ["iat"] }), false],
    ["lifetime-too-long", editJson(fixtureClaims, { at: ["exp"], value: 1001 }), false],
  ] as const;
  for (const [name, payload, valid] of payloads) {
    yield { kind: "exec.token", name, text: JSON.stringify(encodeTokenPayload(payload)), valid };
  }
}

function* negatives(fixture: Fixture, value: Json, rules: Exceptions): Generator<Negative> {
  for (const [name, edit] of Object.entries(fixture.negative))
    yield { name, text: editJson(value, edit) };
  yield* deriveNegatives(value, rules);
}

function* casesFor(kind: SchemaKind): Generator<SchemaWireCase> {
  const seen = new Set<string>();
  for (const [variant, fixture] of Object.entries(corpus[kind])) {
    const value = materialize(fixture.positive);
    yield { kind, name: variant, text: JSON.stringify(value), valid: true };
    for (const { name, text } of negatives(fixture, value, rulesFor(kind, verbOf(value)))) {
      if (seen.has(text)) continue;
      seen.add(text);
      yield { kind, name: `${variant}/${name}`, text, valid: false };
    }
  }
  yield { kind, name: "malformed-json", text: "{", valid: false };
}

function* lineCapCases(): Generator<SchemaWireCase> {
  const exec = executionFiles["exec.request"].exec.positive;
  const line = JSON.stringify(materialize({ ...exec, args: { ...exec.args, argv: ["é"] } }));
  // §4 counts UTF-8 bytes, not characters or the terminating LF.
  const atCap = line + " ".repeat(16777216 - new TextEncoder().encode(line).length);
  yield { kind: "exec.request", name: "line-cap/at-cap", text: atCap, valid: true };
  yield { kind: "exec.request", name: "line-cap/over-cap", text: atCap + " ", valid: false };
}

/**
 * Load schema examples with dummy MACs, not credentials usable on a live lease.
 * fs and attach positives are syntax-only because they require agent, which v1 does not offer (§7).
 */
export function* schemaCorpus(): Generator<SchemaWireCase> {
  for (const kind of Object.keys(wireSchemas) as SchemaKind[]) yield* casesFor(kind);
  for (const { kind, name, value, valid } of semanticCases()) {
    const text = JSON.stringify(materialize(value));
    yield { kind, name, text, valid };
    if (kind === "fs.request" || kind === "sync-plan.request")
      yield { kind: "data-plane.request", name: `${kind}/${name}`, text, valid };
  }
  yield* lineCapCases();
  yield* encodedClaimCases();
}
