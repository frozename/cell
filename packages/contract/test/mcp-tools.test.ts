import { ListRequestSchema, MCP_TOOL_NAMES, mcpToolsJson, mcpToolsPinLine } from "@cell/contract";
import { expect, test } from "bun:test";
import { z } from "zod";

import { renderMcpTools, TOOLS } from "../src/mcp-tools.js";

const TOOLS_PATH = `${import.meta.dir}/../fixtures/mcp/tools.json`;
const PIN_PATH = `${TOOLS_PATH}.sha256`;

async function committedTools(): Promise<string> {
  return await Bun.file(TOOLS_PATH).text();
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsedTools(text: string): Readonly<Record<string, unknown>>[] {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed) || !Array.isArray(parsed["tools"])) throw new Error("Expected tools");
  return parsed["tools"].filter(isRecord);
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortedKeys(value[key])]),
  );
}

// Kills: changing a tool's zod schema, name or description without regenerating tools.json.
test("the committed tools.json is what the generator emits from the zod schemas", async () => {
  expect(await committedTools()).toBe(mcpToolsJson());
});

// Kills: regenerating tools.json without refreshing tools.json.sha256, or writing the pin in a
// form `shasum -a 256 -c` cannot read.
test("tools.json.sha256 pins both the committed and the generated tools.json", async () => {
  const pin = await Bun.file(PIN_PATH).text();
  expect(pin).toMatch(/^[0-9a-f]{64} {2}tools\.json\n$/);
  expect(await mcpToolsPinLine(await committedTools())).toBe(pin);
  expect(await mcpToolsPinLine(mcpToolsJson())).toBe(pin);
});

// Kills: the comparison hashing or rendering something other than the schemas, so a schema change
// that leaves tools.json stale would still match the committed files.
test("changing one tool's zod schema changes the emitted text and its pin", async () => {
  const changed = renderMcpTools({
    ...TOOLS,
    sandbox_list: {
      ...TOOLS.sandbox_list,
      input: ListRequestSchema.extend({ limit: z.number().int() }),
    },
  });
  expect(changed).not.toBe(await committedTools());
  expect(await mcpToolsPinLine(changed)).not.toBe(await Bun.file(PIN_PATH).text());
});

// Kills: dropping or renaming a tool, or emitting one for an operation outside the chosen set.
test("tools.json defines one tool per chosen sandbox operation", () => {
  const names = parsedTools(mcpToolsJson()).map((tool) => tool["name"]);
  expect(names).toEqual([...MCP_TOOL_NAMES]);
  expect(names).toEqual([
    "sandbox_offer",
    "sandbox_acquire",
    "sandbox_renew",
    "sandbox_release",
    "sandbox_list",
    "sandbox_exec",
    "sandbox_signal",
    "sandbox_fs",
  ]);
});

// Kills: a tool without a description, or an input schema that is not an object, which MCP
// requires of every tool's inputSchema.
test("every tool has a name, a description and an object inputSchema", () => {
  for (const tool of parsedTools(mcpToolsJson())) {
    const input = tool["inputSchema"];
    expect({
      name: typeof tool["name"],
      description: typeof tool["description"] === "string" && tool["description"].length > 0,
      type: isRecord(input) ? input["type"] : undefined,
      keys: Object.keys(tool).sort(),
    }).toEqual({
      name: "string",
      description: true,
      type: "object",
      keys: ["description", "inputSchema", "name"],
    });
  }
});

// Kills: building a data-plane tool from the whole wire request, which would put the exec token
// into tool input, instead of the lease ID and the verb's arguments.
test("data-plane tools take a lease ID and arguments, never an exec token or a verb", () => {
  const text = mcpToolsJson();
  expect(text).not.toContain("execToken");
  for (const tool of parsedTools(text).slice(5)) {
    const input = tool["inputSchema"];
    expect(isRecord(input) ? input["required"] : undefined).toEqual(["leaseId", "args"]);
  }
});

// Kills: emitting keys in schema declaration order, which moves when a field is reordered without
// any change in meaning, or dropping the trailing newline.
test("the emitted text has sorted keys, two-space indent and one trailing newline", () => {
  const text = mcpToolsJson();
  expect(text).toBe(`${JSON.stringify(sortedKeys(JSON.parse(text)), null, 2)}\n`);
  expect(text.endsWith("}\n") && !text.endsWith("\n\n")).toBe(true);
});

// Kills: emitting an exec argv or env as `{}`, which accepts any value, because zod cannot express
// a bounded list or an environment map that is checked before any property is created.
test("exec argv and env carry their JSON Schema shapes", () => {
  const exec = parsedTools(mcpToolsJson()).find((tool) => tool["name"] === "sandbox_exec");
  const input = exec?.["inputSchema"];
  const args = isRecord(input) && isRecord(input["properties"]) ? input["properties"]["args"] : {};
  const properties = isRecord(args) && isRecord(args["properties"]) ? args["properties"] : {};
  expect(properties["argv"]).toEqual({
    type: "array",
    items: { type: "string" },
    minItems: 1,
    maxItems: 65_536,
  });
  expect(properties["env"]).toEqual({
    type: "object",
    additionalProperties: { type: "string" },
    maxProperties: 65_536,
    propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
  });
});

// Kills: letting a schema zod cannot express, or one that becomes an accept-anything `{}`, into
// tools.json instead of refusing to generate.
test.each([
  ["a custom check", z.strictObject({ value: z.custom<string>((value) => value === "x") })],
  ["an unknown piped into a transform", z.strictObject({ value: z.unknown().transform(String) })],
])("generation refuses %s that has no JSON Schema shape", (_label, input) => {
  expect(() =>
    renderMcpTools({ ...TOOLS, sandbox_list: { ...TOOLS.sandbox_list, input } }),
  ).toThrow();
});
