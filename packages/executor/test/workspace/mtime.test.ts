import { paxMilliseconds } from "@cell/executor";
import { expect, test } from "bun:test";

// Kills: rounding a PAX timestamp through binary floating point.
test("truncates decimal PAX timestamps to milliseconds exactly", () => {
  expect(paxMilliseconds("1710000000.123999999")).toBe(1710000000123n);
  expect(paxMilliseconds("-0.0019")).toBe(-1n);
});

// Kills: accepting non-decimal PAX timestamp encodings.
test("rejects malformed timestamps", () => {
  expect(() => paxMilliseconds("1e3")).toThrow();
});
