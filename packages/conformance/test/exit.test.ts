import { type CandidateAdapter, checkExitTable, type ExitRow } from "@cell/conformance";
import { interpretExit, interpretRunner, isNodeTimeout } from "@cell/sdk";
import { expect, test } from "bun:test";

const fixture = JSON.parse(
  await Bun.file(
    new URL("../../contract/fixtures/sandbox-v1/exit-table.json", import.meta.url),
  ).text(),
) as { rows: ExitRow[] };
const reference: CandidateAdapter = {
  interpret: interpretExit,
  runner: interpretRunner,
  nodeTimeout: isNodeTimeout,
};

// Kills: omitting or misinterpreting any exit-table row or valid timeout marker.
test("replays every exit-table row against the reference", () => {
  expect(checkExitTable(reference, fixture.rows)).toEqual([]);
});

// Kills: accepting the Bun crash code as a completed check.
test("reports a candidate that treats rc 133 as ran", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    interpret: (rc, stderr, checkClass) =>
      rc === 133 ? { ran: true, timedOut: false } : interpretExit(rc, stderr, checkClass),
  };
  expect(checkExitTable(candidate, fixture.rows).map(({ check }) => check)).toContain(
    "exit.bun-crash-133",
  );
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
  expect(checkExitTable(candidate, fixture.rows).map(({ check }) => check)).toContain(
    "exit.notrun-75-bare",
  );
});

// Kills: accepting a timeout marker that does not match the requested command and timeout.
test("reports a candidate that accepts different timeout bytes", () => {
  const candidate: CandidateAdapter = {
    ...reference,
    nodeTimeout: (rc, stderr) => rc === 124 && stderr.startsWith("sandbox-exec:"),
  };
  expect(checkExitTable(candidate, fixture.rows).map(({ check }) => check)).toContain(
    "timeout.bytes",
  );
});
