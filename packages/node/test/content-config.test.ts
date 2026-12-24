import { expect, test } from "bun:test";

import {
  MAX_CONTENT_COLLECT_INTERVAL_S,
  resolveContentCollectIntervalS,
  resolveContentMaxBytes,
} from "../src/content-config.js";

// Kills: defaulting the cap or the schedule on, so an unconfigured node changes behaviour.
test("an unset cap and schedule stay off", () => {
  expect(resolveContentMaxBytes(undefined, {})).toBeUndefined();
  expect(resolveContentCollectIntervalS(undefined, {})).toBeUndefined();
});

// Kills: ignoring the registry variables, or letting them override an embedder's explicit value.
test("the registry supplies the cap and schedule unless the embedder passes them", () => {
  const source = { CELL_CONTENT_MAX_BYTES: "1024", CELL_CONTENT_COLLECT_INTERVAL_S: "60" };
  expect(resolveContentMaxBytes(undefined, source)).toBe(1024);
  expect(resolveContentCollectIntervalS(undefined, source)).toBe(60);
  expect(resolveContentMaxBytes(7, source)).toBe(7);
  expect(resolveContentCollectIntervalS(9, source)).toBe(9);
});

// Kills: accepting a zero, negative, fractional or non-numeric value as a cap or an interval.
test.each(["0", "-1", "1.5", "abc", " 5"])("the value %p is refused", (raw) => {
  expect(() => resolveContentMaxBytes(undefined, { CELL_CONTENT_MAX_BYTES: raw })).toThrow(
    "positive safe integer",
  );
  expect(() =>
    resolveContentCollectIntervalS(undefined, { CELL_CONTENT_COLLECT_INTERVAL_S: raw }),
  ).toThrow("positive safe integer");
});

// Kills: accepting an interval past what one timer can wait, which the runtime clamps to 1 ms, so
// the schedule would collect about once per millisecond instead of rarely.
test("an interval longer than one timer can wait is refused, and the longest one is kept", () => {
  expect(MAX_CONTENT_COLLECT_INTERVAL_S).toBe(2_147_483);
  expect(resolveContentCollectIntervalS(2_147_483, {})).toBe(2_147_483);
  expect(
    resolveContentCollectIntervalS(undefined, { CELL_CONTENT_COLLECT_INTERVAL_S: "2147483" }),
  ).toBe(2_147_483);
  expect(() => resolveContentCollectIntervalS(2_147_484, {})).toThrow("at most 2147483");
  expect(() =>
    resolveContentCollectIntervalS(undefined, { CELL_CONTENT_COLLECT_INTERVAL_S: "2592000" }),
  ).toThrow("at most 2147483");
});
