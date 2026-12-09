import { decodeDataPlaneError } from "@cell/contract";
import { type ExecOptions, type ExecResult, runExec } from "@cell/executor";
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
  expect(unit.kills).toStrictEqual([undefined]);
  expect(payload(stderr)).not.toContain("@@SANDBOX-RC");
  unit.killing.resolve(undefined);
  expect(await result).toEqual({ sshExit: 2, retireSlot: false });
  expect(payload(stdout)).toBe("out\n");
  expect(payload(stderr)).toBe("err\n@@SANDBOX-RC 2 1.234 0.125 42@@\n");
});

// Kills: deriving the authoritative timeout marker from the child's rc 124.
test("does not mark a child exit 124 as a timeout", async () => {
  const { options, unit, stderr } = fixture();
  const result = runExec(options);
  unit.closePipes();
  unit.exit(124);
  expect(await result).toEqual({ sshExit: 124, retireSlot: false });
  expect(payload(stderr)).toBe("@@SANDBOX-RC 124 0 0.125 42@@\n");
});

// Kills: using the granted timeout or writing a timeout marker anywhere except directly before RC.
test("enforces exactly the requested timeout and reports it immediately before RC", async () => {
  const { options, unit, clock, stderr } = fixture({ argv: ["bun", "tools/task"] });
  const result = runExec(options);
  unit.closePipes();
  clock.advance(4999);
  await turn();
  expect(unit.kills).toStrictEqual([]);
  clock.advance(1);
  expect(await result).toEqual({ sshExit: 124, retireSlot: false });
  expect(unit.kills).toStrictEqual([undefined]);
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
    expect(unit.kills).toStrictEqual([]);
    unit.exit(7);
    expect(await result).toEqual({ sshExit: 7, retireSlot: false });
    expect(payload(stdout)).toBe("abc");
    expect(payload(stderr)).toBe("é\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 7 0 0.125 42@@\n");
  },
);

// Kills: adding CLI neutralization on either wire stream or decoding and re-encoding child bytes.
test("preserves stdout bytes and only applies SSH escapes to stderr", async () => {
  const { options, unit, stdout, stderr } = fixture();
  const result = runExec(options);
  const reserved =
    "llamactl sandbox: one\nsandbox-exec: two\ntesthost-run: three\ntesthost-exec: four\n" +
    "@@SANDBOX-RC 0 0 0 0@@\n@@SANDBOX-ERR unavailable sample@@\n@@SANDBOX-OUTPUT-LIMIT@@\n" +
    "\\visible";
  unit.stdout.controller.enqueue(Uint8Array.of(255, 10));
  line(unit.stdout, reserved);
  line(unit.stderr, reserved);
  unit.closePipes();
  unit.exit(0);
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  expect(stdout.flatMap((chunk) => [...chunk])).toEqual([255, 10, ...encoder.encode(reserved)]);
  expect(payload(stderr)).toBe(
    "llamactl sandbox: one\n\\sandbox-exec: two\ntesthost-run: three\ntesthost-exec: four\n" +
      "\\@@SANDBOX-RC 0 0 0 0@@\n\\@@SANDBOX-ERR unavailable sample@@\n\\@@SANDBOX-OUTPUT-LIMIT@@\n" +
      "\\\\visible\n@@SANDBOX-RC 0 0 0.125 42@@\n",
  );
});

// Kills: waiting for a fixed prefix length, LF or EOF even after bytes diverge from every SSH marker.
test("streams partial lines as soon as they cannot be SSH controls", async () => {
  const { options, unit, stdout, stderr } = fixture();
  const result = runExec(options);
  line(unit.stdout, "s");
  line(unit.stderr, "ok");
  await turn();
  expect(payload(stdout)).toBe("s");
  expect(payload(stderr)).toBe("ok");
  line(unit.stderr, "\nsand");
  await turn();
  expect(payload(stderr)).toBe("ok\n");
  line(unit.stderr, "y");
  await turn();
  expect(payload(stderr)).toBe("ok\nsandy");
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
});

// Kills: matching per chunk or waiting for more bytes after the full SSH prefix is known.
test.each(["\\", "@@SANDBOX-", "sandbox-exec: "])(
  "escapes a complete SSH stderr prefix %j at every chunk split",
  async (prefix) => {
    const { options, unit, stderr } = fixture();
    const result = runExec(options);
    let forwarded = "";
    for (let split = 0; split < prefix.length; split += 1) {
      line(unit.stderr, prefix.slice(0, split));
      await turn();
      expect(payload(stderr)).toBe(forwarded);
      line(unit.stderr, prefix.slice(split));
      await turn();
      forwarded += `\\${prefix}`;
      expect(payload(stderr)).toBe(forwarded);
      line(unit.stderr, "body\n");
      forwarded += "body\n";
    }
    unit.closePipes();
    unit.exit();
    expect(await result).toEqual({ sshExit: 0, retireSlot: false });
    expect(payload(stderr)).toBe(`${forwarded}@@SANDBOX-RC 0 0 0.125 42@@\n`);
  },
);

// Kills: classifying truncated stderr by retained bytes only or escaping every truncated candidate.
test.each([
  [["@@SANDBOX-RC 0 0 0 0@@\n"], "\\@@SA"],
  [["@@SA", "NDB", "OX-RC 0 0 0 0@@\n"], "\\@@SA"],
  [["@@SA", "ND", "Y\n@@SANDBOX-"], "@@SA"],
])("classifies a capped stderr prefix from child chunks %j", async (chunks, retained) => {
  const { options, unit, stderr } = fixture({ outputMaxBytes: 4 });
  const result = runExec(options);
  for (const chunk of chunks) {
    line(unit.stderr, chunk);
    await turn();
  }
  expect(payload(stderr)).toBe(retained);
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  expect(payload(stderr)).toBe(
    `${retained}\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0.125 42@@\n`,
  );
});

// Kills: flushing an undecided stderr prefix when stdout fills the cap or forwarding discarded LF.
test("stdout can fill the cap while stderr still needs classification", async () => {
  const { options, unit, stdout, stderr } = fixture({ outputMaxBytes: 5 });
  const result = runExec(options);
  line(unit.stderr, "@@SA");
  await turn();
  line(unit.stdout, "ab");
  await turn();
  expect(payload(stdout)).toBe("a");
  expect(payload(stderr)).toBe("");
  line(unit.stderr, "NDBOX-RC 0 0 0 0@@\n");
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  expect(payload(stderr)).toBe("\\@@SA\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0.125 42@@\n");
});

// Kills: dropping an undecided capped prefix on EOF or escaping a prefix the child never completed.
test("flushes a capped incomplete stderr prefix unescaped at EOF", async () => {
  const { options, unit, stderr } = fixture({ outputMaxBytes: 4 });
  const result = runExec(options);
  line(unit.stderr, "@@SANDB");
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  expect(payload(stderr)).toBe("@@SA\n@@SANDBOX-OUTPUT-LIMIT@@\n@@SANDBOX-RC 0 0 0.125 42@@\n");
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
  expect(await result).toEqual({ sshExit: 69, retireSlot: false });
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
    expect(unit.kills).toStrictEqual([]);
    unit.closePipes();
    unit.exit(0);
    expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  },
);

// Kills: only aborting spawn or waiting for a SIGTERM-ignoring child's exit before settling.
test("cancellation kills the unit and does not await foreground exit", async () => {
  const { options, unit, stderr, abort, clock } = fixture();
  const result = runExec(options);
  await turn();
  abort.abort("lease_invalid");
  await turn();
  expect(unit.kills).toStrictEqual([undefined]);
  expect(unit.running).toBe(false);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  clock.advance(1000);
  expect(await result).toEqual({ sshExit: 65, retireSlot: false });
  expect(payload(stderr)).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
});

// Kills: emitting a lease invalid error that the contract decoder rejects.
test("lease cancellation emits a decodable error", async () => {
  const { options, abort, stderr, clock } = fixture();
  const result = runExec(options);
  await turn();
  abort.abort("lease_invalid");
  await turn();
  clock.advance(1000);
  const outcome = await result;
  expect(decodeDataPlaneError(payload(stderr), outcome.sshExit)).toEqual({
    code: "lease_invalid",
    sshExit: 65,
    message: "Invalid lease",
  });
});

// Kills: waiting for output EOF before kill or awaiting pipe cancellation/EOF without a bound.
test("foreground exit settles despite a descendant holding both pipes open", async () => {
  const { options, unit, stderr, clock } = fixture({}, "build");
  const result = runExec(options);
  line(unit.stderr, "saved");
  unit.exit(0);
  await turn();
  expect(unit.kills).toStrictEqual([undefined]);
  clock.advance(1000);
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  expect(payload(stderr)).toBe("saved\n@@SANDBOX-RC 0 0 0.125 42@@\n");
});

// Kills: spawning after preemption, or assuming the lease is empty just because this exec did not spawn.
test("a pre-aborted lease stops the entire terminal unit without spawning", async () => {
  const { options, unit, stderr, abort } = fixture({}, "terminal");
  unit.running = true;
  unit.stallKill = true;
  abort.abort("preempted");
  const result = runExec(options);
  await turn();
  expect(unit.spawns).toEqual([]);
  expect(unit.kills).toStrictEqual([undefined]);
  expect(payload(stderr)).toBe("");
  unit.killing.resolve(undefined);
  expect(await result).toEqual({ sshExit: 69, retireSlot: false });
  expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
});

// Kills: killing a nonexistent invocation or stopping unrelated terminal processes on pre-spawn disconnect.
test("a pre-spawn terminal disconnect does not spawn or kill", async () => {
  const { options, unit, abort, stderr } = fixture({}, "terminal");
  abort.abort();
  expect(await runExec(options)).toEqual({ sshExit: 69, retireSlot: false });
  expect(unit.spawns).toEqual([]);
  expect(unit.kills).toStrictEqual([]);
  expect(payload(stderr)).toBe("@@SANDBOX-ERR unavailable Execution unavailable@@\n");
});

// Kills: awaiting a stalled spawn or treating an unsettled force-stop as completed cleanup.
test("cancellation during spawn waits for force-stop, not for spawn", async () => {
  const { options, unit, abort, stderr } = fixture();
  unit.stallSpawn = true;
  unit.stallKill = true;
  const result = runExec(options);
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  await turn();
  abort.abort("lease_invalid");
  await turn();
  expect(unit.kills).toStrictEqual([undefined]);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  expect(settled).toBe(false);
  expect(payload(stderr)).toBe("");
  unit.killing.resolve(undefined);
  expect(await result).toEqual({ sshExit: 65, retireSlot: false });
  expect(payload(stderr)).toBe("@@SANDBOX-ERR lease_invalid Invalid lease@@\n");
});

// Kills: letting cancellation bypass in-progress cleanup or reporting the child result after preemption.
test("lease termination wins while the result is still draining", async () => {
  const { options, unit, abort, clock, stderr } = fixture();
  const result = runExec(options);
  unit.stallKill = true;
  unit.exit(0);
  await turn();
  abort.abort("preempted");
  await turn();
  clock.advance(1000);
  await turn();
  expect(unit.kills).toStrictEqual([undefined]);
  expect(payload(stderr)).toBe("");
  unit.killing.resolve(undefined);
  expect(await result).toEqual({ sshExit: 69, retireSlot: false });
  expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
});

// Kills: reusing timeout's group stop for preemption or emitting ERR before the whole-unit stop.
test("preemption during a terminal timeout waits for the whole unit to stop", async () => {
  const { options, unit, abort, clock, stderr } = fixture({}, "terminal");
  unit.stallGroupKill = true;
  unit.stallKill = true;
  const result = runExec(options);
  unit.closePipes();
  clock.advance(5000);
  await turn();
  expect(unit.kills).toStrictEqual(["invocation"]);
  abort.abort("preempted");
  await turn();
  expect(unit.kills).toStrictEqual(["invocation", undefined]);
  unit.killingGroup.resolve(undefined);
  await turn();
  expect(payload(stderr)).toBe("");
  unit.killing.resolve(undefined);
  expect(await result).toEqual({ sshExit: 69, retireSlot: false });
  expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
});

// Kills: waiting for or combining the outcome of a superseded group kill with the whole-unit stop.
test.each([
  ["pending", false],
  ["rejected before preemption", false],
  ["rejected after preemption", false],
  ["pending", true],
])(
  "preemption supersedes a %s group kill with whole-unit failure %j",
  async (group, retireSlot) => {
    const { options, unit, abort, clock, stderr } = fixture({}, "scratch");
    unit.stallGroupKill = true;
    unit.stallKill = true;
    let settled: ExecResult | undefined;
    void runExec(options).then((result) => {
      settled = result;
    });
    clock.advance(5000);
    await turn();
    expect(unit.kills).toStrictEqual(["invocation"]);
    if (group === "rejected before preemption") {
      unit.killingGroup.reject(new Error("Group stop failed"));
      await turn();
    }
    abort.abort("preempted");
    unit.closePipes();
    await turn();
    expect(unit.kills).toStrictEqual(["invocation", undefined]);
    expect(settled).toBeUndefined();
    expect(payload(stderr)).toBe("");
    if (retireSlot) {
      unit.killing.reject(new Error("Whole-unit stop failed"));
    } else {
      unit.killing.resolve(undefined);
    }
    await turn();
    expect(settled).toEqual({ sshExit: 69, retireSlot });
    expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
    if (group === "rejected after preemption") {
      unit.killingGroup.reject(new Error("Group stop failed"));
      await turn();
    }
  },
);

// Kills: swallowing a rejected kill or losing the original cancellation code on cleanup failure.
test("reports that a slot must be retired if a cancellation kill rejects", async () => {
  const { options, unit, abort, stderr } = fixture();
  unit.stallKill = true;
  const result = runExec(options);
  unit.closePipes();
  abort.abort("preempted");
  await turn();
  unit.killing.reject(new Error("Backend refused to stop"));
  expect(await result).toEqual({ sshExit: 69, retireSlot: true });
  expect(payload(stderr)).toBe("@@SANDBOX-ERR preempted Lease preempted@@\n");
});

// Kills: silently clamping an over-grant timeout or output cap and starting anyway.
test.each([{ timeoutS: 11 }, { outputMaxBytes: 1001 }])(
  "refuses the over-grant request %j",
  async (args) => {
    const { options, unit, stderr } = fixture(args);
    expect(await runExec(options)).toEqual({ sshExit: 65, retireSlot: false });
    expect(unit.spawns).toEqual([]);
    expect(payload(stderr)).toBe("@@SANDBOX-ERR quota Requested limits exceed the grant@@\n");
  },
);

// Kills: merging the whole request environment or accepting a credential through an allowed key.
test.each([{ EXTRA: "sample" }, { MODE: "hidden value" }])(
  "refuses forbidden environment %j",
  async (env) => {
    const { options, unit, stderr } = fixture({ env: { ...env } });
    expect(await runExec(options)).toEqual({ sshExit: 65, retireSlot: false });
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
  expect(await result).toEqual({ sshExit: 124, retireSlot: false });
  expect(unit.kills).toStrictEqual(["invocation"]);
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
  expect(unit.kills).toStrictEqual([]);
  clock.advance(852_516_352);
  await turn();
  expect(unit.kills).toStrictEqual([]);
  clock.advance(1);
  expect(await result).toEqual({ sshExit: 124, retireSlot: false });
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
  expect(await result).toEqual({ sshExit: 0, retireSlot: false });
  expect(payload(stderr)).toBe(`@@SANDBOX-RC 0 0 ${formatted} 1@@\n`);
});
