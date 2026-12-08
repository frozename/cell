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
      const reason = row.stdout_or_stderr_line.slice("llamactl sandbox: DEFER ".length);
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
        reason: row.stdout_or_stderr_line.slice("llamactl sandbox: DEFER ".length),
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
