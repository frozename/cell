import type { JsonFinding } from "@cell/contract/untrusted";

import { decodeDataPlaneError, maxExecTokenLength } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { verifyExecToken } from "../src/credentials.js";
import { maxJsonDepth } from "../src/untrusted-json.js";
import {
  claims,
  encode,
  exchange,
  execArgs,
  jsonFinding,
  key,
  lease,
  line,
  token,
} from "./data-plane-fixtures.js";

type Result = Awaited<ReturnType<typeof exchange>>;

function nestedObjects(depth: number, innermost = "{}"): string {
  return '{"a":'.repeat(depth - 1) + innermost + "}".repeat(depth - 1);
}

function nestedArrays(depth: number): string {
  return "[".repeat(depth) + "]".repeat(depth);
}

function scan(json: string): JsonFinding {
  return jsonFinding(encode(json), { values: 1_000_000, depth: maxJsonDepth });
}

function expectHeaderRefusal(result: Result): void {
  expect(decodeDataPlaneError(result.stderr, result.sshExit)?.code).toBe("reject");
  expect(result.stderr).toContain("Invalid request header");
  expect(result.stdout).toBe("");
  expect(result.calls).toEqual([]);
}

function paddedToken(bytes: number): string {
  const json = JSON.stringify(claims);
  const payload = Buffer.from(json + " ".repeat(bytes - json.length)).toString("base64url");
  const tag = createHmac("sha256", key).update(payload, "ascii").digest("base64url");
  return `${payload}.${tag}`;
}

const tooLong = paddedToken(Math.ceil((maxExecTokenLength * 3) / 4));
const binding = { ...lease, authenticatedClient: claims.client, maintenanceGranted: false };

function verify(execToken: string): ReturnType<typeof verifyExecToken> {
  return verifyExecToken({
    token: execToken,
    key,
    verb: "hello",
    now: 1000,
    leaseBinding: binding,
  });
}

// Kills: removing the depth bound or counting only objects, not arrays.
test("nesting beyond the depth bound is refused for objects, arrays and mixes", () => {
  expect(scan(nestedObjects(maxJsonDepth))).toBe("unique");
  expect(scan(nestedObjects(maxJsonDepth + 1))).toBe("refused");
  expect(scan(nestedArrays(maxJsonDepth))).toBe("unique");
  expect(scan(nestedArrays(maxJsonDepth + 1))).toBe("refused");
  expect(scan(`{"a":${nestedArrays(maxJsonDepth - 1)}}`)).toBe("unique");
  expect(scan(`{"a":${nestedArrays(maxJsonDepth)}}`)).toBe("refused");
  expect(scan(nestedObjects(100_000))).toBe("refused");
});

// Kills: moving the nesting bound off eight levels in either direction.
test("eight levels of nesting are accepted and nine are refused", () => {
  expect(scan(nestedObjects(8))).toBe("unique");
  expect(scan(nestedObjects(9))).toBe("refused");
  expect(scan(nestedArrays(8))).toBe("unique");
  expect(scan(nestedArrays(9))).toBe("refused");
});

// Kills: recording string values as member names, so equal values or a value that matches a later name read as duplicates.
test("string values are not member names", () => {
  expect(scan('{"a":"x","b":"x"}')).toBe("unique");
  expect(scan('{"a":"k","k":1}')).toBe("unique");
  expect(scan('{"a":["k","k"],"k":{"b":"k","k":2}}')).toBe("unique");
  expect(scan('["k","k",{"k":["k","k"]},"k"]')).toBe("unique");
  expect(scan('{"a":"k","k":1,"k":2}')).toBe("refused");
});

// Kills: reading the contents of a string or a name as structure.
test("brackets inside strings and names open and close nothing", () => {
  expect(scan(`{"${"[".repeat(9)}":"${"{".repeat(9)}"}`)).toBe("unique");
  expect(scan('{"a":"}","a":0}')).toBe("refused");
  expect(scan('{"a":{"}":0,"b":"]","b":0}}')).toBe("repeatedName");
});

// Kills: checking depth only when closing scopes, which would let siblings reset the bound.
test("sibling structures each count from their own parent depth", () => {
  const wide = `[${[nestedArrays(maxJsonDepth - 1), nestedArrays(maxJsonDepth - 1)].join(",")}]`;
  expect(scan(wide)).toBe("unique");
  expect(scan(`[${nestedArrays(maxJsonDepth)}]`)).toBe("refused");
});

// Kills: dropping duplicate detection at any allowed depth, or giving a nested repeat the finding of an outer one.
test("duplicate names are detected at every allowed depth", () => {
  for (let depth = 1; depth <= maxJsonDepth; depth++) {
    const repeated = depth === 1 ? "refused" : "repeatedName";
    expect(scan(nestedObjects(depth, '{"k":1,"k":2}'))).toBe(repeated);
    expect(scan(nestedObjects(depth, '{"k":1,"j":2}'))).toBe("unique");
    expect(scan(nestedObjects(depth, '{"k":1,"\\u006b":2}'))).toBe(repeated);
  }
});

// Kills: forgetting the parent's names after a child object closes, or sharing names across scopes.
test("parent names survive child scopes and sibling scopes stay independent", () => {
  expect(scan('{"k":{"x":1},"k":2}')).toBe("refused");
  expect(scan('{"k":[{"x":1}],"\\u006b":2}')).toBe("refused");
  expect(scan('{"a":{"k":1},"b":{"k":1},"c":[{"k":1},{"k":2}]}')).toBe("unique");
  expect(scan('{"a":{"k":{"k":1},"k":2}}')).toBe("repeatedName");
});

// Kills: ending the scan at a nested repeat, which would hide an outer one or a passed bound.
test("a nested repeat does not hide what refuses the text", () => {
  expect(scan('{"a":{"k":1,"k":2},"b":0}')).toBe("repeatedName");
  expect(scan('{"a":{"k":1,"k":2},"a":0}')).toBe("refused");
  expect(scan(`[{"k":1,"k":2},${nestedArrays(maxJsonDepth)}]`)).toBe("refused");
});

// Kills: parsing, authorizing or allocating per level for a deeply nested header, or leaving the node unserviceable.
test("a deeply nested header is refused as a malformed header and the node keeps serving", async () => {
  for (const args of [nestedObjects(100_000), nestedArrays(100_000), nestedObjects(maxJsonDepth)]) {
    const header = line("hello", {}, token()).replace('"args":{}', `"args":${args}`);
    const result = await exchange({ command: "hello", chunks: [encode(header)] });
    expectHeaderRefusal(result);
  }
  const served = await exchange({ command: "hello", chunks: [encode(line("hello"))] });
  expect(served.sshExit).toBe(0);
});

// Kills: rejecting nested arguments that fit the schema, or applying the bound to the wrong base depth.
test("legitimate nested arguments still parse and reach the handler", async () => {
  const entry = { type: "directory", path: "src", size: 0, mtime: 0, mode: 0o755 };
  const seen: unknown[] = [];
  const handlers: Partial<DataPlaneVerbHandlers> = {
    structured(request) {
      seen.push(request.args);
      return Promise.resolve({ ok: true, reply: { planId: "plan", need: [], remove: [] } });
    },
    exec(request) {
      seen.push(request.args);
      return Promise.resolve({
        ok: true,
        reply: { rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0, timedOut: false },
        outputLimited: false,
      });
    },
  };
  const plan = await exchange({
    command: "sync-plan",
    chunks: [encode(line("sync-plan", { manifest: [entry] }))],
    handlers,
  });
  const run = await exchange({
    command: "exec",
    chunks: [encode(line("exec", { ...execArgs, env: { MODE: "test" } }))],
    handlers,
  });
  expect([plan.sshExit, run.sshExit]).toEqual([0, 0]);
  expect(seen).toHaveLength(2);
});

// Kills: leaving duplicate-name refusal out of the argument stage once depth is bounded.
test("a duplicate name inside nested arguments is still refused", async () => {
  const duplicate = line("exec", { ...execArgs, env: { MODE: "a" } }).replace(
    '"MODE":"a"',
    '"MODE":"a","M\\u004fDE":"b"',
  );
  const result = await exchange({ command: "exec", chunks: [encode(duplicate)] });
  expect(decodeDataPlaneError(result.stderr, result.sshExit)?.code).toBe("reject");
  expect(result.stderr).toContain("Invalid request arguments or body");
  expect(result.calls.some((call) => call.startsWith("handle "))).toBe(false);
});

// Kills: leaving the token unbounded in the header schema so authorization runs over arbitrary-length text.
test("an over-long exec token is refused as a malformed header before any lookup", async () => {
  expect(tooLong.length).toBeGreaterThan(maxExecTokenLength);
  expectHeaderRefusal(
    await exchange({ command: "hello", chunks: [encode(line("hello", {}, tooLong))] }),
  );
  const served = await exchange({ command: "hello", chunks: [encode(line("hello"))] });
  expect(served.sshExit).toBe(0);
});

// Kills: dropping the length guard ahead of MAC verification, so a long token with a valid MAC authorizes.
test("verification refuses a long token whose MAC is valid and accepts the same claims within the bound", () => {
  const fits = paddedToken(1024);
  expect(fits.length).toBeLessThanOrEqual(maxExecTokenLength);
  expect(verify(fits)).toEqual({ ok: true, claims });
  expect(verify(tooLong)).toEqual({ ok: false, code: "lease_invalid", message: "Invalid lease" });
});

// Kills: tightening the node's token length guard to refuse a valid token of exactly the documented maximum.
test("verification accepts a valid token whose length equals the documented maximum", () => {
  const macLength = 43;
  const atBound = paddedToken(((maxExecTokenLength - macLength - 1) * 3) / 4);
  expect(atBound).toHaveLength(maxExecTokenLength);
  expect(verify(atBound)).toEqual({ ok: true, claims });
});
