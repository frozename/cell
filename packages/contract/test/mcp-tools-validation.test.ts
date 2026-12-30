import { isMcpToolName, mcpToolsJson, parseMcpToolInput } from "@cell/contract";
import { expect, test } from "bun:test";

import { accepts } from "./json-schema-accepts.js";

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputSchema(name: string): Readonly<Record<string, unknown>> {
  const parsed: unknown = JSON.parse(mcpToolsJson());
  const tools = isRecord(parsed) && Array.isArray(parsed["tools"]) ? parsed["tools"] : [];
  const tool: unknown = tools.find((entry) => isRecord(entry) && entry["name"] === name);
  const schema = isRecord(tool) ? tool["inputSchema"] : undefined;
  if (!isRecord(schema)) throw new Error(`No input schema for ${name}`);
  return schema;
}

const acquire = {
  client: "ci",
  kind: "check",
  class: "small",
  tag: "build 12",
  ttlS: 600,
  priority: 1,
  preemptible: true,
  requirements: {},
  waitMs: 0,
};

// Kills: the server validating with a schema that rejects inputs tools.json advertises as valid.
test("a valid acquire passes both tools.json and the zod schema", () => {
  expect(accepts(inputSchema("sandbox_acquire"), acquire)).toBe(true);
  expect(parseMcpToolInput("sandbox_acquire", acquire).success).toBe(true);
});

// Kills: parseMcpToolInput validating against the generated JSON Schema, or against a zod schema
// stripped of its refinements, instead of the contract's own zod schema.
const exec = {
  execId: "e1",
  argv: ["true"],
  cwd: ".",
  env: {},
  timeoutS: 5,
  outputMaxBytes: 1024,
  stdin: null,
};

// Kills: the server validating with a schema that rejects exec input tools.json advertises.
test("a valid exec passes both tools.json and the zod schema", () => {
  const input = { leaseId: "lease-1", args: exec };
  expect(accepts(inputSchema("sandbox_exec"), input)).toBe(true);
  expect(parseMcpToolInput("sandbox_exec", input).success).toBe(true);
});

// Kills: parseMcpToolInput validating against the generated JSON Schema, or against a zod schema
// stripped of its refinements, instead of the contract's own zod schema.
test.each([
  ["a marker in the client", "sandbox_acquire", { ...acquire, client: "a@@b" }],
  ["non-ASCII in the tag", "sandbox_acquire", { ...acquire, tag: "café" }],
  [
    "a write into a managed path",
    "sandbox_fs",
    { leaseId: "lease-1", args: { op: "write", path: ".git/config", data: "eA==" } },
  ],
  [
    "a NUL in argv",
    "sandbox_exec",
    { leaseId: "lease-1", args: { ...exec, argv: ["true\u0000"] } },
  ],
] as const)("zod rejects %s that tools.json accepts", (_label, name, input) => {
  expect({ jsonSchema: accepts(inputSchema(name), input) }).toEqual({ jsonSchema: true });
  expect(parseMcpToolInput(name, input).success).toBe(false);
});

// Kills: isMcpToolName accepting a name outside the generated set, such as an inherited property.
test("only the generated tool names are tool names", () => {
  expect(["sandbox_exec", "sandbox_fs", "sandbox_gc", "toString", ""].map(isMcpToolName)).toEqual([
    true,
    true,
    false,
    false,
    false,
  ]);
});
