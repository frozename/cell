import { expect, test } from "bun:test";

import { encodeRcTrailer, parseRcTrailer } from "../src/index.js";

// Kills: using exponential notation, grouping digits, or rejecting the largest valid RC or RSS.
test("encodes and parses large trailer fields as plain decimal", () => {
  const result = { rc: 255, secs: 1e21, cpuS: 0, peakRssKiB: Number.MAX_SAFE_INTEGER };
  const line = "@@SANDBOX-RC 255 1000000000000000000000 0 9007199254740991@@\n";
  expect(encodeRcTrailer(result)).toBe(line);
  expect(parseRcTrailer(line)).toEqual(result);
});

// Kills: making the parser require the encoder's shortest representation of decimal fractions.
test("parses durations with trailing decimal zeros", () => {
  expect(parseRcTrailer("@@SANDBOX-RC 0 1.250 0.000 2048@@\n")).toEqual({
    rc: 0,
    secs: 1.25,
    cpuS: 0,
    peakRssKiB: 2048,
  });
});

// Kills: accepting a trailer without a final LF, with surrounding lines, or with an out-of-range RC.
test("parses exactly one LF-terminated trailer with a valid RC", () => {
  for (const line of [
    "@@SANDBOX-RC 0 0 0 0@@",
    "@@SANDBOX-RC 0 0 0 0@@\r\n",
    "@@SANDBOX-RC 0 0 0 0@@\n\n",
    "child\n@@SANDBOX-RC 0 0 0 0@@\n",
    "@@SANDBOX-RC 256 0 0 0@@\n",
  ]) {
    expect(parseRcTrailer(line)).toBeUndefined();
  }
});

// Kills: encoding a negative-zero duration as "-0", which the unsigned grammar then rejects.
test("encodes a negative-zero duration as plain zero that parses back", () => {
  const value = { rc: 0, secs: -0, cpuS: -0, peakRssKiB: 0 };
  const line = encodeRcTrailer(value);
  expect(line).toBe("@@SANDBOX-RC 0 0 0 0@@\n");
  expect(parseRcTrailer(line)).toEqual({ rc: 0, secs: 0, cpuS: 0, peakRssKiB: 0 });
});
