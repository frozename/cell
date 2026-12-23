import type { ExecPhase } from "@cell/contract";

import { type ExecOptions, runStructuredExec } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend, FakeClock } from "./fakes.js";

type Entered = [ExecPhase, number][];

function fixture(env: Readonly<Record<string, string>> = {}): {
  options: ExecOptions;
  unit: FakeBackend["unit"];
  clock: FakeClock;
  entered: Entered;
} {
  const unit = new FakeBackend().unit;
  const clock = new FakeClock();
  const entered: Entered = [];
  return {
    unit,
    clock,
    entered,
    options: {
      unit,
      kind: "check",
      clock,
      signal: new AbortController().signal,
      limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 10, outputMaxBytes: 1000 },
      args: {
        execId: "invocation",
        argv: ["bun", "test"],
        cwd: ".",
        env,
        timeoutS: 5,
        outputMaxBytes: 1000,
        stdin: null,
      },
      allowedEnv: new Set(["MODE"]),
      isCredentialValue: () => false,
      stdout: () => undefined,
      stderr: () => undefined,
      phases: {
        enter: (phase): void => {
          entered.push([phase, clock.now()]);
        },
      },
    },
  };
}

// Kills: entering a phase late or out of order, or entering run before the backend has returned
// the child.
test("enters spawn at the launch, run once the child runs and collect when it ends", async () => {
  const { options, unit, clock, entered } = fixture();
  unit.stallSpawn = true;
  const pending = runStructuredExec(options);
  await Bun.sleep(0);
  expect(entered).toEqual([["spawn", 0]]);
  clock.advance(5);
  unit.spawning.resolve(undefined);
  await Bun.sleep(0);
  expect(entered).toEqual([
    ["spawn", 0],
    ["run", 5],
  ]);
  clock.advance(120);
  unit.closePipes();
  unit.exit(0);
  expect(await pending).toMatchObject({ ok: true, result: { rc: 0, secs: 0.125 } });
  expect(entered).toEqual([
    ["spawn", 0],
    ["run", 5],
    ["collect", 125],
  ]);
});

// Kills: entering collect only on a child exit, so a timed-out exec reports its stop as run time.
test("enters collect when the deadline ends the run", async () => {
  const { options, unit, clock, entered } = fixture();
  const pending = runStructuredExec(options);
  await Bun.sleep(0);
  clock.advance(5000);
  unit.closePipes();
  expect(await pending).toMatchObject({ ok: true, result: { rc: 124, timedOut: true } });
  expect(entered).toEqual([
    ["spawn", 0],
    ["run", 0],
    ["collect", 5000],
  ]);
});

// Kills: reporting a run phase for a launch that never produced a child.
test("a failed launch enters spawn and collect but never run", async () => {
  const { options, unit, entered } = fixture();
  unit.spawnFailure = new Error("launch failed");
  expect(await runStructuredExec(options)).toMatchObject({
    ok: false,
    error: { code: "unavailable" },
  });
  expect(entered.map(([phase]) => phase)).toEqual(["spawn", "collect"]);
});

// Kills: entering spawn before the environment and limit checks refuse the exec.
test("a refused exec enters no executor phase", async () => {
  const { options, unit, entered } = fixture({ SECRET: "value" });
  expect(await runStructuredExec(options)).toMatchObject({
    ok: false,
    error: { code: "reject" },
  });
  expect(unit.spawns).toEqual([]);
  expect(entered).toEqual([]);
});

// Kills: forwarding the run mark of a launch that settles after the deadline ended the exec.
test("a launch that settles after the exec ended enters nothing after collect", async () => {
  const { options, unit, clock, entered } = fixture();
  unit.stallSpawn = true;
  const pending = runStructuredExec(options);
  await Bun.sleep(0);
  clock.advance(5000);
  expect(await pending).toMatchObject({ ok: true, result: { rc: 124, timedOut: true } });
  unit.spawning.resolve(undefined);
  await Bun.sleep(0);
  expect(entered).toEqual([
    ["spawn", 0],
    ["collect", 5000],
  ]);
});
