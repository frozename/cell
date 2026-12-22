import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHelperLauncher } from "#linux-backend";
import {
  type HelperTiming,
  helperTimingSinkFromEnv,
  timedHelperSpawn,
  withHelperTimings,
} from "#linux-helper-timing";

import { stubRuntime } from "./helper-test-runtime.js";

type HelperLauncher = ReturnType<typeof createHelperLauncher>;

function fixedLauncher(): HelperLauncher {
  return { argv: (kind, action, args) => ["unshare", "--", kind, action, ...args] };
}

// Kills: installing a wrapper (or any timing code) when no sink is configured.
test("without a sink the launcher is returned unchanged", () => {
  const launcher = fixedLauncher();
  expect(withHelperTimings(launcher, undefined)).toBe(launcher);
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
    withHelperTimings(fixedLauncher(), undefined);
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
): Promise<{ timing: HelperTiming; stdout: string; code: number }> {
  const done = Promise.withResolvers<HelperTiming>();
  const launcher = withHelperTimings(
    { argv: (kind, action) => ["sh", "-c", script, kind, action] },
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
    child.exited,
    done.promise,
  ]);
  return { timing, stdout, code };
}

// Kills: a timed spawn changing the bytes or exit code the caller sees, or dropping kind and action.
test("a timed spawn reports the launch and leaves stdout and the exit code unchanged", async () => {
  const { timing, stdout, code } = await timedRun("printf x; sleep 0.2; exit 3", ["/usr/bin/env"]);
  expect(stdout).toBe("x");
  expect(code).toBe(3);
  expect(timing.kind).toBe("workspace");
  expect(timing.action).toBe("pending");
  expect(timing.identityCheckMs).toBeGreaterThanOrEqual(0);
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
  const launcher = withHelperTimings({ argv: () => ["sh", "-c", "exit 0"] }, (timing) =>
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

// Kills: a timed launcher changing the argv, mis-measuring the span of argv(), or reporting before any spawn.
test("a sink sees the argv() span only after the spawn and the argv is unchanged", () => {
  const seen: HelperTiming[] = [];
  const ticks = [100, 107.5];
  const launcher = withHelperTimings(
    fixedLauncher(),
    (timing) => seen.push(timing),
    () => ticks.shift() ?? Number.NaN,
  );
  expect(launcher.argv("workspace", "pending", ["a", "b"])).toEqual(
    fixedLauncher().argv("workspace", "pending", ["a", "b"]),
  );
  expect(ticks).toEqual([]);
  expect(seen).toEqual([]);
});

// Kills: recording a timing, or swallowing the error, when the identity check fails.
test("a failing identity check records nothing and rethrows", () => {
  const seen: HelperTiming[] = [];
  const failing: HelperLauncher = {
    argv: () => {
      throw new Error("identity changed");
    },
  };
  const launcher = withHelperTimings(failing, (timing) => seen.push(timing));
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
