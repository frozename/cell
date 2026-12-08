import { expect, test } from "bun:test";
import { z } from "zod";

import * as contract from "../src/index.js";
import { readFixture } from "./fixture.js";

const fixtureSchema = z.object({
  rows: z.array(
    z.object({
      v1_new: z.boolean(),
      rc: z.number().nullable(),
      argv_class: z.string(),
      argv: z.tuple([z.string()], z.string()),
      stdout_or_stderr_line: z.string().nullable(),
      text: z.string(),
    }),
  ),
});

// Kills: choosing argv[1] for Bun built-ins or failing to choose it for external tools.
test("formats every fixture timeout marker", async () => {
  const fixture = fixtureSchema.parse(await readFixture());
  for (const row of fixture.rows) {
    if (row.v1_new && row.rc === 124 && row.stdout_or_stderr_line !== null) {
      const seconds = row.argv_class === "test" ? 300 : 600;
      expect(contract.formatTimeoutMarker(row.argv, seconds)).toBe(row.stdout_or_stderr_line);
    }
  }
  expect(contract.formatTimeoutMarker(["/bin/bun", "/bin/test"], 1)).toBe(
    "sandbox-exec: test timed out after 1s",
  );
  expect(contract.formatTimeoutMarker(['/bin/a\n"\u0080'], 2)).toBe(
    'sandbox-exec: a\\n\\"\\u0080 timed out after 2s',
  );
});

// Kills: omitting or changing the DEFER prefix or reason.
test("formats every fixture DEFER marker", async () => {
  const fixture = fixtureSchema.parse(await readFixture());
  for (const row of fixture.rows) {
    if (row.v1_new && row.rc === 75 && row.stdout_or_stderr_line !== null) {
      const reason = contract.DeferReasonSchema.parse(
        row.stdout_or_stderr_line.slice("llamactl sandbox: DEFER ".length),
      );
      expect(contract.formatDeferMarker(reason)).toBe(row.stdout_or_stderr_line);
    }
  }
});

// Kills: accepting markers without their matching exit code or at a nonzero column.
test("classifies fixture markers and rejects malformed lines", async () => {
  const fixture = fixtureSchema.parse(await readFixture());
  for (const row of fixture.rows) {
    const result = contract.parseMarkers(row.text, row.rc ?? -1);
    if (row.v1_new && row.rc === 75 && row.stdout_or_stderr_line !== null) {
      expect(result).toEqual({
        kind: "defer",
        reason: contract.DeferReasonSchema.parse(
          row.stdout_or_stderr_line.slice("llamactl sandbox: DEFER ".length),
        ),
      });
    } else if (row.v1_new && row.rc === 124) {
      expect(result).toEqual({ kind: "timeout" });
    } else {
      expect(result).toBeNull();
    }
  }
  for (const line of [
    " llamactl sandbox: DEFER transport",
    "llamactl sandbox: DEFER ",
    "llamactl sandbox: DEFER transport extra",
    " sandbox-exec: bun timed out after 300s",
    "sandbox-exec: bun timed out afterwards 300s",
    "sandbox-exec: bun timed out after 300s extra",
    "sandbox-exec: bun timed out after xs",
  ]) {
    expect(contract.parseMarkers(line, 75)).toBeNull();
    expect(contract.parseMarkers(line, 124)).toBeNull();
  }
  expect(contract.parseMarkers("sandbox-exec: bun timed out after 300s", 0)).toBeNull();
  expect(contract.parseMarkers("llamactl sandbox: DEFER transport", 124)).toBeNull();
});

// Kills: forwarding any reserved child prefix without the required leading space.
test("neutralizes only reserved prefixes at column zero", () => {
  for (const prefix of [
    "llamactl sandbox: ",
    "sandbox-exec: ",
    "testhost-run: ",
    "testhost-exec: ",
  ]) {
    expect(contract.neutralizeChildLine(`${prefix}text`)).toBe(` ${prefix}text`);
    expect(contract.neutralizeChildLine(` ${prefix}text`)).toBe(` ${prefix}text`);
  }
  expect(contract.neutralizeChildLine("ordinary output")).toBe("ordinary output");
});

// Kills: accepting invalid timeout durations or rejecting positive safe integer boundaries.
test("requires positive safe integer timeout seconds", () => {
  for (const seconds of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
    expect(() => contract.formatTimeoutMarker(["test"], seconds)).toThrow();
  }
  expect(contract.formatTimeoutMarker(["test"], Number.MAX_SAFE_INTEGER)).toBe(
    `sandbox-exec: test timed out after ${String(Number.MAX_SAFE_INTEGER)}s`,
  );
  expect(contract.parseMarkers("sandbox-exec: test timed out after 0s", 124)).toBeNull();
  expect(
    contract.parseMarkers("sandbox-exec: test timed out after 9007199254740992s", 124),
  ).toBeNull();
});

// Kills: accepting a DEFER reason outside the closed schema, including injected lines.
test("validates DEFER reasons on formatting and parsing", () => {
  for (const reason of ["unknown", "transport\nextra", ""]) {
    expect(() => contract.formatDeferMarker(reason as contract.DeferReason)).toThrow();
  }
  expect(contract.parseMarkers("llamactl sandbox: DEFER unknown", 75)).toBeNull();
});

// Kills: accepting a noncanonical JSON escape for a timeout token.
test("rejects noncanonical timeout escapes", () => {
  expect(contract.parseMarkers("sandbox-exec: \\u0061 timed out after 1s", 124)).toBeNull();
});

// Kills: treating bunx differently from bun when selecting the command token.
test("selects the bunx command token", () => {
  expect(contract.formatTimeoutMarker(["bunx", "tsc"], 1)).toBe(
    "sandbox-exec: tsc timed out after 1s",
  );
  expect(contract.formatTimeoutMarker(["bunx", "test"], 1)).toBe(
    "sandbox-exec: bunx timed out after 1s",
  );
});

// Kills: accepting trailing spaces after a timeout marker.
test("rejects trailing spaces after timeout markers", () => {
  expect(contract.parseMarkers("sandbox-exec: test timed out after 1s ", 124)).toBeNull();
});

// Kills: requiring a trailing LF on the final marker line.
test("recognizes markers on a final line without LF", () => {
  expect(contract.parseMarkers("output\nllamactl sandbox: DEFER transport", 75)).toEqual({
    kind: "defer",
    reason: "transport",
  });
  expect(contract.parseMarkers("output\nsandbox-exec: test timed out after 1s", 124)).toEqual({
    kind: "timeout",
  });
});

// Kills: returning the last same-kind marker rather than the first.
test("returns the first of multiple same-kind markers", () => {
  expect(
    contract.parseMarkers("llamactl sandbox: DEFER transport\nllamactl sandbox: DEFER ssh\n", 75),
  ).toEqual({ kind: "defer", reason: "transport" });
});
