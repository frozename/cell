import type { DataPlaneError, StreamResult } from "@cell/contract";

import { type ExecOptions, runStructuredExec, type StructuredExecResult } from "@cell/executor";
import { expect, spyOn, test } from "bun:test";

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
  discardedStderr: Uint8Array[];
} {
  const unit = new FakeBackend().unit;
  const clock = new FakeClock();
  const abort = new AbortController();
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  const discardedStderr: Uint8Array[] = [];
  return {
    unit,
    clock,
    abort,
    stdout,
    stderr,
    discardedStderr,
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
        env: [],
        timeoutS: 5,
        outputMaxBytes: 1000,
        stdin: null,
        ...overrides,
      },
      allowedEnv: new Set(["MODE"]),
      isCredentialValue: (value): boolean => value === "hidden value",
      stdout: (bytes): void => {
        stdout.push(bytes);
      },
      stderr: (bytes, discarded?: Uint8Array): void => {
        if (discarded === undefined || bytes.length > 0) stderr.push(bytes);
        if (discarded !== undefined) discardedStderr.push(discarded);
      },
    },
  };
}

function bytesOf(chunks: readonly Uint8Array[]): number[] {
  return chunks.flatMap((chunk) => [...chunk]);
}

function payload(chunks: readonly Uint8Array[]): string {
  return new TextDecoder().decode(Uint8Array.from(bytesOf(chunks)));
}

function write(pipe: FakeBackend["unit"]["stderr"], text: string): void {
  pipe.controller.enqueue(encoder.encode(text));
}

function completed(
  overrides: Partial<StreamResult> = {},
  outputLimited = false,
): StructuredExecResult {
  return {
    ok: true,
    result: { rc: 0, secs: 0, cpuS: 0.125, peakRssKiB: 42, timedOut: false, ...overrides },
    outputLimited,
    retireSlot: false,
  };
}

function timeout(secs = 5, outputLimited = false): StructuredExecResult {
  return completed({ rc: 124, secs, cpuS: 0, peakRssKiB: 0, timedOut: true }, outputLimited);
}

const preempted: DataPlaneError = { code: "preempted", sshExit: 69, message: "Lease preempted" };
const invalid: DataPlaneError = { code: "lease_invalid", sshExit: 65, message: "Invalid lease" };
const unavailable: DataPlaneError = {
  code: "unavailable",
  sshExit: 69,
  message: "Execution unavailable",
};
const quota: DataPlaneError = {
  code: "quota",
  sshExit: 65,
  message: "Requested limits exceed the grant",
};

function refused(
  error: DataPlaneError,
  options: { retireSlot?: boolean; outputLimited?: boolean } = {},
): StructuredExecResult {
  return {
    ok: false,
    error,
    outputLimited: options.outputLimited ?? false,
    retireSlot: options.retireSlot ?? false,
  };
}

// Kills: treating a foreground exit as an error or settling before the unit is killed.
test("returns the child status and separate streams after whole-unit kill", async () => {
  const { options, unit, clock, stdout, stderr } = fixture({
    argv: ["tool", "one two", "*"],
    cwd: "project",
    env: [["MODE", "sample"]],
  });
  const result = runStructuredExec(options);
  let settled = false;
  void result.then((): void => {
    settled = true;
  });
  write(unit.stdout, "out\n");
  write(unit.stderr, "err");
  unit.closePipes();
  await Bun.sleep(0);
  expect(unit.spawns[0]).toMatchObject({
    argv: ["tool", "one two", "*"],
    cwd: "project",
    env: { MODE: "sample" },
    limits: { timeoutS: 5, outputMaxBytes: 1000 },
  });
  clock.advance(1234);
  unit.stallKill = true;
  unit.exit(2);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([undefined]);
  expect(settled).toBe(false);
  unit.killing.resolve(undefined);
  expect(await result).toEqual(completed({ rc: 2, secs: 1.234 }));
  expect(payload(stdout)).toBe("out\n");
  expect(payload(stderr)).toBe("err");
});

// Kills: deriving timedOut from the child's rc 124 instead of the deadline.
test("does not mark a child exit 124 as a timeout", async () => {
  const { options, unit, stderr } = fixture();
  const result = runStructuredExec(options);
  unit.closePipes();
  unit.exit(124);
  expect(await result).toEqual(completed({ rc: 124 }));
  expect(stderr).toEqual([]);
});

// Kills: using the granted timeout instead of enforcing exactly the requested timeout.
test("enforces the requested deadline without adding a timeout line to stderr", async () => {
  const { options, unit, clock, stderr } = fixture();
  const result = runStructuredExec(options);
  unit.closePipes();
  clock.advance(4999);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([]);
  clock.advance(1);
  expect(await result).toEqual(timeout());
  expect(unit.kills).toStrictEqual([undefined]);
  expect(stderr).toEqual([]);
});

// Kills: escaping or framing structured output, using independent stream caps, or dropping timeout metadata.
test.each([false, true])(
  "structured exec caps raw output across both streams (timeout: %s)",
  async (timedOut) => {
    const { options, unit, clock, stdout, stderr } = fixture({ outputMaxBytes: 7 });
    const result = runStructuredExec(options);
    write(unit.stdout, "out");
    await Bun.sleep(0);
    write(unit.stderr, "@@SANDBOX-RC child@@\n");
    unit.closePipes();
    if (timedOut) {
      clock.advance(5000);
    } else {
      unit.exit(7);
    }
    expect(await result).toEqual(timedOut ? timeout(5, true) : completed({ rc: 7 }, true));
    expect(payload(stdout)).toBe("out");
    expect(payload(stderr)).toBe("@@SA");
  },
);

// Kills: counting characters instead of bytes, omitting the exact-cap flag, or killing at the cap.
test.each(["", "discarded\n"])("reports reaching the combined cap with tail %j", async (tail) => {
  const { options, unit, stdout, stderr } = fixture({ outputMaxBytes: 5 });
  const result = runStructuredExec(options);
  write(unit.stdout, "abc");
  await Bun.sleep(0);
  write(unit.stderr, `é${tail}`);
  unit.closePipes();
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([]);
  unit.exit(7);
  expect(await result).toEqual(completed({ rc: 7 }, true));
  expect(payload(stdout)).toBe("abc");
  expect(payload(stderr)).toBe("é");
});

// Kills: adding protocol escapes or CLI neutralization, or decoding and re-encoding child bytes.
test("preserves arbitrary bytes on both streams", async () => {
  const { options, unit, stdout, stderr } = fixture();
  const result = runStructuredExec(options);
  const reserved = encoder.encode(
    "llamactl sandbox: one\nsandbox-exec: two\ntesthost-run: three\ntesthost-exec: four\n" +
      "@@SANDBOX-RC 0 0 0 0@@\n@@SANDBOX-ERR unavailable sample@@\n@@SANDBOX-OUTPUT-LIMIT@@\n" +
      "\\visible",
  );
  unit.stdout.controller.enqueue(Uint8Array.of(255, 10, ...reserved));
  unit.stderr.controller.enqueue(Uint8Array.of(254, 10, ...reserved));
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual(completed());
  expect(bytesOf(stdout)).toEqual([255, 10, ...reserved]);
  expect(bytesOf(stderr)).toEqual([254, 10, ...reserved]);
});

// Kills: buffering output until EOF or waiting for enough stderr bytes to classify an SSH prefix.
test.each(["ok", "\\", "@@SANDBOX-", "sandbox-exec: "])(
  "streams raw stderr %j at every chunk split before LF or EOF",
  async (text) => {
    const { options, unit, stdout, stderr } = fixture();
    const result = runStructuredExec(options);
    write(unit.stdout, "s");
    await Bun.sleep(0);
    expect(payload(stdout)).toBe("s");
    let forwarded = "";
    for (let split = 0; split < text.length; split += 1) {
      const head = text.slice(0, split);
      write(unit.stderr, head);
      await Bun.sleep(0);
      expect(payload(stderr)).toBe(forwarded + head);
      write(unit.stderr, text.slice(split));
      await Bun.sleep(0);
      expect(payload(stderr)).toBe(forwarded + text);
      write(unit.stderr, "\n");
      forwarded += `${text}\n`;
    }
    unit.closePipes();
    unit.exit();
    expect(await result).toEqual(completed());
    expect(payload(stderr)).toBe(forwarded);
  },
);

// Kills: losing classification bytes, sending them as retained, or delaying delivery pending a prefix match.
test.each([
  { chunks: ["@@SANDBOX-RC 0 0 0 0@@\n"], discarded: ["NDBOX-RC 0 0 0 0@@\n"] },
  { chunks: ["@@SA", "NDB", "OX-RC 0 0 0 0@@\n"], discarded: ["NDB", "OX-RC 0 0 0 0@@\n"] },
  { chunks: ["@@SA", "ND", "Y\n@@SANDBOX-"], discarded: ["ND", "Y\n@@SANDBOX-"] },
  { chunks: ["@@SANDB"], discarded: ["NDB"] },
  { chunks: ["@@SA"], discarded: [] },
])(
  "separates retained stderr and classification bytes for $chunks",
  async ({ chunks, discarded }) => {
    const { options, unit, stderr, discardedStderr } = fixture({ outputMaxBytes: 4 });
    const result = runStructuredExec(options);
    for (const chunk of chunks) {
      write(unit.stderr, chunk);
      await Bun.sleep(0);
      expect(payload(stderr)).toBe("@@SA");
    }
    unit.closePipes();
    unit.exit();
    expect(await result).toEqual(completed({}, true));
    expect(payload(stderr)).toBe("@@SA");
    expect(discardedStderr.map((bytes) => payload([bytes]))).toEqual([...discarded]);
  },
);

// Kills: giving stdout its own cap or dropping the stderr classification suffix after stdout reaches the cap.
test("stdout can fill the shared cap after a partial stderr line", async () => {
  const { options, unit, stdout, stderr, discardedStderr } = fixture({ outputMaxBytes: 5 });
  const result = runStructuredExec(options);
  write(unit.stderr, "@@SA");
  await Bun.sleep(0);
  write(unit.stdout, "ab");
  await Bun.sleep(0);
  expect(payload(stdout)).toBe("a");
  expect(payload(stderr)).toBe("@@SA");
  write(unit.stderr, "NDBOX-RC 0 0 0 0@@\n");
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual(completed({}, true));
  expect(payload(stderr)).toBe("@@SA");
  expect(payload(discardedStderr)).toBe("NDBOX-RC 0 0 0 0@@\n");
});

// Kills: dropping the cap flag on error or writing protocol bytes into structured stderr.
test("preemption preserves capped stderr and returns the error separately", async () => {
  const { options, unit, stderr, abort, clock } = fixture({ outputMaxBytes: 3 });
  const result = runStructuredExec(options);
  write(unit.stderr, "old");
  await Bun.sleep(0);
  abort.abort("preempted");
  await Bun.sleep(0);
  clock.advance(1000);
  expect(await result).toEqual(refused(preempted, { outputLimited: true }));
  expect(payload(stderr)).toBe("old");
});

// Kills: dropping inline input, leaving stdin open, or treating its EOF as cancellation.
test.each([null, "YQBi"])("closes stdin after inline input %j without killing", async (stdin) => {
  const { options, unit } = fixture({ stdin });
  const result = runStructuredExec(options);
  await Bun.sleep(0);
  const input = unit.spawns[0]?.stdin.getReader();
  expect(input).toBeDefined();
  if (input === undefined) {
    throw new Error("Child was not spawned");
  }
  const bytes: number[] = [];
  let chunk = await input.read();
  while (!chunk.done) {
    bytes.push(...chunk.value);
    chunk = await input.read();
  }
  expect(bytes).toEqual(stdin === null ? [] : [97, 0, 98]);
  expect(unit.running).toBe(true);
  expect(unit.kills).toStrictEqual([]);
  unit.closePipes();
  unit.exit();
  expect(await result).toEqual(completed());
});

// Kills: only aborting spawn or waiting for a SIGTERM-ignoring child's exit before settling.
test("cancellation kills the unit and does not await foreground exit", async () => {
  const { options, unit, stderr, abort, clock } = fixture();
  const result = runStructuredExec(options);
  await Bun.sleep(0);
  abort.abort("lease_invalid");
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([undefined]);
  expect(unit.running).toBe(false);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  clock.advance(1000);
  expect(await result).toEqual(refused(invalid));
  expect(stderr).toEqual([]);
});

// Kills: waiting for output EOF before kill or awaiting pipe cancellation/EOF without a bound.
test("foreground exit settles despite a descendant holding both pipes open", async () => {
  const { options, unit, stderr, clock } = fixture({}, "build");
  const result = runStructuredExec(options);
  write(unit.stderr, "saved");
  unit.exit();
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([undefined]);
  clock.advance(1000);
  expect(await result).toEqual(completed());
  expect(payload(stderr)).toBe("saved");
});

// Kills: spawning after preemption, or assuming the lease is empty just because this exec did not spawn.
test("a pre-aborted lease stops the entire terminal unit without spawning", async () => {
  const { options, unit, stderr, abort } = fixture({}, "terminal");
  unit.running = true;
  unit.stallKill = true;
  abort.abort("preempted");
  const result = runStructuredExec(options);
  let settled = false;
  void result.then((): void => {
    settled = true;
  });
  await Bun.sleep(0);
  expect(unit.spawns).toEqual([]);
  expect(unit.kills).toStrictEqual([undefined]);
  expect(settled).toBe(false);
  unit.killing.resolve(undefined);
  expect(await result).toEqual(refused(preempted));
  expect(stderr).toEqual([]);
});

// Kills: killing a nonexistent invocation or stopping unrelated terminal processes on pre-spawn disconnect.
test("a pre-spawn terminal disconnect does not spawn or kill", async () => {
  const { options, unit, stderr } = fixture({}, "terminal");
  expect(await runStructuredExec(options, AbortSignal.abort())).toEqual(refused(unavailable));
  expect(unit.spawns).toEqual([]);
  expect(unit.kills).toEqual([]);
  expect(stderr).toEqual([]);
});

// Kills: awaiting a stalled spawn or treating an unsettled force-stop as completed cleanup.
test("cancellation during spawn waits for force-stop, not for spawn", async () => {
  const { options, unit, abort, stderr } = fixture();
  unit.stallSpawn = true;
  unit.stallKill = true;
  const result = runStructuredExec(options);
  let settled = false;
  void result.then((): void => {
    settled = true;
  });
  await Bun.sleep(0);
  abort.abort("lease_invalid");
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([undefined]);
  expect(unit.spawns[0]?.signal.aborted).toBe(true);
  expect(settled).toBe(false);
  unit.killing.resolve(undefined);
  expect(await result).toEqual(refused(invalid));
  expect(stderr).toEqual([]);
});

// Kills: letting cancellation bypass in-progress cleanup or reporting the child result after preemption.
test("lease termination wins while the result is still draining", async () => {
  const { options, unit, abort, clock, stderr } = fixture();
  const result = runStructuredExec(options);
  let settled = false;
  void result.then((): void => {
    settled = true;
  });
  unit.stallKill = true;
  unit.exit();
  await Bun.sleep(0);
  abort.abort("preempted");
  await Bun.sleep(0);
  clock.advance(1000);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([undefined]);
  expect(settled).toBe(false);
  unit.killing.resolve(undefined);
  expect(await result).toEqual(refused(preempted));
  expect(stderr).toEqual([]);
});

// Kills: reusing timeout's group stop for preemption or settling before the whole-unit stop.
test("preemption during a terminal timeout waits for the whole unit to stop", async () => {
  const { options, unit, abort, clock } = fixture({}, "terminal");
  unit.stallGroupKill = true;
  unit.stallKill = true;
  const result = runStructuredExec(options);
  let settled = false;
  void result.then((): void => {
    settled = true;
  });
  unit.closePipes();
  clock.advance(5000);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual(["invocation"]);
  abort.abort("preempted");
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual(["invocation", undefined]);
  unit.killingGroup.resolve(undefined);
  await Bun.sleep(0);
  expect(settled).toBe(false);
  unit.killing.resolve(undefined);
  expect(await result).toEqual(refused(preempted));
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
    let settled: StructuredExecResult | undefined;
    void runStructuredExec(options).then((result): void => {
      settled = result;
    });
    clock.advance(5000);
    await Bun.sleep(0);
    expect(unit.kills).toStrictEqual(["invocation"]);
    if (group === "rejected before preemption") {
      unit.killingGroup.reject(new Error("Group stop failed"));
      await Bun.sleep(0);
    }
    abort.abort("preempted");
    unit.closePipes();
    await Bun.sleep(0);
    expect(unit.kills).toStrictEqual(["invocation", undefined]);
    expect(settled).toBeUndefined();
    if (retireSlot) {
      unit.killing.reject(new Error("Whole-unit stop failed"));
    } else {
      unit.killing.resolve(undefined);
    }
    await Bun.sleep(0);
    expect(settled).toEqual(refused(preempted, { retireSlot }));
    expect(stderr).toEqual([]);
    if (group === "rejected after preemption") {
      unit.killingGroup.reject(new Error("Group stop failed"));
      await Bun.sleep(0);
    }
  },
);

// Kills: swallowing a rejected kill or losing the original cancellation code on cleanup failure.
test("reports that a slot must be retired if a cancellation kill rejects", async () => {
  const { options, unit, abort, stderr } = fixture();
  unit.stallKill = true;
  const result = runStructuredExec(options);
  unit.closePipes();
  abort.abort("preempted");
  await Bun.sleep(0);
  unit.killing.reject(new Error("Backend refused to stop"));
  expect(await result).toEqual(refused(preempted, { retireSlot: true }));
  expect(stderr).toEqual([]);
});

// Kills: reporting a spawn the backend refused because the slot must be retired as a plain
// unavailable exec, so the lease owner keeps a slot the backend will no longer run, and reuses it.
test.each([
  ["slot must be retired: backend diagnostic", true],
  ["backend diagnostic", false],
] as const)("a spawn rejected with %p asks to retire the slot: %p", async (message, retireSlot) => {
  const { options, unit, stderr } = fixture({}, "terminal");
  unit.spawnFailure = new Error(message);
  expect(await runStructuredExec(options)).toEqual(refused(unavailable, { retireSlot }));
  expect(stderr).toEqual([]);
});

// Kills: dropping the backend's demand to retire the slot when a cancellation lands while the
// failed exec's own stop is still running, so the cancellation code alone is reported.
test("a cancellation after a spawn rejected for retirement still asks to retire the slot", async () => {
  const { options, unit, abort } = fixture({}, "terminal");
  unit.spawnFailure = new Error("slot must be retired: backend diagnostic");
  unit.stallGroupKill = true;
  const result = runStructuredExec(options);
  while (unit.kills.length === 0) await Bun.sleep(0);
  abort.abort("preempted");
  unit.killingGroup.resolve(undefined);
  expect(await result).toEqual(refused(preempted, { retireSlot: true }));
});

// Kills: silently clamping an over-grant timeout or output cap and starting anyway.
test.each([{ timeoutS: 11 }, { outputMaxBytes: 1001 }])(
  "refuses the over-grant request %j",
  async (args) => {
    const { options, unit, stderr } = fixture(args);
    expect(await runStructuredExec(options)).toEqual(refused(quota));
    expect(unit.spawns).toEqual([]);
    expect(stderr).toEqual([]);
  },
);

// Kills: merging the whole request environment, accepting a credential through an allowed key, or making an object of the names before they are checked.
test.each([
  { name: "EXTRA", value: "sample" },
  { name: "MODE", value: "hidden value" },
  { name: "__proto__", value: "sample" },
  { name: "constructor", value: "sample" },
])("refuses forbidden environment %j", async ({ name, value }) => {
  const { options, unit, stderr } = fixture({
    env: [
      ["MODE", "sample"],
      [name, value],
    ],
  });
  using fromEntries = spyOn(Object, "fromEntries");
  expect(await runStructuredExec(options)).toEqual(
    refused({ code: "reject", sshExit: 65, message: "Environment not allowed" }),
  );
  expect(fromEntries).not.toHaveBeenCalled();
  expect(unit.spawns).toEqual([]);
  expect(stderr).toEqual([]);
});

// Kills: killing the entire terminal lease on command timeout instead of just the invocation group.
test("terminal timeouts target the invocation group", async () => {
  const { options, unit, clock, stderr } = fixture({}, "terminal");
  const result = runStructuredExec(options);
  unit.closePipes();
  clock.advance(5000);
  expect(await result).toEqual(timeout());
  expect(unit.kills).toStrictEqual(["invocation"]);
  expect(stderr).toEqual([]);
});

// Kills: passing an oversized delay to the native timer, which can wrap to an immediate timeout.
test("keeps the effective deadline beyond the native timer range", async () => {
  const { options, unit, clock } = fixture({ timeoutS: 3_000_000 });
  const result = runStructuredExec({
    ...options,
    limits: { ...options.limits, timeoutS: 4_000_000 },
  });
  expect(clock.delays).toEqual([2_147_483_647]);
  unit.closePipes();
  clock.advance(2_147_483_647);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([]);
  clock.advance(852_516_352);
  await Bun.sleep(0);
  expect(unit.kills).toStrictEqual([]);
  clock.advance(1);
  expect(await result).toEqual(timeout(3_000_000));
});

// Kills: rejecting or rounding representable backend CPU usage before returning it.
test.each([-0, 1e22])("returns backend CPU usage %j as a number", async (cpuS) => {
  const { options, unit, stderr } = fixture();
  const result = runStructuredExec(options);
  unit.closePipes();
  unit.nextExit.resolve({ rc: 0, cpuS, peakRssKiB: 1 });
  expect(await result).toEqual(completed({ cpuS, peakRssKiB: 1 }));
  expect(stderr).toEqual([]);
});

// Kills: turning a successful command into a failure because the backend reported negative or NaN CPU time.
test.each([-0.0004, Number.NaN])("clamps backend CPU usage %j to zero", async (cpuS) => {
  const { options, unit, stderr } = fixture();
  const result = runStructuredExec(options);
  unit.closePipes();
  unit.nextExit.resolve({ rc: 0, cpuS, peakRssKiB: 1 });
  expect(await result).toEqual(completed({ cpuS: 0, peakRssKiB: 1 }));
  expect(stderr).toEqual([]);
});

// Kills: checking lease cancellation only before consulting the environment policy.
test("termination during environment validation wins before spawn", async () => {
  const { options, unit, abort, stdout, stderr } = fixture({ env: [["MODE", "sample"]] });
  const result = await runStructuredExec({
    ...options,
    isCredentialValue: (): boolean => {
      abort.abort("preempted");
      return false;
    },
  });
  expect(result).toEqual(refused(preempted));
  expect(unit.spawns).toEqual([]);
  expect(stdout).toEqual([]);
  expect(stderr).toEqual([]);
});

// Kills: reporting a workspace quota breach as unavailable, or as the child's own exit.
test("a workspace quota breach is reported as the quota code", async () => {
  const { options, unit } = fixture();
  const result = runStructuredExec(options);
  unit.closePipes();
  unit.breachQuota();
  expect(await result).toEqual(refused(quota));
});
