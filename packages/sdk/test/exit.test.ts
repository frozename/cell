import { formatTimeoutMarker } from "@cell/contract";
import * as sdk from "@cell/sdk";
import { expect, test } from "bun:test";

import { argv, leased, recordOutput } from "./client-fixtures.js";

// Kills: omitting the exit interpreter from the SDK.
test("exports the exit interpreter", () => {
  expect(Reflect.get(sdk, "interpretExit")).toBeFunction();
});

// Kills: accepting a timeout candidate without an authoritative RC trailer.
test("rejects a trailerless timeout candidate", () => {
  expect(
    sdk.isNodeTimeout(124, "sandbox-exec: bun timed out after 300s\n", ["bun", "test"], 300),
  ).toEqual({ kind: "transport-error", reason: "invalid RC trailer" });
});

const markers = [
  [124, "sandbox-exec: x timed out after 5s\n"],
  [124, "testhost-exec: x timed out after 5s\n"],
  [75, "llamactl sandbox: DEFER ssh\n"],
  [75, "testhost-run: DEFER ssh\n"],
  [75, "testhost-run: heavy-job lock /x not acquired within 1s\n"],
] as const;

// Kills: the interpreter starting a line where the neutralizer does not, so that forwarded child
// text reads as a status line.
test("child output that runClient forwarded never reads as a status line", async () => {
  for (const [rc, marker] of markers) {
    for (const before of ["", "x\n", "\n\n", "x\r", "x\r\n", "x\u2028", "x\u2029", "x\v", "x\f"]) {
      const output = recordOutput();
      const deps = leased(
        {
          exec: () => Promise.resolve({ rc, timedOut: false, stdout: "", stderr: before + marker }),
        },
        output.sinks,
      );
      expect(await sdk.runClient(argv, deps)).toBe(rc);
      expect({ rc, before, verdict: sdk.interpretExit(rc, output.stderr(), "test") }).toEqual({
        rc,
        before,
        verdict: { ran: false, reason: rc === 75 ? "not_run" : "unexpected_exit:124" },
      });
    }
  }
});

// Kills: a legacy marker that no longer counts when its line ends in CRLF.
test("a legacy marker line may end in CRLF", () => {
  expect(sdk.interpretExit(124, "x\r\ntesthost-exec: bun timed out after 5s\r\n")).toEqual({
    ran: true,
    timedOut: true,
  });
  expect(sdk.interpretExit(75, "x\r\ntesthost-run: DEFER ssh\r\n")).toEqual({
    ran: false,
    reason: "defer:ssh",
  });
  expect(sdk.interpretExit(75, "testhost-run: DEFER \r\n")).toEqual({
    ran: false,
    reason: "not_run",
  });
});

// Kills: a reader that ends a marker line at a character that ends no line for the others.
test("characters that end no line are read as part of a marker line", () => {
  for (const char of ["\r", "\u2028", "\u2029"]) {
    const command = `a${char}b`;
    const line = formatTimeoutMarker([command], 5);
    const trailer = "@@SANDBOX-RC 124 0 0 0@@\n";
    expect(sdk.isNodeTimeout(124, `${line}\n${trailer}`, [command], 5)).toEqual({
      kind: "timeout",
    });
    for (const [rc, text, verdict] of [
      [124, line, { ran: true, timedOut: true }],
      [124, `testhost-exec: ${command} timed out after 5s`, { ran: true, timedOut: true }],
      [75, `testhost-run: DEFER ${command}`, { ran: false, reason: `defer:${command}` }],
      [
        75,
        `testhost-run: heavy-job lock /${command} not acquired within 1s`,
        { ran: false, reason: "lock_not_acquired" },
      ],
    ] as const)
      expect({ text, verdict: sdk.interpretExit(rc, `x\n${text}\ny\n`) }).toEqual({
        text,
        verdict,
      });
  }
});
