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
    const { marker: result, cacheHit } = contract.parseMarkers(row.text, row.rc ?? -1);
    expect(cacheHit).toBeUndefined();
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
    expect(contract.parseMarkers(line, 75).marker).toBeNull();
    expect(contract.parseMarkers(line, 124).marker).toBeNull();
  }
  expect(contract.parseMarkers("sandbox-exec: bun timed out after 300s", 0).marker).toBeNull();
  expect(contract.parseMarkers("llamactl sandbox: DEFER transport", 124).marker).toBeNull();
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
  expect(contract.parseMarkers("sandbox-exec: test timed out after 0s", 124).marker).toBeNull();
  expect(
    contract.parseMarkers("sandbox-exec: test timed out after 9007199254740992s", 124).marker,
  ).toBeNull();
});

// Kills: accepting a DEFER reason outside the closed schema, including injected lines.
test("validates DEFER reasons on formatting and parsing", () => {
  for (const reason of ["unknown", "transport\nextra", ""]) {
    expect(() => contract.formatDeferMarker(reason as contract.DeferReason)).toThrow();
  }
  expect(contract.parseMarkers("llamactl sandbox: DEFER unknown", 75).marker).toBeNull();
});

// Kills: accepting a noncanonical JSON escape for a timeout token.
test("rejects noncanonical timeout escapes", () => {
  expect(contract.parseMarkers("sandbox-exec: \\u0061 timed out after 1s", 124).marker).toBeNull();
});

// Kills: ending the token at a character that ends no line, so that a timeout line written for a
// command is not read as one.
test("reads back the timeout line of every command", () => {
  for (const char of ["\r", "\n", "\u2028", "\u2029", "\u0085", "\v", "\f", "\u0000", '"', "\\"]) {
    for (const name of [char, `a${char}b`, `${char}b`, `a${char}`]) {
      const line = contract.formatTimeoutMarker([name], 5);
      expect([...contract.outputLines(`${line}\n`)]).toEqual([line, ""]);
      expect({ name, marker: contract.parseMarkers(`${line}\n`, 124).marker }).toEqual({
        name,
        marker: { kind: "timeout" },
      });
    }
  }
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

// Kills: dropping trailing separators, the root path or a repeated separator from the basename rule.
test("names the last path component of the timeout command", () => {
  for (const [path, token] of [
    ["task", "task"],
    ["/workspace/task", "task"],
    ["/workspace/task///", "task"],
    ["//workspace//task", "task"],
    ["/", "/"],
    ["///", "/"],
    ["", ""],
  ] as const) {
    expect(contract.formatTimeoutMarker([path], 1)).toBe(
      `sandbox-exec: ${token} timed out after 1s`,
    );
  }
});

// Kills: finding the end of the last path component again from every separator before it.
test("builds the timeout marker in time linear in the command text", () => {
  const separators = "/".repeat(131_072);
  const started = performance.now();
  expect(contract.formatTimeoutMarker([`${separators}task`], 1)).toBe(
    "sandbox-exec: task timed out after 1s",
  );
  expect(contract.formatTimeoutMarker(["bun", `${separators}task${separators}`], 1)).toBe(
    "sandbox-exec: task timed out after 1s",
  );
  expect(performance.now() - started).toBeLessThan(1_000);
});

// Kills: an unbounded token, a bound below the longest file name, or bounding before the selection.
test("bounds the command text in the timeout marker to the longest file name", () => {
  const longest = "n".repeat(255);
  for (const name of [longest, `${longest}n`, longest.repeat(100)]) {
    for (const argv of [[`/workspace/${name}`], ["bun", `/workspace/${name}`]] as const) {
      const marker = contract.formatTimeoutMarker(argv, 1);
      expect(marker).toBe(`sandbox-exec: ${longest} timed out after 1s`);
      expect(contract.parseMarkers(marker, 124).marker).toEqual({ kind: "timeout" });
    }
  }
});

// Kills: bounding the encoded token, which can split an escape, or a cut the parser rejects.
test("parses a bounded timeout marker whose token needs escapes", () => {
  for (const [name, token] of [
    ["\u0080".repeat(256), "\\u0080".repeat(255)],
    ['"'.repeat(256), '\\"'.repeat(255)],
    [`${"n".repeat(254)}\u{1f600}`, `${"n".repeat(254)}\\ud83d`],
  ] as const) {
    const marker = contract.formatTimeoutMarker([name], 1);
    expect(marker).toBe(`sandbox-exec: ${token} timed out after 1s`);
    expect(contract.parseMarkers(marker, 124).marker).toEqual({ kind: "timeout" });
  }
});

// Kills: accepting trailing spaces after a timeout marker.
test("rejects trailing spaces after timeout markers", () => {
  expect(contract.parseMarkers("sandbox-exec: test timed out after 1s ", 124).marker).toBeNull();
});

// Kills: requiring a trailing LF on the final marker line.
test("recognizes markers on a final line without LF", () => {
  expect(contract.parseMarkers("output\nllamactl sandbox: DEFER transport", 75).marker).toEqual({
    kind: "defer",
    reason: "transport",
  });
  expect(
    contract.parseMarkers("output\nsandbox-exec: test timed out after 1s", 124).marker,
  ).toEqual({
    kind: "timeout",
  });
});

// Kills: returning the last same-kind marker rather than the first.
test("returns the first of multiple same-kind markers", () => {
  expect(
    contract.parseMarkers("llamactl sandbox: DEFER transport\nllamactl sandbox: DEFER ssh\n", 75)
      .marker,
  ).toEqual({ kind: "defer", reason: "transport" });
});

// Kills: gating cache-hit markers on the exit code, collapsing 0 into absence, or rejecting CRLF.
test("reads both cache-hit values independently of the exit code", () => {
  for (const rc of [0, 1, 75]) {
    expect(contract.parseMarkers("llamactl sandbox: CACHE_HIT 1\r\n", rc)).toEqual({
      marker: null,
      cacheHit: true,
    });
    expect(contract.parseMarkers("llamactl sandbox: CACHE_HIT 0", rc)).toEqual({
      marker: null,
      cacheHit: false,
    });
  }
});

// Kills: trimming cache-hit lines, searching inside a line, or accepting noncanonical values.
test("ignores cache-hit lines outside the exact column-zero grammar", () => {
  for (const line of [
    " llamactl sandbox: CACHE_HIT 1",
    "output llamactl sandbox: CACHE_HIT 1",
    "llamactl sandbox: CACHE_HIT 2",
    "llamactl sandbox: CACHE_HIT 01",
    "llamactl sandbox: CACHE_HIT 1 ",
    "llamactl sandbox: CACHE_HIT 1\r\r",
  ]) {
    expect(contract.parseMarkers(line, 0)).toEqual({ marker: null, cacheHit: undefined });
  }
});

// Kills: overwriting a first valid cache miss with a later hit.
test("returns the first valid cache-hit line", () => {
  expect(
    contract.parseMarkers(
      "llamactl sandbox: CACHE_HIT 2\nllamactl sandbox: CACHE_HIT 0\nllamactl sandbox: CACHE_HIT 1\n",
      0,
    ),
  ).toEqual({ marker: null, cacheHit: false });
});

// Kills: returning as soon as either marker is found or using cache evidence as the status marker.
test("reports cache evidence alongside a DEFER or timeout marker", () => {
  expect(
    contract.parseMarkers("llamactl sandbox: CACHE_HIT 1\nllamactl sandbox: DEFER ssh\n", 75),
  ).toEqual({ marker: { kind: "defer", reason: "ssh" }, cacheHit: true });
  expect(
    contract.parseMarkers(
      "sandbox-exec: bun timed out after 300s\nllamactl sandbox: CACHE_HIT 0\n",
      124,
    ),
  ).toEqual({ marker: { kind: "timeout" }, cacheHit: false });
});
