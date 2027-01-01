import { checkSchemaRoundTrips, type SchemaKind, validateSchemaWire } from "@cell/conformance";
import * as contract from "@cell/contract";
import { decodeWireJson } from "@cell/sdk";
import { expect, test } from "bun:test";

import components from "../corpus/components.json" with { type: "json" };
import { schemaCorpus } from "../src/schema-corpus.js";
import { deriveNegatives } from "../src/schema-deriver.js";
import { wireSchemas } from "../src/schema-reference.js";

// Kills: ignoring the UTF-8 data-plane line cap or rejecting the inclusive boundary.
test("enforces the wire byte cap on an otherwise valid exec request", () => {
  const claims = btoa(JSON.stringify(components["exec.claims"].v1.positive)).replace(/=+$/, "");
  const input = {
    verb: "exec",
    execToken: `${claims}.${"A".repeat(43)}`,
    args: { ...components["exec.args"].command.positive, stdin: null, argv: ["é"] },
  };
  const cap = 16777216;
  const encoder = new TextEncoder();
  const padding = "x".repeat(cap - encoder.encode(JSON.stringify(input)).length);
  const atCap = JSON.stringify({ ...input, args: { ...input.args, argv: ["é" + padding] } });
  expect(encoder.encode(atCap).length).toBe(cap);
  expect(validateSchemaWire("exec.request", atCap)).toBe(atCap);
  expect(validateSchemaWire("data-plane.request", atCap)).toBe(atCap);
  const tooLong = atCap.replace('"é', '"éx');
  for (const kind of ["exec.request", "data-plane.request"] as const) {
    expect(() => {
      validateSchemaWire(kind, tooLong);
    }).toThrow(TypeError);
  }
});

// Kills: omitting either side of the inclusive UTF-8 byte boundary from the corpus.
test("includes data-plane lines at the cap and one byte over", () => {
  const boundaries = Array.from(schemaCorpus()).filter(
    ({ kind, name }) => kind === "exec.request" && name.startsWith("line-cap/"),
  );
  const encoder = new TextEncoder();
  expect(
    boundaries.map(({ name, text, valid }) => [name, encoder.encode(text).length, valid]),
  ).toEqual([
    ["line-cap/at-cap", 16777216, true],
    ["line-cap/over-cap", 16777217, false],
  ]);
});

// Kills: letting an adapter parse an over-cap JSON line without a violation.
test("detects an exec request validator without a line cap", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) =>
      kind === "exec.request"
        ? JSON.stringify(contract.ExecRequestSchema.parse(decodeWireJson(text)))
        : validateSchemaWire(kind, text),
  });
  expect(violations).toEqual([
    {
      check: "schema.exec.request.negative",
      detail: "line-cap/over-cap: accepted invalid wire text",
    },
  ]);
});

// Kills: projecting same-named source cases without distinguishing their request kinds.
test("gives every data-plane request case a unique name", () => {
  const names = Array.from(schemaCorpus())
    .filter(({ kind }) => kind === "data-plane.request")
    .map(({ name }) => name);
  expect(names.length - new Set(names).size).toBe(0);
});

const adr6SchemaKinds = [
  "admission.gate-inputs",
  "admission.refusal",
  "trpc.pin",
  "node.selection",
  "events.sequence",
  "cli.steps",
  "client.claims",
  "resources",
  "exec.claims",
  "exec.token",
  "lease.id",
  "lease.info",
  "acquire.request",
  "acquire.response",
  "renew.response",
  "events.request",
  "events.response",
  "node.refusal",
  "sandbox.refusal",
  "defer.reason",
  "data-plane.error",
  "hello.response",
  "exec.args",
  "exec.request",
  "attach.request",
  "signal.request",
  "manifest.entry",
  "sync-plan.request",
  "sync-plan.response",
  "fs.request",
  "fs.response",
] as const satisfies readonly SchemaKind[];

// Kills: reducing a changed schema to a single allowed example or relying on malformed JSON as a schema negative.
test("every D1 schema has multiple typed positive and negative cases", () => {
  const cases = [...schemaCorpus()];
  for (const kind of adr6SchemaKinds) {
    const rows = cases.filter((row) => row.kind === kind && row.name !== "malformed-json");
    const valid = new Set(rows.filter((row) => row.valid).map((row) => row.text));
    const invalid = new Set(rows.filter((row) => !row.valid).map((row) => row.text));
    expect({ kind, examples: valid.size >= 2, negatives: invalid.size >= 2 }).toEqual({
      kind,
      examples: true,
      negatives: true,
    });
  }
});

// Kills: fixtures that never omit AcquireRequest.flavour and therefore miss making it required.
test("detects an adapter that requires an acquire flavour", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      const result = validateSchemaWire(kind, text);
      if (kind === "acquire.request") {
        const request = contract.AcquireRequestSchema.parse(decodeWireJson(result));
        if (request.flavour === undefined) throw new TypeError("Missing flavour");
      }
      return result;
    },
  });
  expect(violations).toContainEqual({
    check: "schema.acquire.request.positive",
    detail: "minimal: TypeError: Missing flavour",
  });
});

// Kills: dropping unknown or duplicate claim cases, including in the encoded token, or relaxing the enclosing wire.
test("checks strict exec claim decoding inside and outside tokens", () => {
  const cases = [...schemaCorpus()].filter(({ kind }) => kind === "exec.claims");
  for (const suffix of [":duplicate", ":unknown"]) {
    expect(cases.some(({ name, valid }) => !valid && name.endsWith(suffix))).toBe(true);
  }
  const tokens = [...schemaCorpus()].filter(({ kind }) => kind === "exec.token");
  for (const key of ["duplicate-key", "escaped-duplicate-key", "unknown-key"]) {
    expect(tokens.some(({ name, valid }) => !valid && name === key)).toBe(true);
  }
  const nested = [...deriveNegatives({ claim: { value: 1 } }, { openObjects: true })];
  expect(nested.some(({ name }) => /:(?:duplicate|unknown)$/.test(name))).toBe(false);
  expect(nested.map(({ name }) => name)).toContain("claim.value:omit");
  expect(() =>
    validateSchemaWire("hello.request", '{"verb":"hello","verb":"hello","args":{}}'),
  ).toThrow("Duplicate JSON key");
});

// Kills: rejecting a valid schema example or accepting an invalid example.
test("validates the canonical schema corpus", () => {
  expect(checkSchemaRoundTrips({ roundTrip: validateSchemaWire })).toEqual([]);
});

// Kills: accepting a validation-free identity adapter.
test("rejects an identity adapter", () => {
  const violations = checkSchemaRoundTrips({ roundTrip: (_kind, text) => text });
  expect(violations).toHaveLength([...schemaCorpus()].filter(({ valid }) => !valid).length);
  expect(violations.every(({ check }) => check.endsWith(".negative"))).toBe(true);
});

// Kills: ignoring nested toolchain contents in hello responses.
test("detects a shallow hello validator", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (kind !== "hello.response") return validateSchemaWire(kind, text);
      const value = decodeWireJson(text);
      if (typeof value === "object" && value !== null && "toolchains" in value) {
        const shallow = { ...value, toolchains: { bun: [] } };
        validateSchemaWire(kind, JSON.stringify(shallow));
        return text;
      }
      return validateSchemaWire(kind, text);
    },
  });
  expect(violations.some(({ check }) => check === "schema.hello.response.negative")).toBe(true);
});

// Kills: rejecting the run alias of exec.
test("detects an adapter rejecting run", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (text.includes('"verb":"run"')) throw new Error("run rejected");
      return validateSchemaWire(kind, text);
    },
  });
  expect(violations.some(({ check }) => check.endsWith(".positive"))).toBe(true);
});

// Kills: accepting unknown fields on empty requests.
test("detects lax empty requests", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (
        ["offer.request", "list.request", "events.request"].includes(kind) &&
        text === '{"extra":true}'
      )
        return text;
      return validateSchemaWire(kind, text);
    },
  });
  for (const kind of ["offer.request", "list.request", "events.request"])
    expect(violations.some(({ check }) => check === `schema.${kind}.negative`)).toBe(true);
});

// Kills: checking only that lease lists are arrays.
test("detects an array-only lease validator", () => {
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) =>
      kind === "list.response" && Array.isArray(decodeWireJson(text))
        ? text
        : validateSchemaWire(kind, text),
  });
  expect(violations.some(({ check }) => check === "schema.list.response.negative")).toBe(true);
});

// Kills: dropping an exported schema or replacing a data-plane alias with another verb's fixture.
test("covers every exported schema and every data-plane verb", () => {
  const registered = new Set<unknown>(Object.values(wireSchemas));
  for (const [name, schema] of Object.entries(contract)) {
    if (name.endsWith("Schema")) expect(registered.has(schema)).toBe(true);
  }

  const verbs = Array.from(schemaCorpus())
    .filter(({ kind, valid }) => valid && kind === "data-plane.request")
    .map(({ text }) => contract.DataPlaneRequestSchema.parse(decodeWireJson(text)).verb);
  // The section 10 requests are off by default and outside the request union, so their own
  // corpus kinds cover the export verbs.
  const exportVerbs = Array.from(schemaCorpus())
    .filter(({ kind, valid }) => valid && kind.startsWith("export-") && kind.endsWith(".request"))
    .map(({ text }) => contract.RequestHeaderSchema.parse(decodeWireJson(text)).verb);
  expect(new Set([...verbs, ...exportVerbs])).toEqual(
    new Set(contract.DataPlaneVerbSchema.options),
  );
});

// Kills: reusing a token whose kind or verb grants do not cover a positive request.
test("positive v1 data-plane requests carry a grant for their wire verb", () => {
  const violations: string[] = [];
  for (const { valid, kind, name, text } of schemaCorpus()) {
    if (!valid || !kind.endsWith(".request")) continue;
    const header = contract.RequestHeaderSchema.safeParse(decodeWireJson(text));
    if (!header.success) continue;
    const { verb, execToken } = header.data;
    if (verb === "fs" || verb === "attach") continue;
    // No exec claim can carry an export verb while section 10 is off, so its fixtures cannot.
    if (contract.ExportVerbSchema.safeParse(verb).success) continue;
    const [payload = ""] = execToken.split(".", 1);
    const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const claims = contract.SandboxExecClaimsV1Schema.parse(
      decodeWireJson(new TextDecoder().decode(bytes)),
    );
    if (!claims.verbs.includes(verb)) {
      violations.push(`${kind}/${name}`);
    }
  }
  expect(violations).toEqual([]);
});

// Kills: accepting the sync-out envelope without checking variant-specific semantics.
test("detects an outer-shape-only union validator for every sync-out format", () => {
  const formats = new Set(["git-bundle", "git-patch", "none", "refused"]);
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      if (kind !== "sync-out.response") return validateSchemaWire(kind, text);
      const value = decodeWireJson(text);
      if (
        typeof value !== "object" ||
        value === null ||
        !("format" in value) ||
        typeof value.format !== "string" ||
        !formats.has(value.format) ||
        !("base" in value)
      )
        throw new TypeError("Invalid sync-out envelope");
      contract.GitOidSchema.parse(value.base);
      return text;
    },
  });
  for (const name of [
    "git-bundle/missing-head",
    "git-patch/bad-bytes",
    "none/unexpected-body",
    "refused/no-refusals",
  ]) {
    expect(violations).toContainEqual({
      check: "schema.sync-out.response.negative",
      detail: `${name}: accepted invalid wire text`,
    });
  }
});

function valueShape(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

function topLevelShape(value: unknown): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return valueShape(value);
  return JSON.stringify(
    Object.entries(value)
      .map(([key, member]) => [key, valueShape(member)])
      .sort(([left], [right]) => String(left).localeCompare(String(right))),
  );
}

// Kills: providing only root-type or root-key mutations for a schema kind.
test("catches a validator checking top-level keys and types but not literals, nesting or duplicates", () => {
  const fixtures = Array.from(schemaCorpus());
  const shapes = new Map<SchemaKind, Set<string>>();
  for (const { kind, text, valid } of fixtures) {
    if (!valid) continue;
    const known = shapes.get(kind) ?? new Set<string>();
    known.add(topLevelShape(JSON.parse(text)));
    shapes.set(kind, known);
  }
  const violations = checkSchemaRoundTrips({
    roundTrip: (kind, text) => {
      const value: unknown = JSON.parse(text);
      // A no-argument request has no fields to check, so this validator checks only that it is an object.
      if (kind === "offer.request" && valueShape(value) === "object") return text;
      if (shapes.get(kind)?.has(topLevelShape(value)) !== true) throw new TypeError("Wrong shape");
      return text;
    },
  });
  expect(new Set(violations.map(({ check }) => check))).toEqual(
    new Set(Array.from(shapes.keys(), (kind) => `schema.${kind}.negative`)),
  );
});

// Kills: skipping array members, serializing away duplicate keys, or mutating permitted absences and nulls.
test("derives independent nested edits and honors the explicit exceptions", () => {
  const value = {
    rows: [{ required: 1, optional: true, nullable: "text" }, { required: 2 }],
    env: { SAMPLE_MODE: "test" },
    args: { opaque: 1 },
  };
  const rules = {
    optional: ["rows.*.optional"],
    nullable: ["rows.*.nullable"],
    maps: ["env"],
    opaque: ["args"],
  };
  const cases = new Map(
    Array.from(deriveNegatives(value, rules), ({ name, text }) => [name, text]),
  );
  expect(cases.get("rows.1.required:omit")).toBe(
    '{"rows":[{"required":1,"optional":true,"nullable":"text"},{}],"env":{"SAMPLE_MODE":"test"},"args":{"opaque":1}}',
  );
  expect(cases.get("rows.1:duplicate")).toContain('"required":2,"required":2');
  expect(cases.get("rows.1:unknown")).toContain('"required":2,"extra":true');
  expect(cases.get("rows.1.required:as-boolean")).toContain('"required":false');
  expect(cases.get("env:duplicate")).toContain('"SAMPLE_MODE":"test","SAMPLE_MODE":"test"');
  expect(cases.get("args:duplicate")).toContain('"opaque":1,"opaque":1');
  for (const allowed of [
    "rows.0.optional:omit",
    "rows.0.nullable:null",
    "env:unknown",
    "env.SAMPLE_MODE:omit",
    "args:null",
    "args.opaque:omit",
  ]) {
    expect(cases.has(allowed)).toBe(false);
  }
  expect(cases.has("rows.0.optional:null")).toBe(true);
  expect(cases.has("rows.0.nullable:omit")).toBe(true);
  expect(cases.has("args:omit")).toBe(true);
});
