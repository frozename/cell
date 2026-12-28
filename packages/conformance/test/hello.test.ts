import { checkHello, SUITE_CONTRACT } from "@cell/conformance";
import { CONTRACT_VERSION } from "@cell/contract";
import { expect, test } from "bun:test";

const hello =
  '{"protocol":3,"contract":"v1","flavour":"linux-container","toolchains":{"bun":[]},"root":"/","verbs":["hello","version"]}\n';
// Kills: accepting a hello without exactly one bounded, whitespace-free JSON line.
test("rejects malformed hello framing", () => {
  for (const text of [hello.trimEnd(), hello + "\n", " " + hello, hello.replace("\n", " \n")])
    expect(checkHello(text).length).toBeGreaterThan(0);
});

// Kills: omitting the hello byte cap, counting LF or measuring characters instead of bytes.
test("enforces the hello byte cap on an otherwise valid response", () => {
  const cap = 16777216;
  // The root and each version have limits of their own, so many versions fill the line.
  const count = Math.floor((cap - hello.length) / 259);
  const versions = Array.from({ length: count }, (_, index) =>
    `1.0.${String(index)}+`.padEnd(256, "a"),
  );
  const full = hello.replace('"bun":[]', `"bun":${JSON.stringify(versions)}`);
  const atCap = full.replace('"/"', '"/é' + "x".repeat(cap - full.length - 1) + '"');
  expect(new TextEncoder().encode(atCap).length).toBe(cap + 1);
  expect(checkHello(atCap)).toEqual([]);
  expect(checkHello(atCap.replace('"/é', '"/éx'))[0]?.detail ?? "").toContain(
    "Invalid hello framing",
  );
});
// Kills: serializing raw hello wire text before parsing it.
test("accepts a conforming raw hello", () => {
  expect(SUITE_CONTRACT).toBe(CONTRACT_VERSION);
  expect(checkHello(hello)).toEqual([]);
});
// Kills: accepting duplicate keys or malformed hello fields.
test("rejects malformed hello wire text", () => {
  for (const text of [
    hello.replace('"protocol":3', '"protocol":3,"protocol":3'),
    hello.replace('"bun":[]', '"bun":[],"bun":[]'),
    hello.replace('"contract":"v1",', ""),
    hello.replace('"contract":"v1"', '"contract":"bad"'),
    hello.replace('"protocol":3,', ""),
    hello.replace('"protocol":3', '"protocol":"3"'),
    hello.replace('"root":"/"', '"root":"relative"'),
    hello.replace('["hello","version"]', '["hello","hello"]'),
    hello.replace('"bun":[]', '"bun":["bad"]'),
    hello.replace('"bun":[]', '"bun":[],"extra":true'),
    hello.replace('"root":"/"', '"root":"/","extra":true'),
    hello.replace('["hello","version"]', '["unknown"]'),
  ])
    expect(checkHello(text).length).toBeGreaterThan(0);
});
// Kills: treating supported-format but unsupported versions as transport failures.
test("reports unsupported versions as contract mismatches", () => {
  for (const text of [
    hello.replace('"v1"', '"v2"'),
    hello.replace('"protocol":3', '"protocol":4'),
  ]) {
    expect(checkHello(text)[0]?.detail).toContain("ContractMismatch");
  }
});
