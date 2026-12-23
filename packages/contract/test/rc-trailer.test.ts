import { expect, test } from "bun:test";

import { encodeRcTrailer, EXEC_PHASES, parseRcTrailer } from "../src/index.js";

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

// Kills: emitting a phase field when no timing was recorded, or ordering phases by insertion.
test("appends phase timings in contract order and only when present", () => {
  const status = { rc: 0, secs: 1.25, cpuS: 0.5, peakRssKiB: 2048 };
  expect(encodeRcTrailer({ ...status, phases: {} })).toBe("@@SANDBOX-RC 0 1.25 0.5 2048@@\n");
  const line = encodeRcTrailer({
    ...status,
    phases: { finish: 0, run: 1.2, request: 0.0004, spawn: 0.05, collect: 0.0016 },
  });
  expect(line).toBe(
    "@@SANDBOX-RC 0 1.25 0.5 2048 request=0,spawn=0.05,run=1.2,collect=0.002,finish=0@@\n",
  );
  expect(parseRcTrailer(line)).toEqual({
    ...status,
    phases: { request: 0, spawn: 0.05, run: 1.2, collect: 0.002, finish: 0 },
  });
});

// Kills: a phase list parser that accepts any order, repeats, unknown names or loose numbers.
test("parses only a canonical phase list", () => {
  expect(parseRcTrailer("@@SANDBOX-RC 0 0 0 0 admit=0.001,run=1.000@@\n")).toEqual({
    rc: 0,
    secs: 0,
    cpuS: 0,
    peakRssKiB: 0,
    phases: { admit: 0.001, run: 1 },
  });
  expect(EXEC_PHASES).toEqual(["request", "admit", "spawn", "run", "collect", "finish"]);
  for (const phases of [
    "",
    "run=0,spawn=0",
    "run=0,run=0",
    "other=0",
    "run",
    "run=",
    "run=0=0",
    "run=0,",
    ",run=0",
    "run=1.2345",
    "run=01",
    "run=-1",
    "Run=0",
    "run=0 spawn=0",
  ]) {
    expect({ phases, parsed: parseRcTrailer(`@@SANDBOX-RC 0 0 0 0 ${phases}@@\n`) }).toEqual({
      phases,
      parsed: undefined,
    });
  }
});
