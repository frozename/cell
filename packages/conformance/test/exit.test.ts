import { type CandidateAdapter, checkExitTable } from "@cell/conformance";
import { encodeRcTrailer, EXIT_TABLE, parseRcTrailer } from "@cell/contract";
import { interpretExit, interpretRunner, isNodeTimeout } from "@cell/sdk";
import { expect, test } from "bun:test";

const reference: CandidateAdapter = {
  interpret: interpretExit,
  runner: interpretRunner,
  nodeTimeout: isNodeTimeout,
};

// Kills: allowing only the original four successful timeout frames.
test("detects an exact-frame-only adapter", () => {
  const marker = "sandbox-exec: bun timed out after 300s\n";
  const trailer = "@@SANDBOX-RC 124 0 0 0@@\n";
  const limit = "@@SANDBOX-OUTPUT-LIMIT@@\n";
  const exactFrames = new Set([
    marker + trailer,
    trailer,
    limit + marker + trailer,
    limit + trailer,
  ]);
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      exactFrames.has(stderr)
        ? isNodeTimeout(rc, stderr, argv, seconds)
        : { kind: "transport-error", reason: "unrecognized frame" },
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toEqual([
    "line-text.cr.node-timeout",
    "line-text.line-separator.node-timeout",
    "line-text.paragraph-separator.node-timeout",
    "timeout.child-before-limit",
    "timeout.child-before-timeout",
    "timeout.limit-rc-zero",
    "timeout.phases-rc-zero",
    "timeout.phases-timeout",
    "timeout.escaped-timeout",
    "timeout.escaped-protocol",
  ]);
});

// Drops everything after the four resource fields of the final line, whatever it holds.
function withoutPhaseField(stderr: string): string {
  const lines = stderr.split("\n");
  const fields = (lines.at(-2) ?? "").split(" ");
  if (fields.length <= 5) return stderr;
  lines[lines.length - 2] = `${fields.slice(0, 5).join(" ")}@@`;
  return lines.join("\n");
}

// Kills: a client parser that still requires exactly five trailer fields, or one that accepts
// any sixth field instead of the canonical phase list.
test("detects adapters that reject phase timings or accept a loose phase field", () => {
  const strict: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      (stderr.split("\n").at(-2) ?? "").split(" ").length === 5
        ? isNodeTimeout(rc, stderr, argv, seconds)
        : { kind: "transport-error", reason: "five fields only" },
  };
  expect(checkExitTable(strict).map(({ check }) => check)).toEqual([
    "timeout.phases-rc-zero",
    "timeout.phases-timeout",
  ]);
  const loose: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      isNodeTimeout(rc, withoutPhaseField(stderr), argv, seconds),
  };
  expect(checkExitTable(loose).map(({ check }) => check)).toEqual([
    "timeout.phases-empty",
    "timeout.phases-order",
    "timeout.phases-duplicate",
    "timeout.phases-unknown",
    "timeout.phases-overprecision",
    "timeout.phases-extra-field",
  ]);
});

// Kills: rejecting the output-limit line when ordinary child stderr precedes it.
test("detects an adapter rejecting child output before the output limit", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      stderr.startsWith("child\n@@SANDBOX-OUTPUT-LIMIT@@\n")
        ? { kind: "transport-error", reason: "rejected" }
        : isNodeTimeout(rc, stderr, argv, seconds),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toEqual([
    "timeout.child-before-limit",
  ]);
});

// Kills: treating leading zeros in trailer uint fields as canonical.
test("detects an adapter accepting noncanonical trailer integers", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      isNodeTimeout(rc, stderr.replaceAll(/ 0+(?=[0-9])/g, " "), argv, seconds),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("timeout.leading-zero-rc");
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("timeout.leading-zero-rss");
});

// Kills: rejecting the output-limit metadata line or skipping no-marker trailer validation.
test("detects broken output-limit and trailer handling", () => {
  const rejectLimit: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      stderr.includes("@@SANDBOX-OUTPUT-LIMIT@@")
        ? { kind: "transport-error", reason: "rejected" }
        : isNodeTimeout(rc, stderr, argv, seconds),
  };
  const skipTrailer: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      !stderr.includes("sandbox-exec: ")
        ? { kind: "not-timeout" }
        : isNodeTimeout(rc, stderr, argv, seconds),
  };
  expect(checkExitTable(rejectLimit).length).toBeGreaterThan(0);
  expect(checkExitTable(skipTrailer).length).toBeGreaterThan(0);
});

// Kills: omitting or misinterpreting any exit-table row or valid timeout marker.
test("replays every exit-table row against the reference", () => {
  expect(checkExitTable(reference)).toEqual([]);
});

const midLineChecks = ["timeout", "legacy-timeout", "defer", "legacy-defer", "legacy-lock"].flatMap(
  (marker) =>
    ["cr", "line-separator", "paragraph-separator"].map((place) => `line-start.${place}.${marker}`),
);

// Kills: dropping a line-start case, or a case for text within a line, for a character that ends a
// line elsewhere but not in the contract.
test("reports an adapter that starts a line after CR, U+2028 or U+2029", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    interpret: (rc, stderr, checkClass) =>
      interpretExit(rc, stderr.replaceAll(/[\r\u2028\u2029]/g, "\n"), checkClass),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toEqual([
    ...midLineChecks,
    "line-text.line-separator.timeout",
    "line-text.paragraph-separator.timeout",
  ]);
});

// Kills: dropping the LF cases, which would let an adapter read a marker on the first line only.
test("reports an adapter that finds a marker only at the start of the text", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    interpret: (rc, stderr, checkClass) =>
      interpretExit(rc, stderr.replace(/^output\n/, "output "), checkClass),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toEqual([
    "line-start.lf.timeout",
    "line-start.lf.legacy-timeout",
    "line-start.lf.defer",
    "line-start.lf.legacy-defer",
    "line-start.lf.legacy-lock",
  ]);
});

// Kills: changing the trailer bytes, dropping a resource field, or failing to decode a corpus exit code.
test("round-trips an RC trailer for every exit-table row", () => {
  for (const row of EXIT_TABLE) {
    const rc = row.rc ?? 0;
    const trailer = encodeRcTrailer({ rc, secs: 1.2346, cpuS: 0.5, peakRssKiB: 2048 });
    expect({ id: row.id, trailer, parsed: parseRcTrailer(trailer) }).toEqual({
      id: row.id,
      trailer: `@@SANDBOX-RC ${String(rc)} 1.235 0.5 2048@@\n`,
      parsed: { rc, secs: 1.235, cpuS: 0.5, peakRssKiB: 2048 },
    });
  }
});

// Kills: accepting the Bun crash code as a completed check.
test("reports a candidate that treats rc 133 as ran", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    interpret: (rc, stderr, checkClass) =>
      rc === 133 ? { ran: true, timedOut: false } : interpretExit(rc, stderr, checkClass),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("exit.bun-crash-133");
});

// Kills: treating rc 75 without a marker as a completed check.
test("reports a candidate that accepts bare rc 75", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    interpret: (rc, stderr, checkClass) =>
      rc === 75 && !stderr.includes("DEFER")
        ? { ran: true, timedOut: false }
        : interpretExit(rc, stderr, checkClass),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("exit.notrun-75-bare");
});

// Kills: ignoring command tokens when validating a timeout marker.
test("reports an argv-ignoring timeout adapter", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, _argv, seconds) =>
      isNodeTimeout(rc, stderr, ["bun", "test"], seconds),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("timeout.argv");
});

// Kills: allowing the timeout line's LF to be omitted.
test("reports an LF-insensitive timeout adapter", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      isNodeTimeout(rc, stderr.replace("s@@SANDBOX-RC", "s\n@@SANDBOX-RC"), argv, seconds),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("timeout.lf");
});

// Kills: omitting a timeout frame with bytes after the final RC trailer.
test("reports an adapter that ignores bytes after the RC trailer", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) => {
      const trailer = /(?:^|\n)@@SANDBOX-RC [^\n]*@@\n/.exec(stderr);
      const frame = trailer === null ? stderr : stderr.slice(0, trailer.index + trailer[0].length);
      return isNodeTimeout(rc, frame, argv, seconds);
    },
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toEqual(["timeout.trailing-bytes"]);
});

// Kills: omitting a timeout frame with a zero-padded timeout value.
test("reports an adapter that normalizes zero-padded timeout values", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      isNodeTimeout(rc, stderr.replace(/( timed out after )0+(?=\d)/, "$1"), argv, seconds),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toEqual([
    "timeout.zero-padded-value",
  ]);
});

// Kills: accepting a valid timeout marker when the SSH exit code is not 124.
test("reports an adapter that ignores the SSH exit code", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr, argv, seconds) =>
      rc === 0 && stderr.includes("timed out")
        ? { kind: "timeout" }
        : isNodeTimeout(rc, stderr, argv, seconds),
  };
  expect(checkExitTable(candidate).map(({ check }) => check)).toContain("timeout.non-124");
});

// Kills: exporting a mutable exit table or mutable nested verdicts.
test("freezes the exported exit table deeply", () => {
  expect(Object.isFrozen(EXIT_TABLE)).toBe(true);
  expect(Object.isFrozen(EXIT_TABLE[0])).toBe(true);
  expect(Object.isFrozen(EXIT_TABLE[0]?.penumbra_verdict)).toBe(true);
  expect(Object.isFrozen(EXIT_TABLE[0]?.argv)).toBe(true);
  expect(Reflect.set(EXIT_TABLE[0]?.argv ?? [], "0", "changed")).toBe(false);
  expect(() => Reflect.set(EXIT_TABLE, "0", null)).not.toThrow();
  expect(Reflect.set(EXIT_TABLE, "0", null)).toBe(false);
});
