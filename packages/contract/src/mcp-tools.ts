import { z } from "zod";

import {
  AcquireRequestSchema,
  ListRequestSchema,
  OfferRequestSchema,
  ReleaseRequestSchema,
  RenewRequestSchema,
} from "./schemas/control-plane.js";
import {
  ExecRequestSchema,
  FsRequestSchema,
  MAX_ARGV_ENTRIES,
  MAX_ENV_ENTRIES,
  SignalRequestSchema,
} from "./schemas/data-plane.js";
import { LeaseIdSchema } from "./schemas/kinds-and-classes.js";

type JsonSchema = z.core.JSONSchema.BaseSchema;

// The JSON Schema of the two exec fields zod cannot express: argv is checked element by element in a
// transform, and env is checked before any of its names becomes a property. Each hint is attached
// to the schema object itself, so replacing either field drops its hint and generation fails.
const hints = z.registry<JsonSchema>();
const execArgs = ExecRequestSchema.shape.args;
hints.add(execArgs.shape.argv, {
  type: "array",
  items: { type: "string" },
  minItems: 1,
  maxItems: MAX_ARGV_ENTRIES,
});
hints.add(execArgs.shape.env.in, {
  type: "object",
  additionalProperties: { type: "string" },
  maxProperties: MAX_ENV_ENTRIES,
  propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
});

// A data-plane tool names its lease, and the server supplies the exec token it holds for that
// lease, so no credential passes through tool input.
function onLease<A extends z.ZodType>(
  args: A,
): z.ZodObject<{ leaseId: typeof LeaseIdSchema; args: A }> {
  return z.strictObject({ leaseId: LeaseIdSchema, args });
}

/**
 * The client operations a tool caller drives: the control-plane procedures a client calls, then
 * the data-plane verbs that take JSON arguments and no request body. `sandbox.events` (a stream)
 * and `sandbox.drain` (an operator action) are left out, as are the transport verbs (`hello`,
 * `probe`, `sync-*`, `prepare`, `git-in`), the interactive `attach`, the `run` alias and `gc`.
 */
export const TOOLS = {
  sandbox_offer: {
    description:
      "Read the node's sandbox offer: kinds, classes, flavours, capacity and host state.",
    input: OfferRequestSchema,
  },
  sandbox_acquire: {
    description: "Acquire a sandbox lease of a kind and class for a client, waiting up to waitMs.",
    input: AcquireRequestSchema,
  },
  sandbox_renew: {
    description: "Extend a sandbox lease by ttlS seconds.",
    input: RenewRequestSchema,
  },
  sandbox_release: {
    description: "Release a sandbox lease, optionally recording its outcome.",
    input: ReleaseRequestSchema,
  },
  sandbox_list: {
    description: "List sandbox leases, optionally for one client.",
    input: ListRequestSchema,
  },
  sandbox_exec: {
    description: "Run a command in a leased sandbox's workspace and wait for it to exit.",
    input: onLease(execArgs),
  },
  sandbox_signal: {
    description: "Send a signal to a running command in a leased sandbox.",
    input: onLease(SignalRequestSchema.shape.args),
  },
  sandbox_fs: {
    description: "Read, write, stat, list or glob files in a leased sandbox's workspace.",
    input: onLease(FsRequestSchema.shape.args),
  },
} as const;

export type McpToolName = keyof typeof TOOLS;
export type McpToolInputs = { [N in McpToolName]: z.output<(typeof TOOLS)[N]["input"]> };
type McpToolDefinitions = Readonly<
  Record<string, { readonly description: string; readonly input: z.ZodType }>
>;

const INPUTS: { readonly [N in McpToolName]: z.ZodType<McpToolInputs[N]> } = {
  sandbox_offer: TOOLS.sandbox_offer.input,
  sandbox_acquire: TOOLS.sandbox_acquire.input,
  sandbox_renew: TOOLS.sandbox_renew.input,
  sandbox_release: TOOLS.sandbox_release.input,
  sandbox_list: TOOLS.sandbox_list.input,
  sandbox_exec: TOOLS.sandbox_exec.input,
  sandbox_signal: TOOLS.sandbox_signal.input,
  sandbox_fs: TOOLS.sandbox_fs.input,
};

export const MCP_TOOL_NAMES: readonly McpToolName[] = Object.freeze([
  "sandbox_offer",
  "sandbox_acquire",
  "sandbox_renew",
  "sandbox_release",
  "sandbox_list",
  "sandbox_exec",
  "sandbox_signal",
  "sandbox_fs",
]);

export function isMcpToolName(name: string): name is McpToolName {
  return Object.hasOwn(TOOLS, name);
}

/**
 * Validate a tool call's input with the contract's zod schema. tools.json is for clients: its JSON
 * Schema cannot carry the refinements, so a server must accept a call only through this check.
 */
export function parseMcpToolInput<N extends McpToolName>(
  name: N,
  input: unknown,
): z.ZodSafeParseResult<McpToolInputs[N]> {
  return INPUTS[name].safeParse(input);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

const SUBSCHEMA_LISTS = ["allOf", "anyOf", "oneOf", "prefixItems"];
const SUBSCHEMAS = ["additionalProperties", "items", "not", "propertyNames"];

function subschemas(
  schema: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>>[] {
  const properties = isRecord(schema["properties"]) ? Object.values(schema["properties"]) : [];
  const lists = SUBSCHEMA_LISTS.flatMap((key): unknown[] => {
    const value: unknown = schema[key];
    return Array.isArray(value) ? value.filter(isRecord) : [];
  });
  return [...properties, ...lists, ...SUBSCHEMAS.map((key) => schema[key])].filter(isRecord);
}

// zod renders a value it cannot describe, such as the input of a transform, as `{}`, which accepts
// anything. A tool that advertises that has stopped describing its input, so refuse to emit it.
function assertClosed(schema: Readonly<Record<string, unknown>>, path: string): void {
  if (Object.keys(schema).length === 0) throw new Error(`Open JSON Schema at ${path}`);
  for (const child of subschemas(schema)) assertClosed(child, path);
}

function inputSchema(name: string, input: z.ZodType): JsonSchema {
  const schema = z.toJSONSchema(input, {
    io: "input",
    metadata: hints,
    unrepresentable: ({ zodSchema }) => (hints.has(zodSchema) ? "any" : "throw"),
  });
  assertClosed(schema, name);
  return schema;
}

/** The tools.json text for `tools`: keys sorted at every level, two-space indent, one final LF. */
export function renderMcpTools(tools: McpToolDefinitions): string {
  const definitions = Object.entries(tools).map(([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: inputSchema(name, tool.input),
  }));
  return `${JSON.stringify(sortedKeys({ tools: definitions }), null, 2)}\n`;
}

/** The committed tools.json: one MCP tool definition per operation in `TOOLS`, from its zod schema. */
export function mcpToolsJson(): string {
  return renderMcpTools(TOOLS);
}

/** The line `shasum -a 256 tools.json` prints for `text`, which `shasum -a 256 -c` reads back. */
export async function mcpToolsPinLine(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
  return `${hex.join("")}  tools.json\n`;
}
