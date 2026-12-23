import { parseRcTrailer, type StreamResult } from "@cell/contract";
import { expect, test } from "bun:test";

import type { ExecTiming, ExecTimingSink } from "../src/data-plane/exec-timeline.js";
import type { DataPlaneVerbHandlers } from "../src/index.js";

import { encode, exchange, execArgs, lease, line, token } from "./data-plane-fixtures.js";

type ExecHandler = DataPlaneVerbHandlers["exec"];

const completed: StreamResult = { rc: 0, secs: 1.23, cpuS: 0.5, peakRssKiB: 2048, timedOut: false };

function timings(trailer: boolean): {
  sink: ExecTimingSink;
  clock: { ms: number };
  records: ExecTiming[];
} {
  const clock = { ms: 0 };
  const records: ExecTiming[] = [];
  return {
    clock,
    records,
    sink: {
      now: () => clock.ms,
      trailer,
      record: (timing): void => {
        records.push(timing);
      },
    },
  };
}

// A handler that spends a known time in each executor phase, as runStructuredExec reports them.
function phasedHandler(clock: { ms: number }, reply: StreamResult = completed): ExecHandler {
  return (_request, context) => {
    clock.ms += 2;
    context.phases?.enter("spawn");
    clock.ms += 30;
    context.phases?.enter("run");
    clock.ms += 1200;
    context.phases?.enter("collect");
    clock.ms += 4;
    return Promise.resolve({ ok: true, reply, outputLimited: false });
  };
}

function timedExchange(
  sink: ExecTimingSink | undefined,
  clock: { ms: number },
  handler: ExecHandler,
): ReturnType<typeof exchange> {
  return exchange({
    command: "exec",
    chunks: [encode(line("exec", execArgs))],
    ...(sink === undefined ? {} : { execTimings: sink }),
    onPull: (count) => {
      if (count === 1) clock.ms += 0.25;
    },
    begin: () => ({
      ok: true,
      signal: new AbortController().signal,
      finish: (): undefined => {
        clock.ms += 3.25;
        return undefined;
      },
    }),
    handlers: { exec: handler },
  });
}

// Kills: writing phase timings without the operator opting in, which breaks every older client.
test("without a timing sink the trailer keeps its four fields", async () => {
  const clock = { ms: 0 };
  const result = await timedExchange(undefined, clock, phasedHandler(clock));
  expect(result.stderr).toBe("@@SANDBOX-RC 0 1.23 0.5 2048@@\n");
  expect(result.sshExit).toBe(0);
});

// Kills: dropping a phase, attributing a phase's time to its neighbour, timing only the
// executor, or letting the trailer phases drift from the measured wall time.
test("the trailer and the record carry every phase, and the phases sum to the wall time", async () => {
  const { sink, clock, records } = timings(true);
  const started = clock.ms;
  const result = await timedExchange(sink, clock, phasedHandler(clock));
  const wallMs = clock.ms - started;
  expect(wallMs).toBe(1239.5);
  expect(result.sshExit).toBe(0);
  expect(result.stderr).toBe(
    "@@SANDBOX-RC 0 1.23 0.5 2048 request=0,admit=0.002,spawn=0.03,run=1.2,collect=0.004,finish=0.003@@\n",
  );
  const phasesMs = { request: 0.25, admit: 2, spawn: 30, run: 1200, collect: 4, finish: 3.25 };
  expect(records).toEqual([{ leaseId: lease.id, outcome: "exit", wallMs, phasesMs }]);
  const sum = Object.values(phasesMs).reduce((total, ms) => total + ms, 0);
  expect(sum).toBe(wallMs);
  // The stated tolerance: rounding to the millisecond moves each listed phase by at most 0.5 ms.
  const phases = Object.values(parseRcTrailer(result.stderr)?.phases ?? {});
  const wireSum = phases.reduce((total, seconds) => total + seconds, 0);
  expect(phases).toHaveLength(6);
  expect(Math.abs(wireSum * 1000 - wallMs)).toBeLessThanOrEqual(0.5 * phases.length);
});

// Kills: tying the record to the trailer option, so local mode loses its log and snapshot input.
test("local timings record the exec and leave the trailer bytes unchanged", async () => {
  const { sink, clock, records } = timings(false);
  const result = await timedExchange(sink, clock, phasedHandler(clock));
  expect(result.stderr).toBe("@@SANDBOX-RC 0 1.23 0.5 2048@@\n");
  expect(records.map(({ outcome, wallMs }) => ({ outcome, wallMs }))).toEqual([
    { outcome: "exit", wallMs: 1239.5 },
  ]);
});

// Kills: classifying a node timeout as a plain exit.
test("a node timeout records the timeout outcome and keeps the timeout line first", async () => {
  const { sink, clock, records } = timings(true);
  const timedOut = { ...completed, rc: 124, timedOut: true };
  const result = await timedExchange(sink, clock, phasedHandler(clock, timedOut));
  expect(result.sshExit).toBe(124);
  expect(result.stderr).toStartWith("sandbox-exec: check timed out after 1s\n@@SANDBOX-RC 124 ");
  expect(result.stderr).toEndWith(
    " request=0,admit=0.002,spawn=0.03,run=1.2,collect=0.004,finish=0.003@@\n",
  );
  expect(records.map(({ outcome }) => outcome)).toEqual(["timeout"]);
});

// Kills: adding timings to the ERR line, or recording phases a refused exec never entered.
test("a refused exec keeps its ERR line and records only the phases it passed", async () => {
  const { sink, clock, records } = timings(true);
  const result = await timedExchange(sink, clock, () => {
    clock.ms += 2;
    return Promise.resolve({
      ok: false,
      error: { code: "reject", sshExit: 65, message: "Environment not allowed" },
      outputLimited: false,
    });
  });
  expect(result.stderr).toBe("@@SANDBOX-ERR reject Environment not allowed@@\n");
  expect(result.sshExit).toBe(65);
  expect(records).toEqual([
    {
      leaseId: lease.id,
      outcome: "error",
      wallMs: 5.5,
      phasesMs: { request: 0.25, admit: 2, finish: 3.25 },
    },
  ]);
});

// Kills: recording requests that are not execs, or execs whose lease was never identified.
test("only an exec authorized for a lease produces a record", async () => {
  const { sink, records } = timings(true);
  await exchange({
    command: "sync-plan",
    chunks: [encode(line("sync-plan", { manifest: [] }))],
    execTimings: sink,
  });
  const forged = await exchange({
    command: "exec",
    chunks: [encode(line("exec", execArgs, token({ node: "other-node" })))],
    execTimings: sink,
  });
  expect(forged.sshExit).toBe(65);
  expect(records).toEqual([]);
});

// Kills: letting a failing or regressing clock, or a failing record sink, change the reply, or
// recording an exec whose clock could not be trusted.
test("an untrustworthy clock or a failing sink loses the timings, never the reply", async () => {
  const clock = { ms: 0 };
  const records: ExecTiming[] = [];
  const record = (timing: ExecTiming): void => {
    records.push(timing);
  };
  const backwards = [5, 4, 6, 7, 8, 9, 10].values();
  const untrusted: ExecTimingSink[] = [
    {
      now: (): number => {
        throw new Error("clock failed");
      },
      trailer: true,
      record,
    },
    { now: () => backwards.next().value ?? 10, trailer: true, record },
    { now: () => Number.NaN, trailer: true, record },
  ];
  for (const sink of untrusted) {
    const result = await timedExchange(sink, clock, phasedHandler(clock));
    expect(result.stderr).toBe("@@SANDBOX-RC 0 1.23 0.5 2048@@\n");
  }
  expect(records).toEqual([]);
  const throwing: ExecTimingSink = {
    now: () => clock.ms,
    trailer: true,
    record: () => {
      throw new Error("sink failed");
    },
  };
  const result = await timedExchange(throwing, clock, phasedHandler(clock));
  expect(result.stderr).toEndWith(",finish=0.003@@\n");
  expect(result.sshExit).toBe(0);
});
