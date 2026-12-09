import {
  acquire,
  ContractMismatchError,
  decodeWireJson,
  isNodeTimeout,
  mapCliClass,
  parseHello,
  parseOffer,
} from "@cell/sdk";
import { expect, test } from "bun:test";

function framedHello(text: string): ReturnType<typeof parseHello> {
  return parseHello(text + "\n");
}

// Kills: decoding a version-mismatched response strictly before identifying contract drift.
test("reports contract drift before schema errors", () => {
  expect(() => framedHello(JSON.stringify({ contract: "v2", protocol: 3, extra: true }))).toThrow(
    ContractMismatchError,
  );
  expect(() => parseOffer(JSON.stringify({ contract: "v2", extra: true }))).toThrow(
    ContractMismatchError,
  );
});

// Kills: accepting an extra field after the version check.
test("strictly decodes hello after checking versions", () => {
  expect(() => framedHello(JSON.stringify({ contract: "v1", protocol: 3, extra: true }))).toThrow();
  expect(() => framedHello(JSON.stringify({ contract: "v1", protocol: 4 }))).toThrow();
});

// Kills: accepting a marker with different bytes, no terminating LF, or the wrong exit code.
test("checks node timeout bytes and exit code", () => {
  const argv: [string, ...string[]] = ["bun", "test"];
  const marker = "sandbox-exec: bun timed out after 300s\n";
  const trailer = "@@SANDBOX-RC 124 0 0 0@@\n";
  expect(isNodeTimeout(124, marker + trailer, argv, 300).kind).toBe("timeout");
  expect(isNodeTimeout(124, trailer, argv, 300).kind).toBe("not-timeout");
  for (const text of [
    marker,
    marker + "child\n" + trailer,
    marker + marker + trailer,
    marker.trimEnd() + trailer,
    "sandbox-exec: bad\n" + marker + trailer,
  ]) {
    expect(isNodeTimeout(124, text, argv, 300).kind).toBe("transport-error");
  }
});

// Kills: substituting incorrect class defaults or failing to clamp the timeout.
test("maps the fixed CLI class fields", () => {
  expect(mapCliClass("test")).toEqual({
    kind: "check",
    class: "check-m",
    ttlS: 900,
    priority: 3 as const,
    preemptible: true,
    waitMs: 5000,
    timeoutS: 300,
  });
  expect(mapCliClass("build", 700, 500)).toEqual({
    kind: "build",
    class: "build-m",
    ttlS: 1800,
    priority: 2,
    preemptible: true,
    waitMs: 5000,
    timeoutS: 500,
  });
  expect(mapCliClass("lint").timeoutS).toBe(600);
  expect(mapCliClass("typecheck").timeoutS).toBe(600);
  expect(() => mapCliClass("test", 0)).toThrow();
});

// Kills: treating a well-formed unsupported protocol as malformed transport.
test("reports unsupported protocol as contract mismatch", () => {
  expect(() => framedHello(JSON.stringify({ contract: "v1", protocol: 4 }))).toThrow(
    ContractMismatchError,
  );
});

// Kills: accepting duplicate keys, including escaped and nested keys.
test("rejects duplicate JSON keys at the wire boundary", () => {
  expect(() => decodeWireJson('{"a":{"b":1,"\\u0062":2}}')).toThrow();
  expect(decodeWireJson('{"a":1,"nested":{"a":2}}')).toEqual({ a: 1, nested: { a: 2 } });
});

// Kills: decoding transport responses with ordinary JSON parsing that accepts duplicate keys.
test("rejects duplicate keys in the transport response", async () => {
  const transport = {
    request: (): Promise<string> =>
      Promise.resolve('{"ok":false,"ok":false,"reason":"PoolExhausted","detail":"busy"}'),
  };
  const request = {
    client: "client",
    kind: "check" as const,
    class: "check-m",
    tag: "",
    ttlS: 900,
    priority: 3 as const,
    preemptible: true,
    requirements: {},
    waitMs: 5000,
  };
  let rejected = false;
  try {
    await acquire(transport, request);
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
});

// Kills: losing protocol mismatch version details or treating malformed versions as mismatch.
test("preserves protocol mismatch details", () => {
  try {
    framedHello(JSON.stringify({ contract: "v1", protocol: 4 }));
    throw new Error("Expected mismatch");
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(ContractMismatchError);
    if (error instanceof ContractMismatchError) {
      expect(error.expected).toBe(3);
      expect(error.received).toBe(4);
    }
  }
  expect(() => framedHello(JSON.stringify({ contract: "v2", protocol: null }))).toThrow(TypeError);
});

// Kills: accepting duplicate version fields in discovery responses.
test("rejects duplicate discovery version fields", () => {
  expect(() => framedHello('{"contract":"v1","contract":"v1","protocol":3}')).toThrow();
  expect(() => parseOffer('{"contract":"v1","contract":"v1"}')).toThrow();
});
