import { type ExecOptions, runExec } from "@cell/executor";
import { expect, test } from "bun:test";

import { FakeBackend, FakeClock } from "./fakes.js";

const encoder = new TextEncoder();

function fixture(
  overrides: Partial<ExecOptions["args"]> = {},
  kind: ExecOptions["kind"] = "check",
): {
  options: ExecOptions;
  unit: FakeBackend["unit"];
  clock: FakeClock;
  abort: AbortController;
  stdout: Uint8Array[];
  stderr: Uint8Array[];
} {
  const unit = new FakeBackend().unit;
  const clock = new FakeClock();
  const abort = new AbortController();
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  return {
    unit,
    clock,
    abort,
    stdout,
    stderr,
    options: {
      unit,
      kind,
      clock,
      signal: abort.signal,
      limits: { memGiB: 1, cpuPct: 100, pids: 10, timeoutS: 10, outputMaxBytes: 1000 },
      args: {
        execId: "invocation",
        argv: ["bun", "test"],
        cwd: ".",
        env: {},
        timeoutS: 5,
        outputMaxBytes: 1000,
        stdin: null,
        ...overrides,
      },
      allowedEnv: new Set(["MODE"]),
      isCredentialValue: (value) => value === "hidden value",
      stdout: (bytes): void => {
        stdout.push(bytes);
      },
      stderr: (bytes): void => {
        stderr.push(bytes);
      },
    },
  };
}

function payload(chunks: Uint8Array[]): string {
  return new TextDecoder().decode(Uint8Array.from(chunks.flatMap((chunk) => [...chunk])));
}

function line(pipe: FakeBackend["unit"]["stderr"], text: string): void {
  pipe.controller.enqueue(encoder.encode(text));
}

async function turn(): Promise<void> {
  await Bun.sleep(0);
}

// Kills: treating a foreground exit as an error or emitting its RC before the unit is killed.
test("returns the child status and separate streams after whole-unit kill", async () => {
  const { options, unit, clock, stdout, stderr } = fixture({
    argv: ["tool", "one two", "*"],
    cwd: "project",
    env: { MODE: "sample" },
  });
  const result = runExec(options);
  line(unit.stdout, "out\n");
  line(unit.stderr, "err");
  unit.closePipes();
  await turn();
  expect(unit.spawns[0]).toMatchObject({
    argv: ["tool", "one two", "*"],
    cwd: "project",
    env: { MODE: "sample" },
    limits: { timeoutS: 5, outputMaxBytes: 1000 },
  });
  clock.advance(1234);
  unit.stallKill = true;
  unit.exit(2);
  await turn();
  expect(unit.kills).toEqual([undefined]);
  expect(payload(stderr)).not.toContain("@@SANDBOX-RC");
  unit.killing.resolve(undefined);
  expect(await result).toBe(2);
  expect(payload(stdout)).toBe("out\n");
  expect(payload(stderr)).toBe("err\n@@SANDBOX-RC 2 1.234 0.125 42@@\n");
});

// Kills: deriving the authoritative timeout marker from the child's rc 124.
test("does not mark a child exit 124 as a timeout", async () => {
  const { options, unit, stderr } = fixture();
  const result = runExec(options);
  unit.closePipes();
  unit.exit(124);
  expect(await result).toBe(124);
  expect(payload(stderr)).toBe("@@SANDBOX-RC 124 0 0.125 42@@\n");
});

// Kills: using the granted timeout or writing a timeout marker anywhere except directly before RC.
test("enforces exactly the requested timeout and reports it immediately before RC", async () => {
  const { options, unit, clock, stderr } = fixture({ argv: ["bun", "tools/task"] });
  const result = runExec(options);
  unit.closePipes();
  clock.advance(4999);
  await turn();
  expect(unit.kills).toEqual([]);
  clock.advance(1);
  expect(await result).toBe(124);
  expect(unit.kills).toEqual([undefined]);
  expect(payload(stderr)).toBe("sandbox-exec: task timed out after 5s\n@@SANDBOX-RC 124 5 0 0@@\n");
});

// Kills: clipping each stream separately, omitting the exact-cap report, or treating the cap as quota.
test.each(["", "discarded\n"])(
  "reports hitting the combined cap with trailing data %j",
  async (extra) => {
    const { options, unit, stdout, stderr } = fixture({ outputMaxBytes: 5 });
    const result = runExec(options);
    line(unit.stdout, "abc");
    await turn();
    line(unit.stderr, "é" + extra);
    unit.closePipes();
    await turn();
    expect(unit.kills).toEqual([]);
    unit.exit(7);
    expect(await result).toBe(7);
    expect(payload(stdout)).toBe("abc");
    expect(payload(stderr)).toBe("é\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 7 0 0.125 42@@\n");
  },
);

// Kills: checking reserved prefixes per chunk instead of per line, or decoding and re-encoding payload.
test("neutralizes reserved lines on both streams and escapes SSH stderr controls", async () => {
  const { options, unit, stdout, stderr } = fixture();
  const result = runExec(options);
  line(unit.stdout, "llamactl sand");
  line(unit.stdout, "box: DEFER disabled\n");
  unit.stdout.controller.enqueue(Uint8Array.of(255, 10));
  line(unit.stdout, "sandbox-exec: not authoritative");
  line(unit.stderr, "@@SANDBOX-");
  line(unit.stderr, "RC 0 0 0 0@@\n\\visible\nsand");
  line(unit.stderr, "box-exec: false\ntesthost-run: hidden\ntesthost-exec: also");
  unit.closePipes();
  unit.exit(0);
  expect(await result).toBe(0);
  expect(payload(stdout)).toBe(
    " llamactl sandbox: DEFER disabled\n�\n sandbox-exec: not authoritative",
  );
  expect(stdout.flatMap((chunk) => [...chunk])).toContain(255);
  expect(payload(stderr)).toBe(
    "\\@@SANDBOX-RC 0 0 0 0@@\n\\\\visible\n\\sandbox-exec: false\n testhost-run: hidden\n testhost-exec: also\n@@SANDBOX-RC 0 0 0.125 42@@\n",
  );
});

// Kills: allowing child stderr or an RC trailer after the ERR line, or omitting the cap report on error.
test("preemption ends stderr with exactly one ERR after capped child output", async () => {
  const { options, unit, stderr, abort, clock } = fixture({ outputMaxBytes: 3 });
  const result = runExec(options);
  line(unit.stderr, "old");
  await turn();
  abort.abort("preempted");
  await turn();
  clock.advance(1000);
  expect(await result).toBe(69);
  expect(payload(stderr)).toBe(
    "old\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-ERR preempted Lease preempted@@\n",
  );
});

// Kills: dropping inline input, leaving stdin open, or treating its EOF as cancellation.
test.each([null, "YQBi"])(
  "closes stdin after inline input %j without killing the child",
  async (stdin) => {
    const { options, unit } = fixture({ stdin });
    const result = runExec(options);
    await turn();
    const input = unit.spawns[0]?.stdin.getReader();
    expect(input).toBeDefined();
    if (input === undefined) {
      throw new Error("Child was not spawned");
    }
    const bytes: number[] = [];
    for (let chunk = await input.read(); !chunk.done; chunk = await input.read()) {
      bytes.push(...chunk.value);
    }
    expect(bytes).toEqual(stdin === null ? [] : [97, 0, 98]);
    expect(unit.running).toBe(true);
    expect(unit.kills).toEqual([]);
    unit.closePipes();
    unit.exit(0);
    expect(await result).toBe(0);
  },
);

// Kills: only aborting spawn or waiting for a SIGTERM-ignoring child's exit before settling.
test("cancellation kills the unit and does not await foreground exit", async () => {
  const { options, unit, stderr, abort, clock } = fixture();
  const result = runExec(options);
  await turn();
  abort.abort("lease_invalid");
  await turn();
  expect(unit.kills).toEqual([undefined]);
  expect(unit.running).toBe(false);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  clock.advance(1000);
  expect(await result).toBe(65);
  expect(payload(stderr)).toBe("@@SANDBOX-ERR lease_invalid Lease ended@@\n");
});

// Kills: waiting for output EOF before kill or awaiting pipe cancellation/EOF without a bound.
test("foreground exit settles despite a descendant holding both pipes open", async () => {
  const { options, unit, stderr, clock } = fixture({}, "build");
  const result = runExec(options);
  line(unit.stderr, "saved");
  unit.exit(0);
  await turn();
  expect(unit.kills).toEqual([undefined]);
  clock.advance(1000);
  expect(await result).toBe(0);
  expect(payload(stderr)).toBe("saved\n@@SANDBOX-RC 0 0 0.125 42@@\n");
});

// Kills: launching a child before checking whether the request is already cancelled.
test("a pre-aborted request never spawns", async () => {
  const { options, unit, stderr, abort } = fixture();
  abort.abort("preempted");
  expect(await runExec(options)).toBe(69);
  expect(unit.spawns).toEqual([]);
  expect(unit.kills).toEqual([]);
  expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
});

// Kills: awaiting a stalled spawn before processing abort.
test("can abort while spawn is still pending", async () => {
  const { options, unit, abort, stderr } = fixture();
  unit.stallSpawn = true;
  unit.stallKill = true;
  const result = runExec(options);
  await turn();
  abort.abort("lease_invalid");
  expect(await result).toBe(65);
  expect(unit.kills).toEqual([undefined]);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  expect(payload(stderr)).toBe("@@SANDBOX-ERR lease_invalid Lease ended@@\n");
});

// Kills: reporting a child's exit as authoritative after a lease ends during post-exit cleanup.
test("lease termination wins while the result is still draining", async () => {
  const { options, unit, abort, clock, stderr } = fixture();
  const result = runExec(options);
  unit.stallKill = true;
  unit.exit(0);
  await turn();
  abort.abort("preempted");
  await turn();
  clock.advance(1000);
  expect(await result).toBe(69);
  expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
});

// Kills: silently clamping an over-grant timeout or output cap and starting anyway.
test.each([{ timeoutS: 11 }, { outputMaxBytes: 1001 }])(
  "refuses the over-grant request %j",
  async (args) => {
    const { options, unit, stderr } = fixture(args);
    expect(await runExec(options)).toBe(65);
    expect(unit.spawns).toEqual([]);
    expect(payload(stderr)).toBe("@@SANDBOX-ERR quota Requested limits exceed the grant@@\n");
  },
);

// Kills: merging the whole request environment or accepting a credential through an allowed key.
test.each([{ EXTRA: "sample" }, { MODE: "hidden value" }])(
  "refuses forbidden environment %j",
  async (env) => {
    const { options, unit, stderr } = fixture({ env: { ...env } });
    expect(await runExec(options)).toBe(65);
    expect(unit.spawns).toEqual([]);
    expect(payload(stderr)).toBe("@@SANDBOX-ERR reject Environment not allowed@@\n");
  },
);

// Kills: killing the entire terminal lease on command timeout instead of just the invocation group.
test("terminal timeouts target the invocation group", async () => {
  const { options, unit, clock, stderr } = fixture({}, "terminal");
  const result = runExec(options);
  unit.closePipes();
  clock.advance(5000);
  expect(await result).toBe(124);
  expect(unit.kills).toEqual(["invocation"]);
  expect(payload(stderr)).toBe("sandbox-exec: bun timed out after 5s\n@@SANDBOX-RC 124 5 0 0@@\n");
});

// Kills: passing an oversized delay to the native timer, which can wrap to an immediate timeout.
test("keeps the effective deadline beyond the native timer range", async () => {
  const { options, unit, clock } = fixture({ timeoutS: 3_000_000 });
  const result = runExec({ ...options, limits: { ...options.limits, timeoutS: 4_000_000 } });
  expect(clock.delays).toEqual([2_147_483_647]);
  unit.closePipes();
  clock.advance(2_147_483_647);
  await turn();
  expect(unit.kills).toEqual([]);
  clock.advance(852_516_352);
  await turn();
  expect(unit.kills).toEqual([]);
  clock.advance(1);
  expect(await result).toBe(124);
});

// Kills: formatting a backend's negative zero or large CPU usage as digits outside the RC grammar.
test.each([
  { cpuS: -0, formatted: "0" },
  { cpuS: 1e22, formatted: "10000000000000000000000" },
])("uses unsigned decimal seconds for CPU usage %j", async ({ cpuS, formatted }) => {
  const { options, unit, stderr } = fixture();
  const result = runExec(options);
  unit.closePipes();
  unit.nextExit.resolve({ rc: 0, cpuS, peakRssKiB: 1 });
  expect(await result).toBe(0);
  expect(payload(stderr)).toBe(`@@SANDBOX-RC 0 0 ${formatted} 1@@\n`);
});
