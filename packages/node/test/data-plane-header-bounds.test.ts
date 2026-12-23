import { decodeDataPlaneError, maxExecTokenLength } from "@cell/contract";
import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

import type { DataPlaneVerbHandlers } from "../src/index.js";

import { verifyExecToken } from "../src/credentials.js";
import { maxJsonDepth, uniqueJsonKeys } from "../src/data-plane/wire.js";
import {
  claims,
  encode,
  exchange,
  execArgs,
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
  for (const outerOnly of [false, true]) {
    expect(uniqueJsonKeys(nestedObjects(maxJsonDepth), outerOnly)).toBe(true);
    expect(uniqueJsonKeys(nestedObjects(maxJsonDepth + 1), outerOnly)).toBe(false);
    expect(uniqueJsonKeys(nestedArrays(maxJsonDepth), outerOnly)).toBe(true);
    expect(uniqueJsonKeys(nestedArrays(maxJsonDepth + 1), outerOnly)).toBe(false);
    expect(uniqueJsonKeys(`{"a":${nestedArrays(maxJsonDepth - 1)}}`, outerOnly)).toBe(true);
    expect(uniqueJsonKeys(`{"a":${nestedArrays(maxJsonDepth)}}`, outerOnly)).toBe(false);
    expect(uniqueJsonKeys(nestedObjects(100_000), outerOnly)).toBe(false);
  }
});

// Kills: moving the nesting bound off eight levels in either direction.
test("eight levels of nesting are accepted and nine are refused", () => {
  for (const outerOnly of [false, true]) {
    expect(uniqueJsonKeys(nestedObjects(8), outerOnly)).toBe(true);
    expect(uniqueJsonKeys(nestedObjects(9), outerOnly)).toBe(false);
    expect(uniqueJsonKeys(nestedArrays(8), outerOnly)).toBe(true);
    expect(uniqueJsonKeys(nestedArrays(9), outerOnly)).toBe(false);
  }
});

// Kills: recording string values as member names, so equal values or a value that matches a later name read as duplicates.
test("string values are not member names", () => {
  expect(uniqueJsonKeys('{"a":"x","b":"x"}', false)).toBe(true);
  expect(uniqueJsonKeys('{"a":"k","k":1}', false)).toBe(true);
  expect(uniqueJsonKeys('{"a":["k","k"],"k":{"b":"k","k":2}}', false)).toBe(true);
  expect(uniqueJsonKeys('{"a":"k","k":1,"k":2}', false)).toBe(false);
});

// Kills: checking depth only when closing scopes, which would let siblings reset the bound.
test("sibling structures each count from their own parent depth", () => {
  const wide = `[${[nestedArrays(maxJsonDepth - 1), nestedArrays(maxJsonDepth - 1)].join(",")}]`;
  expect(uniqueJsonKeys(wide, false)).toBe(true);
  expect(uniqueJsonKeys(`[${nestedArrays(maxJsonDepth)}]`, false)).toBe(false);
});

// Kills: dropping duplicate detection at any allowed depth or confining it to the outermost object.
test("duplicate names are detected at every allowed depth", () => {
  for (let depth = 1; depth <= maxJsonDepth; depth++) {
    expect(uniqueJsonKeys(nestedObjects(depth, '{"k":1,"k":2}'), false)).toBe(false);
    expect(uniqueJsonKeys(nestedObjects(depth, '{"k":1,"j":2}'), false)).toBe(true);
    expect(uniqueJsonKeys(nestedObjects(depth, '{"k":1,"\\u006b":2}'), false)).toBe(false);
  }
});

// Kills: forgetting the parent's names after a child object closes, or sharing names across scopes.
test("parent names survive child scopes and sibling scopes stay independent", () => {
  expect(uniqueJsonKeys('{"k":{"x":1},"k":2}', false)).toBe(false);
  expect(uniqueJsonKeys('{"k":[{"x":1}],"\\u006b":2}', false)).toBe(false);
  expect(uniqueJsonKeys('{"a":{"k":1},"b":{"k":1},"c":[{"k":1},{"k":2}]}', false)).toBe(true);
});

// Kills: scanning nested names for the outer-header pass, which must leave args to the stage-6 check.
test("the outer-header scan checks only the outermost names", () => {
  expect(uniqueJsonKeys('{"a":{"k":1,"k":2}}', true)).toBe(true);
  expect(uniqueJsonKeys('{"a":1,"a":2}', true)).toBe(false);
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
