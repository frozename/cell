import {
  EventsRequestSchema,
  ExecArgsSchema,
  HelloResponseSchema,
  SandboxEventSchema,
} from "@cell/contract";
import { expect, test } from "bun:test";

const hello = {
  protocol: 3,
  contract: "v1",
  flavour: "linux-container",
  toolchains: { bun: ["1.4.3"] },
  root: "/workspace",
};

// Kills: accepting an advertisement with only one name from an alias pair.
test("hello advertises aliases together", () => {
  expect(HelloResponseSchema.safeParse({ ...hello, verbs: ["hello"] }).success).toBe(false);
  expect(HelloResponseSchema.safeParse({ ...hello, verbs: ["run"] }).success).toBe(false);
  expect(HelloResponseSchema.safeParse({ ...hello, verbs: ["hello", "version"] }).success).toBe(
    true,
  );
  expect(HelloResponseSchema.safeParse({ ...hello, verbs: ["exec", "run"] }).success).toBe(true);
});

// Kills: allowing NUL bytes in child environment values.
test("exec environment rejects NUL values", () => {
  const args = { execId: "id", argv: ["true"], cwd: ".", timeoutS: 1, outputMaxBytes: 1 };
  expect(ExecArgsSchema.safeParse({ ...args, env: { LANG: "C\0bad" } }).success).toBe(false);
  expect(ExecArgsSchema.safeParse({ ...args, env: { LANG: "C" } }).success).toBe(true);
});

// Kills: accepting a legacy cursor field or event IDs outside the cursor grammar.
test("event requests and events share the cursor grammar", () => {
  const event = { at: 1, node: "node", client: "client", type: "refuse", reason: "Draining" };
  expect(EventsRequestSchema.safeParse({ lastEventId: "cursor_1" }).success).toBe(true);
  expect(EventsRequestSchema.safeParse({ sinceId: "cursor_1" }).success).toBe(false);
  expect(EventsRequestSchema.safeParse({ lastEventId: "bad cursor" }).success).toBe(false);
  expect(SandboxEventSchema.safeParse({ ...event, id: "cursor_1" }).success).toBe(true);
  expect(SandboxEventSchema.safeParse({ ...event, id: "bad cursor" }).success).toBe(false);
});
