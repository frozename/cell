import { type DataPlaneErrorCode, decodeDataPlaneError } from "@cell/contract";
import { expect, test } from "bun:test";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { encode, exchange, lease, line } from "./data-plane-fixtures.js";

type Signalled = Parameters<DataPlaneVerbHandlers["signal"]>[0];

function codeOf(result: Awaited<ReturnType<typeof exchange>>): DataPlaneErrorCode | undefined {
  return decodeDataPlaneError(result.stderr, result.sshExit)?.code;
}

function recording(reply: unknown = { signalled: true }): {
  seen: Signalled[];
  handlers: Partial<DataPlaneVerbHandlers>;
} {
  const seen: Signalled[] = [];
  return {
    seen,
    handlers: {
      signal: (request): ReturnType<DataPlaneVerbHandlers["signal"]> => {
        seen.push(request);
        return Promise.resolve({ ok: true, reply: reply as { signalled: boolean } });
      },
    },
  };
}

// Kills: parsing signal arguments loosely, dropping the target or signal name, or replying unchecked.
test("signal hands the validated target and signal name to its handler", async () => {
  const { seen, handlers } = recording();
  const args = { execId: "invocation-a", sig: "SIGINT" };
  const result = await exchange({
    command: "signal",
    chunks: [encode(line("signal", args))],
    handlers,
  });
  expect(result).toMatchObject({ sshExit: 0, stderr: "" });
  expect(result.stdout).toBe('{"signalled":true}\n');
  expect(seen).toEqual([{ execId: "invocation-a", sig: "SIGINT" }]);
  expect(result.calls).toContain("handle signal");
});

// Kills: holding exclusive or ready workspace access for signal, or recording its target as a fresh exec ID.
test("signal reaches a busy, unready lease and never consumes the target exec ID", async () => {
  const { seen, handlers } = recording({ signalled: false });
  const execIds = new Map([[lease.id, new Set(["invocation-a"])]]);
  const result = await exchange({
    command: "signal",
    chunks: [encode(line("signal", { execId: "invocation-a", sig: "SIGKILL" }))],
    handlers,
    busy: true,
    ready: false,
    execIds,
  });
  expect(result).toMatchObject({ sshExit: 0, stdout: '{"signalled":false}\n' });
  expect(result.calls).toContain("begin false false");
  expect(seen).toHaveLength(1);
  expect(execIds.get(lease.id)).toEqual(new Set(["invocation-a"]));
});

// Kills: accepting a signal outside the allowlist, a malformed target, or extra arguments.
test.each([
  { execId: "invocation-a", sig: "SIGHUP" },
  { execId: "invocation-a", sig: "INT" },
  { execId: "invocation-a", sig: 2 },
  { execId: "bad id", sig: "SIGINT" },
  { execId: "", sig: "SIGINT" },
  { execId: "invocation-a" },
  { execId: "invocation-a", sig: "SIGINT", pgid: 1 },
])("signal rejects %p before any handler runs", async (args) => {
  const { seen, handlers } = recording();
  const result = await exchange({
    command: "signal",
    chunks: [encode(line("signal", args))],
    handlers,
  });
  expect(codeOf(result)).toBe("reject");
  expect(seen).toEqual([]);
});

// Kills: serving signal for a lease whose runtime has not opted in to exact delivery.
test("signal is unimplemented unless the lease implements it", async () => {
  const { seen, handlers } = recording();
  const record = {
    ...lease,
    implementedVerbs: lease.implementedVerbs.filter((v) => v !== "signal"),
  };
  const result = await exchange({
    command: "signal",
    chunks: [encode(line("signal", { execId: "invocation-a", sig: "SIGTERM" }))],
    handlers,
    record,
  });
  expect(codeOf(result)).toBe("unavailable");
  expect(result.stderr).toContain("Verb not implemented");
  expect(seen).toEqual([]);
});

// Kills: passing a handler reply that breaks the response schema through to the client.
test("a malformed signal reply is an operation failure", async () => {
  const { handlers } = recording({ signalled: "yes" });
  const result = await exchange({
    command: "signal",
    chunks: [encode(line("signal", { execId: "invocation-a", sig: "SIGINT" }))],
    handlers,
  });
  expect(result.stdout).toBe("");
  expect(result.sshExit).not.toBe(0);
});

// Kills: leaving signal out of discovery once it is signed, live and implemented.
test("discovery advertises an implemented signal verb", async () => {
  const result = await exchange({ command: "hello", chunks: [encode(line("hello"))] });
  const reply: unknown = JSON.parse(result.stdout);
  expect(reply).toMatchObject({ verbs: expect.arrayContaining(["signal"]) as unknown });
});
