import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHelperLauncher } from "#linux-backend";
import {
  type HelperTiming,
  helperTimingsActive,
  type HelperTimingSink,
  helperTimingSinkFromEnv,
  timedHelperSpawn,
  withHelperTimings,
} from "#linux-helper-timing";

import { stubRuntime } from "./helper-test-runtime.js";

type HelperLauncher = ReturnType<typeof createHelperLauncher>;

// The pending list is module-global: a test that builds a timed argv and never spawns it leaves an
// entry behind for every later test in the same process, including other files.
afterEach(() => {
  expect(helperTimingsActive()).toBe(false);
});

function closedStdout(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start: (controller): void => {
      controller.close();
    },
  });
}

function fixedLauncher(): HelperLauncher {
  return { argv: (kind, action, args) => ["unshare", "--", kind, action, ...args] };
}

// Kills: installing a wrapper (or any timing code) when no sink is configured.
test("without a sink the launcher is returned unchanged", () => {
  const launcher = fixedLauncher();
  expect(withHelperTimings(launcher, "source", undefined)).toBe(launcher);
});

// Kills: a default clock built (performance.now.bind) on every construction even when timings are off.
test("without a sink the default clock is not even looked up", () => {
  let lookups = 0;
  const original = Object.getOwnPropertyDescriptor(performance, "now");
  Object.defineProperty(performance, "now", {
    configurable: true,
    get: () => {
      lookups++;
      return (): number => 0;
    },
  });
  try {
    withHelperTimings(fixedLauncher(), "source", undefined);
  } finally {
    if (original === undefined) Reflect.deleteProperty(performance, "now");
    else Object.defineProperty(performance, "now", original);
  }
  expect(lookups).toBe(0);
});

// Kills: enabling timings from an unset, empty or non-"1" CELL_HELPER_TIMINGS value.
test("the environment sink exists only for the exact opt-in value", () => {
  expect(helperTimingSinkFromEnv({})).toBeUndefined();
  expect(helperTimingSinkFromEnv({ CELL_HELPER_TIMINGS: "" })).toBeUndefined();
  expect(helperTimingSinkFromEnv({ CELL_HELPER_TIMINGS: "0" })).toBeUndefined();
  expect(helperTimingSinkFromEnv({ CELL_HELPER_TIMINGS: "true" })).toBeUndefined();
  expect(helperTimingSinkFromEnv({ CELL_HELPER_TIMINGS: "1" })).toBeFunction();
});

async function timedRun(
  script: string,
  prefix: readonly string[] = [],
  afterExit: () => Promise<void> = () => Promise.resolve(),
): Promise<{ timing: HelperTiming; stdout: string; code: number }> {
  const done = Promise.withResolvers<HelperTiming>();
  const launcher = withHelperTimings(
    { argv: (kind, action) => ["sh", "-c", script, kind, action] },
    "source",
    (timing) => {
      done.resolve(timing);
    },
  );
  const argv = launcher.argv("workspace", "pending", []);
  const child = timedHelperSpawn([...prefix, ...argv], () =>
    Bun.spawn({ cmd: [...prefix, ...argv], stdout: "pipe", stderr: "ignore", stdin: "ignore" }),
  );
  const [stdout, code, timing] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited.then(async (status) => {
      await afterExit();
      return status;
    }),
    done.promise,
  ]);
  return { timing, stdout, code };
}

// Kills: a timed spawn changing the bytes or exit code the caller sees, dropping kind and action, or not recording the exit status.
test("a timed spawn reports the launch and leaves stdout and the exit code unchanged", async () => {
  const { timing, stdout, code } = await timedRun("printf x; sleep 0.2; exit 3", ["/usr/bin/env"]);
  expect(stdout).toBe("x");
  expect(code).toBe(3);
  expect(timing.kind).toBe("workspace");
  expect(timing.action).toBe("pending");
  expect(timing.identityCheckMs).toBeGreaterThanOrEqual(0);
  expect(timing.exitCode).toBe(3);
});

// Kills: the exit status read from exitCode, which is null for a helper killed by a signal, instead of what exited resolved with.
test("a helper killed by a signal reports 128 plus the signal number", async () => {
  const { timing, code } = await timedRun("kill -TERM $$");
  expect(code).toBe(143);
  expect(timing.exitCode).toBe(143);
});

// Kills: a first-byte time measured from the wrong origin or after the exit, and a process start that includes the run.
test("the phases are ordered: start, then first byte, then exit", async () => {
  const { timing } = await timedRun("printf x; sleep 0.2");
  expect(timing.processStartMs).toBeGreaterThanOrEqual(0);
  expect(timing.processStartMs).toBeLessThan(150);
  expect(timing.firstByteMs).not.toBeNull();
  expect(timing.firstByteMs ?? Number.NaN).toBeGreaterThanOrEqual(timing.processStartMs);
  expect(timing.firstByteMs ?? Number.NaN).toBeLessThan(timing.exitMs);
  expect(timing.exitMs).toBeGreaterThanOrEqual(190);
});

// Kills: reporting a first byte for a helper that wrote nothing.
test("a helper that writes nothing has a null first byte", async () => {
  const { timing, stdout } = await timedRun("sleep 0.05");
  expect(stdout).toBe("");
  expect(timing.firstByteMs).toBeNull();
});

// Kills: a spawn that matches no timed launch being wrapped or delayed.
test("a spawn that is not a timed launch is returned untouched", () => {
  const child = { stdout: new ReadableStream<Uint8Array>(), exited: Promise.resolve(0) };
  expect(timedHelperSpawn(["never", "built"], () => child)).toBe(child);
});

// Kills: a launch matched twice, so a second spawn of the same argv reports a launch it never built.
test("one built argv is reported for one spawn only", async () => {
  const seen: HelperTiming[] = [];
  const launcher = withHelperTimings({ argv: () => ["sh", "-c", "exit 0"] }, "source", (timing) =>
    seen.push(timing),
  );
  const argv = launcher.argv("dependency", "verify", []);
  const spawn = (): Bun.Subprocess<"ignore", "pipe", "ignore"> =>
    Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const first = timedHelperSpawn(argv, spawn);
  await first.exited;
  await new Response(first.stdout).text();
  const second = timedHelperSpawn(argv, spawn);
  await second.exited;
  await new Response(second.stdout).text();
  await Bun.sleep(100);
  expect(seen.map(({ kind, action }) => `${kind}/${action}`)).toEqual(["dependency/verify"]);
});

// Kills: an identical argv built earlier, for a launch that never spawned, lending its numbers to the spawn that follows.
test("a spawn takes the most recent matching launch, not an older one left unspawned", async () => {
  const reports: number[] = [];
  let reported = Promise.withResolvers<undefined>();
  const ticks = [0, 5, 10, 11];
  const launcher = withHelperTimings(
    { argv: () => ["sh", "-c", "exit 0"] },
    "source",
    (timing) => {
      reports.push(timing.identityCheckMs);
      reported.resolve(undefined);
    },
    () => ticks.shift() ?? 20,
  );
  const stale = launcher.argv("workspace", "pending", []);
  const fresh = launcher.argv("workspace", "pending", []);
  for (const argv of [fresh, stale]) {
    const child = timedHelperSpawn(argv, () => ({
      stdout: closedStdout(),
      exited: Promise.resolve(0),
    }));
    await new Response(child.stdout).text();
    await reported.promise;
    reported = Promise.withResolvers<undefined>();
  }
  expect(reports).toEqual([1, 5]);
});

// Kills: a launch built but never spawned staying pending for good, keeping every later spawn on the timed path.
test("a launch left unspawned expires and no longer matches a spawn", () => {
  let clock = 0;
  const launcher = withHelperTimings(
    { argv: () => ["sh", "-c", "exit 0"] },
    "source",
    () => undefined,
    () => clock,
  );
  const argv = launcher.argv("workspace", "pending", []);
  expect(helperTimingsActive()).toBe(true);
  clock = 10_001;
  const child = { stdout: closedStdout(), exited: Promise.resolve(0) };
  expect(timedHelperSpawn(argv, () => child)).toBe(child);
  expect(helperTimingsActive()).toBe(false);
});

// Kills: a timed launcher changing the argv, mis-measuring the span of argv(), or reporting before any spawn.
test("a sink sees the argv() span only after the spawn and the argv is unchanged", async () => {
  const seen: HelperTiming[] = [];
  const done = Promise.withResolvers<undefined>();
  const ticks = [100, 107.5];
  const launcher = withHelperTimings(
    fixedLauncher(),
    "source",
    (timing) => {
      seen.push(timing);
      done.resolve(undefined);
    },
    () => ticks.shift() ?? 110,
  );
  const argv = launcher.argv("workspace", "pending", ["a", "b"]);
  expect(argv).toEqual(fixedLauncher().argv("workspace", "pending", ["a", "b"]));
  expect(ticks).toEqual([]);
  expect(seen).toEqual([]);
  const child = timedHelperSpawn(argv, () => ({
    stdout: closedStdout(),
    exited: Promise.resolve(0),
  }));
  expect(seen).toEqual([]);
  await new Response(child.stdout).text();
  await done.promise;
  expect(seen.map(({ identityCheckMs }) => identityCheckMs)).toEqual([7.5]);
});

// Kills: recording a timing, or swallowing the error, when the identity check fails.
test("a failing identity check records nothing and rethrows", () => {
  const seen: HelperTiming[] = [];
  const failing: HelperLauncher = {
    argv: () => {
      throw new Error("identity changed");
    },
  };
  const launcher = withHelperTimings(failing, "source", (timing) => seen.push(timing));
  expect(() => launcher.argv("dependency", "verify", [])).toThrow("identity changed");
  expect(seen).toEqual([]);
});

// Kills: createHelperLauncher ignoring an injected sink, or timing a launcher built with no sink.
test("createHelperLauncher times a launch only with a sink", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cell-helper-timing-")));
  try {
    const executable = join(root, "host");
    writeFileSync(executable, "host");
    chmodSync(executable, 0o755);
    const runtime = stubRuntime(root, executable);
    const done = Promise.withResolvers<HelperTiming>();
    const timed = createHelperLauncher({ executable }, 2000, runtime, (timing) => {
      done.resolve(timing);
    });
    const plain = createHelperLauncher({ executable }, 2000, runtime, undefined);
    const args = ["x"];
    const argv = timed.argv("dependency", "verify", args);
    expect(argv).toEqual(plain.argv("dependency", "verify", args));
    const child = timedHelperSpawn(argv, () =>
      Bun.spawn({ cmd: ["true"], stdout: "pipe", stderr: "ignore", stdin: "ignore" }),
    );
    await child.exited;
    const timing = await done.promise;
    expect({ kind: timing.kind, action: timing.action }).toEqual({
      kind: "dependency",
      action: "verify",
    });
    expect(timing.identityCheckMs).toBeGreaterThanOrEqual(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function launcherIn(
  root: string,
  mode: "source" | "entry-compiled" | "entry-script",
  sink: HelperTimingSink,
): HelperLauncher {
  const executable = join(root, "host");
  writeFileSync(executable, "host");
  chmodSync(executable, 0o755);
  const runtime = stubRuntime(root, executable);
  if (mode === "source") return createHelperLauncher(undefined, 2000, runtime, sink);
  if (mode === "entry-compiled") return createHelperLauncher({ executable }, 2000, runtime, sink);
  const script = join(root, "host.js");
  writeFileSync(script, "");
  chmodSync(script, 0o644);
  return createHelperLauncher({ executable, script }, 2000, { ...runtime, main: script }, sink);
}

// Kills: a timing that does not say how its helper was launched, or names the wrong mode, so a source-mode launch passes for compiled-helper cost.
test.each(["source", "entry-compiled", "entry-script"] as const)(
  "createHelperLauncher labels a launch with the %s mode",
  async (mode) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cell-helper-timing-mode-")));
    try {
      const done = Promise.withResolvers<HelperTiming>();
      const launcher = launcherIn(root, mode, (timing) => {
        done.resolve(timing);
      });
      const argv = launcher.argv("workspace", "pending", ["x"]);
      const child = timedHelperSpawn(argv, () => ({
        stdout: closedStdout(),
        exited: Promise.resolve(0),
      }));
      await new Response(child.stdout).text();
      expect((await done.promise).mode).toBe(mode);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// Kills: the default launcher writing timing output (or reading a sink) while CELL_HELPER_TIMINGS is unset.
test("with the default sink and the variable unset nothing is written", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cell-helper-timing-off-")));
  const written = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const executable = join(root, "host");
    writeFileSync(executable, "host");
    chmodSync(executable, 0o755);
    const launcher = createHelperLauncher({ executable }, 2000, stubRuntime(root, executable));
    launcher.argv("workspace", "sweep", ["x"]);
    expect(written).not.toHaveBeenCalled();
  } finally {
    written.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

interface FakeHelper {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
}

/** A fake clock that advances by one per reading, so every phase has a distinct time. */
function steppingClock(): () => number {
  let tick = 0;
  return (): number => tick++;
}

async function observedFake(
  child: FakeHelper,
  drive: (done: Promise<HelperTiming>, child: FakeHelper) => Promise<void>,
  postExitCapMs?: number,
): Promise<HelperTiming> {
  const done = Promise.withResolvers<HelperTiming>();
  const launcher = withHelperTimings(
    { argv: () => ["fake", "helper"] },
    "source",
    (timing) => {
      done.resolve(timing);
    },
    steppingClock(),
    postExitCapMs,
  );
  const argv = launcher.argv("workspace", "inspect", []);
  const spawned = timedHelperSpawn(argv, () => child);
  await drive(done.promise, spawned);
  return await done.promise;
}

// Kills: draining the child's stdout through a second reader (tee), which pulls with nobody reading and bypasses the caller's cap.
test("stdout is read only when the caller reads, and a cancel reaches the child's stream", async () => {
  let pulls = 0;
  let cancelled = false;
  const stdout = new ReadableStream<Uint8Array>(
    {
      pull: (controller): void => {
        pulls++;
        controller.enqueue(new Uint8Array([pulls]));
      },
      cancel: (): void => {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const launcher = withHelperTimings({ argv: () => ["fake", "helper"] }, "source", () => undefined);
  const child = timedHelperSpawn(launcher.argv("workspace", "inspect", []), () => ({
    stdout,
    exited: new Promise<number>(() => undefined),
  }));
  await Bun.sleep(30);
  expect(pulls).toBe(0);
  const reader = child.stdout.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array([1]));
  expect(pulls).toBe(1);
  await Bun.sleep(30);
  expect(pulls).toBe(1);
  await reader.cancel();
  expect(cancelled).toBe(true);
});

// Kills: counting a byte the caller reads after the exit as the first byte, or dropping it instead of reporting it apart.
test("a byte read after the exit is a post-exit observation, not the first byte", async () => {
  let enqueue: (bytes: Uint8Array) => void = () => undefined;
  const exited = Promise.withResolvers<number>();
  const stdout = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      enqueue = (bytes): void => {
        controller.enqueue(bytes);
      };
    },
  });
  const timing = await observedFake({ stdout, exited: exited.promise }, async (_, child) => {
    exited.resolve(0);
    await Bun.sleep(10);
    const reader = child.stdout.getReader();
    const read = reader.read();
    enqueue(new Uint8Array([1]));
    await read;
  });
  expect(timing.firstByteMs).toBeNull();
  expect(timing.postExitFirstByteMs).not.toBeNull();
  expect(timing.postExitFirstByteMs ?? Number.NaN).toBeGreaterThan(timing.exitMs);
});

// Kills: the record waiting on stdout for a caller with no read waiting on it, so a caller that never reads gets no timing.
test("a caller that never reads stdout still gets its timing once the window lapses", async () => {
  const stdout = new ReadableStream<Uint8Array>();
  const timing = await observedFake({ stdout, exited: Promise.resolve(0) }, () =>
    Promise.resolve(),
  );
  expect(timing.firstByteMs).toBeNull();
  expect(timing.postExitFirstByteMs).toBeNull();
});

// Kills: a record held back without limit by a caller's read that never settles, or written at the settle window while that read still waits.
test("a read that never settles holds the record back only until the post-exit cap", async () => {
  const written = Promise.withResolvers<{ timing: HelperTiming; at: number }>();
  const launcher = withHelperTimings(
    { argv: () => ["fake", "helper"] },
    "source",
    (timing) => {
      written.resolve({ timing, at: performance.now() });
    },
    () => performance.now(),
    150,
  );
  const exited = Promise.withResolvers<number>();
  const child = timedHelperSpawn(launcher.argv("workspace", "inspect", []), () => ({
    stdout: new ReadableStream<Uint8Array>(),
    exited: exited.promise,
  }));
  void child.stdout.getReader().read();
  const exitAt = performance.now();
  exited.resolve(0);
  const record = await Promise.race([written.promise, Bun.sleep(1_000).then(() => null)]);
  expect(record).not.toBeNull();
  expect((record?.at ?? exitAt) - exitAt).toBeGreaterThanOrEqual(100);
  expect(record?.timing.firstByteMs).toBeNull();
  expect(record?.timing.postExitFirstByteMs).toBeNull();
});

// Kills: a record whose first byte came before the exit waiting past the exit, for a later read or for the settle window, instead of being written at the exit.
test("a record with a first byte before the exit is written at the exit", async () => {
  const exited = Promise.withResolvers<number>();
  const stdout = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      controller.enqueue(new Uint8Array([1]));
    },
  });
  let writtenAtExit = false;
  const timing = await observedFake(
    { stdout, exited: exited.promise },
    async (done, child) => {
      const reader = child.stdout.getReader();
      await reader.read();
      void reader.read();
      exited.resolve(0);
      writtenAtExit = await Promise.race([done.then(() => true), Bun.sleep(40).then(() => false)]);
    },
    200,
  );
  expect(writtenAtExit).toBe(true);
  expect(timing.firstByteMs).not.toBeNull();
  expect(timing.postExitFirstByteMs).toBeNull();
});

// Kills: a byte read before the exit being reported as post-exit, or a later byte replacing the first.
test("a byte read before the exit is the first byte and later bytes add nothing", async () => {
  const exited = Promise.withResolvers<number>();
  const stdout = new ReadableStream<Uint8Array>({
    start: (controller): void => {
      controller.enqueue(new Uint8Array([1]));
      controller.enqueue(new Uint8Array([2]));
      controller.close();
    },
  });
  const timing = await observedFake({ stdout, exited: exited.promise }, async (_, child) => {
    const reader = child.stdout.getReader();
    await reader.read();
    exited.resolve(0);
    await Bun.sleep(10);
    await reader.read();
  });
  expect(timing.firstByteMs).not.toBeNull();
  expect(timing.postExitFirstByteMs).toBeNull();
  expect(timing.firstByteMs ?? Number.NaN).toBeLessThan(timing.exitMs);
});

// Kills: a real child's byte written after its exit counted as start-up, or dropped because it lands after the settle window while the caller's read still waits for it.
test("a real child that holds stdout past its exit reports its late byte as post-exit", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cell-helper-timing-held-")));
  try {
    const gate = join(root, "gate");
    expect(
      await Bun.spawn({ cmd: ["mkfifo", gate], stdout: "ignore", stderr: "ignore" }).exited,
    ).toBe(0);
    // The background writer blocks on the FIFO until the test opens it, which is only after the
    // exit and past the 50 ms settle window, so the byte is late on any runner, however slow.
    const { timing, stdout } = await timedRun(
      `(read -r _ < '${gate}'; printf late) & exit 0`,
      [],
      async () => {
        await Bun.sleep(100);
        await writeFile(gate, "\n");
      },
    );
    expect(stdout).toBe("late");
    expect(timing.firstByteMs).toBeNull();
    expect(timing.postExitFirstByteMs ?? Number.NaN).toBeGreaterThan(timing.exitMs + 50);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
